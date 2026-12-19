---
name: delegating-to-agents
description: >-
  Codex CLI・Claude Code・Antigravity CLI (agy) に作業・レビュー・調査をバックグラウンドで委譲し、
  状態確認・結果取得・実行中の追加指示 (steer)・承認の中継・キャンセル・セッション再開を共通の JSON コマンドで行う。
  「codex にレビューさせて」「claude に裏で調べさせて」「agy に実装を任せて」「委譲したジョブの結果を見て」
  と依頼されたときに使う。委譲先エージェントの中から呼ぶ用途（再委譲）や、Grok/Muse への委譲には使わない。
---

# delegating-to-agents

ジョブの操作は `scripts/delegate.mts` だけで行う。各 CLI を自分で起動したり、プロトコルを直接話したりしない。

```bash
delegate() { node "<このスキルのディレクトリ>/scripts/delegate.mts" "$@"; }
```

- 対象は POSIX（Linux / macOS）、Node.js 24 以上（TypeScript をそのまま実行する）。実行時の依存パッケージは無い。
- 委譲先の CLI（`codex` / `claude` / `agy`）は、利用者の環境で導入と認証が済んでいる前提。認証情報をコピーしたり受け渡したりしない。
- stdout には常に JSON を1つだけ出す。`ok:false` のときは `error.code` と終了コードで分岐する。

## 手順

### 1. agent と mode を決める

| mode              | 使う場面                                     | 保証                                                                                |
| ----------------- | -------------------------------------------- | ----------------------------------------------------------------------------------- |
| `read-only`（既定） | レビュー・調査                                 | codex: sandbox `read-only` と承認 `never`。claude: Read/Glob/Grep だけ、MCP 無し       |
| `workspace-write` | ユーザーが編集を明示的に許可した作業だけ        | Codex の workspace sandbox、Claude の default、agy の terminal sandbox。委譲先が権限の確認を求めたときだけ `approve` に中継される |

- workspace-write の claude と agy は、利用者の CLI 設定にある権限ルールと MCP サーバーをそのまま使う。ワークスペース内の編集や、設定で許可済みの操作は、確認なしで実行される。すべての操作が `approve` に来るとは考えない。
- agy は read-only を強制できないため、`read-only` は起動前に `unsupported`（終了コード 2）で拒否される。agy に頼むのはユーザーが編集を許可した場合だけ。
- ユーザーが指名した agent をそのまま使う。未導入・認証失敗・非対応でも、別の agent に置き換えない。
- `--model` と `--effort` は、ユーザーが指定した場合だけ渡す。指定が無ければ各 CLI の既定に任せる。
- 編集用のジョブは同じ checkout（git toplevel）で同時に1つまで。並行して編集させたいときは、別の `git worktree` を `--cwd` に渡す。

### 2. 依頼文をファイルに書いて start する

依頼文はシェルに展開させず、必ずファイルで渡す。ファイルは `mktemp` でジョブごとに作り、他のジョブと共有しない。`--cwd` は絶対パスで渡す。

```bash
req=$(mktemp)   # ここに依頼文を書く
delegate start --agent codex --cwd "$PWD" --prompt-file "$req" [--mode workspace-write] [--timeout-sec 1800]
# => {"ok":true,"jobId":"…","status":"starting|running","statePath":"…","eventsPath":"…","stderrPath":"…"}
```

`start` は worker の制御口が使えるようになってから返る。実行時間の上限は既定 3600 秒（最大 86400 秒）で、超えると `failed` / `timeout` になる。

#### ユーザーが開いていたセッションを引き継ぐ

このスキルのジョブではないセッションの続きを頼むときは、`start` に `--session <セッション ID>` を足す。

```bash
delegate start --agent claude --cwd <そのセッションの作業ディレクトリ> --session <セッション ID> --prompt-file "$req"
```

- 引き継げるのは終了済みのセッションだけ。他の画面で開いているかどうかは検出できないので、閉じてあることをユーザーに確認してから実行する。開いたままだと、同じ履歴に両方から書き込むことになる。
- ID はユーザーに聞く。推測したり、最新のセッションで代用したりしない。
- `--cwd` にはそのセッションを使っていたディレクトリを渡す。Claude Code は、別のディレクトリのセッションを見つけられないことがある。
- 依頼と回答は元のセッションの履歴に追記される。
- 2 回目以降は、できたジョブに `resume` を使う。

### 3. 状態を見る

```bash
delegate status <jobId>   # => {"ok":true,"job":{…state.json…},"workerAlive":true}
```

| status                | 意味                                     | 次の行動                                   |
| --------------------- | ---------------------------------------- | ------------------------------------------ |
| `starting`            | 起動中                                   | 待つ                                       |
| `running`             | 実行中                                   | 待つ / `steer` / `cancel`                  |
| `waiting_approval`    | 委譲先が権限を求めている                 | 手順4                                      |
| `cancelling`          | 停止中                                   | 待つ                                       |
| `completed`           | 完了（終端）                             | `result`                                   |
| `failed`              | 失敗（終端）。`exitReason` を見る        | `result` で `error` を確認                 |
| `cancelled`           | キャンセル済み（終端）                   | 必要なら `resume`                          |
| `lost`                | worker が終端状態を書かずに消えた        | 手順7                                      |

ポーリングは数秒〜数十秒の間隔で行う。経過は `events.jsonl`、委譲先 CLI の stderr は `stderr.log` に残る。

### 4. 承認を中継する（workspace-write のみ）

`job.pendingApprovals[]` に、委譲先が送ってきた要求の全文（`request`）が入っている。複数件入ることがあり、すべてに答えるまで `waiting_approval` が続く。

1. `request` を読み、ユーザーがすでに許可した範囲に収まるかを判断する。
2. 収まるなら `allow`、範囲外なら `deny`。判断できなければユーザーに質問する。自分の判断で範囲を広げない。

```bash
delegate approve <jobId> --request-id <requestId> --decision allow|deny
```

- 許可は常にその1回だけ（agy では `allow_once` / `reject_once`）。「常に許可」は選ばない。
- read-only のジョブに来た権限要求は自動で拒否され、`events.jsonl` に `approval_auto_resolved` として残る。
- 質問ツールなど中継できない要求は、委譲先にエラーとして返す（ジョブは止まらない）。

### 5. 追加の指示を出す（steer）

```bash
more=$(mktemp)   # ここに追加の指示を書く
delegate steer <jobId> --message-file "$more"   # => {"steer":{"ack":"accepted"|"queued", …}}
```

- `accepted`: codex が実行中の turn に受け付けた。`queued`: claude / agy に送ったが、反映のタイミングは委譲先次第。
- `running` のときだけ受け付ける。`starting`、`waiting_approval`、終了処理中、終端状態では拒否される（終了コード 4）。`start` 直後は `starting` のことが多いので、`running` になるのを待ってから送る。

### 6. 結果を取る

```bash
delegate result <jobId>
# => {"status":"completed","exitReason":"completed","finalText":"…","sessionId":"…","error":null,…}
```

- `finalText` は委譲先の回答テキストだけ。思考ログやツール出力は含まない。詳細は `events.jsonl` を見る。
- 実行中のジョブと、`cancel` で確定する前の `lost` のジョブに使うと、終了コード 4 になる。
- 結果はユーザーに要約して伝える。委譲先が編集した内容は自分で差分を確認し、勝手に commit・merge・deploy しない。

### 7. キャンセル・lost の扱い

```bash
delegate cancel <jobId>   # 終端状態になるまで待ち、最終 state を返す
```

- 停止はプロトコルでの中断 → stdin を閉じる → プロセスグループへの SIGTERM → SIGKILL の順。子プロセスの終了を確認してから終端状態にする。
- タイムアウトなどで停止が始まっているジョブに `cancel` しても、同じ停止の完了を待って最終 state を返す。待ち時間内に終端にならなければ、終了コード 5 を返す。
- status / result が `worker_unreachable` で終了コード 5 を返したら、socket に届かないが worker の PID は残っている。`lost` とは扱わず、ユーザーに状況を報告する。
- `lost` のジョブに `cancel` すると、worker の PID と委譲先のプロセスグループが残っていないことを確認できた場合だけ、`lost` を記録してロックを解放する。残っていれば終了コード 5 で止まる。そのプロセスを自分で kill せず、ユーザーに状況を報告する。

### 8. ジョブのセッションを再開する

```bash
next=$(mktemp)   # ここに次の依頼文を書く
delegate resume <終了済み jobId> --prompt-file "$next" [--mode workspace-write]
```

- 終了済みのジョブ（completed / failed / cancelled）の `sessionId` を引き継いで、新しいジョブを作る。元のジョブの state は変更しない。
- `--mode` の既定は `read-only`。前回が workspace-write でも、権限は暗黙に引き継がれない。agy の再開には `--mode workspace-write` が必要。
- `--model` と `--effort` も引き継がれない。必要なら再び指定する。
- `sessionId` が無いジョブや、`lost` のジョブは再開できない（終了コード 4）。親ジョブの cwd が消えていれば終了コード 2 になる。
- 同じセッションを同時に2つ再開することはできない（終了コード 3）。

## 終了コード

| コード | 意味                                                                        |
| ------ | --------------------------------------------------------------------------- |
| 0      | 成功                                                                        |
| 2      | 引数・入力の誤り、未知の job、非対応（`unsupported`）、再委譲（`nested_delegation`） |
| 3      | ロック競合（同じ checkout の writer、同じセッションの再開）                    |
| 4      | 状態が合わない（終端後の steer、承認待ち中の steer、実行中の result、未終了の resume） |
| 5      | worker に到達できない、内部エラー                                           |

## 守ること

- 委譲先の中からは、さらに委譲できない（`DELEGATING_TO_AGENTS_DEPTH` で拒否される）。
- state と events は `${XDG_STATE_HOME:-~/.local/state}/agent-plugins/delegating-to-agents/` に残る証跡なので削除しない。`--state-dir` で場所を変えられる。
- 権限を迂回するフラグは使わない。read-only で足りる依頼に workspace-write を使わない。

state の項目、各 CLI との対応、状態遷移の詳細は [references/protocol.md](references/protocol.md) と [references/state.schema.json](references/state.schema.json) を参照する。
