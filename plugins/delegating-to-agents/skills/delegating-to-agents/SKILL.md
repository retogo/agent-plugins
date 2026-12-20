---
name: delegating-to-agents
description: >-
  Codex CLI・Claude Code・Antigravity CLI (agy) に作業・レビュー・調査をバックグラウンドで委譲し、
  状態確認・結果取得・実行中の追加指示 (steer)・キャンセル・セッション再開を共通の JSON コマンドで行う。
  「codex にレビューさせて」「claude に裏で調べさせて」「agy に実装を任せて」「委譲したジョブの結果を見て」
  と依頼されたときに使う。委譲先からさらに別のエージェントに相談させる多段の委譲は、ユーザーが許可したときだけ行う。Grok/Muse への委譲には使わない。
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

### 1. agent を決める

委譲先は、各 CLI 公式の自動判定で動く。作業フォルダ内の編集や安全なコマンドは確認なしで実行され、危険と判定された操作はその場で拒否される。承認を求めて止まることはない。

| agent  | 自動判定                                                                 |
| ------ | ------------------------------------------------------------------------ |
| codex  | `workspace-write` サンドボックス。外に出る操作は `auto_review` が審査する |
| claude | permission mode `auto`                                                   |
| agy    | `auto` モードと terminal sandbox。個人アカウントでだけ使える              |

- claude にはサンドボックスが無く、依頼文で指示した操作は、作業フォルダの外の削除でも実行されうる。依頼文には、ユーザーが許可した操作だけを書く。
- 編集を技術的に禁止する方法は無い。レビューや調査だけを頼むときは、「ファイルを編集しない」と依頼文に書き、ファイルの中身を前後で比べて確かめる。`git status` では、もともと変更中だったファイルへの編集を見分けられない。

  ```bash
  snapshot() { git -C "$1" rev-parse HEAD; (cd "$1" && git ls-files -coz --exclude-standard | xargs -0 shasum 2>&1); }
  before=$(mktemp); snapshot <リポジトリのルート> > "$before"      # start の前
  snapshot <リポジトリのルート> | diff "$before" -                  # 終了後。差分が無ければ編集されていない
  ```

  `.gitignore` の対象は比べない。利用者や他のジョブが同じフォルダを編集していれば、その変更も差分に出る。
- claude と agy は、利用者の CLI 設定にある権限ルールと MCP サーバーもそのまま使う。
- auto が使えない環境では、ジョブが `failed` / `unsupported` になる。
- ユーザーが指名した agent をそのまま使う。未導入・認証失敗・非対応でも、別の agent に置き換えない。
- `--model` と `--effort` は、ユーザーが指定した場合だけ渡す。指定が無ければ各 CLI の既定に任せる。
- 同じフォルダで複数のジョブを同時に動かせる。並行して編集させるときは、変更がぶつからないよう、ジョブごとに別の `git worktree` を `--cwd` に渡す。

### 2. 依頼文をファイルに書いて start する

依頼文はシェルに展開させず、必ずファイルで渡す。ファイルは `mktemp` でジョブごとに作り、他のジョブと共有しない。`--cwd` は絶対パスで渡す。

```bash
req=$(mktemp)   # ここに依頼文を書く
delegate start --agent codex --cwd "$PWD" --prompt-file "$req" [--timeout-sec 1800]
# => {"ok":true,"jobId":"…","status":"starting|running","statePath":"…","eventsPath":"…","stderrPath":"…"}
```

`start` は worker の制御口が使えるようになってから返る。実行時間の上限は既定 3600 秒（最大 86400 秒）で、超えると `failed` / `timeout` になる。

#### ユーザーが開いていたセッションを引き継ぐ

このスキルのジョブではないセッションの続きを頼むときは、`start` に `--session <セッション ID>` を足す。

```bash
delegate start --agent claude --cwd <そのセッションの作業ディレクトリ> --session <セッション ID> --prompt-file "$req"
```

- 引き継げるのは終了済みのセッションだけ。画面で開いているセッションは、claude と agy では終了コード 4 で拒否され、codex ではジョブが失敗する。そのときは、閉じてもらうようユーザーに頼む。
- ID は UUID の全体を渡す。セッション名は使えない（終了コード 2）。ID はユーザーに聞く。推測したり、最新のセッションで代用したりしない。
- `--cwd` にはそのセッションを使っていたディレクトリを渡す。Claude Code は、別のディレクトリのセッションを見つけられないことがある。
- 依頼と回答は元のセッションの履歴に追記される。
- 2 回目以降は、できたジョブに `resume` を使う。

#### 委譲先からの相談を許可する

委譲先は、既定では別のエージェントに委譲できない。ユーザーが多段の相談を許可したときだけ、`--max-depth` に段数（最大 3）を渡す。

```bash
delegate start --agent claude --max-depth 2 --cwd "$PWD" --prompt-file "$req"
```

- 委譲先はこのスキルを自分で読み込むとは限らない。使ってよいことと、`delegate.mts` の絶対パスを含むコマンドを依頼文に書く。
- 段数の上限は下の段に引き継がれ、下の段では引き上げられない。
- ジョブを `cancel` するか、ジョブがタイムアウトすると、その委譲先が始めたジョブも止まる。委譲先が自分で終わったときは、始めたジョブは止まらない。
- 相談先も同じフォルダを編集できる。レビューだけなら、編集しないよう相談の依頼文にも書かせる。

### 3. 状態を見る

```bash
delegate status <jobId>   # => {"ok":true,"job":{…state.json…},"workerAlive":true}
```

| status                | 意味                                     | 次の行動                                   |
| --------------------- | ---------------------------------------- | ------------------------------------------ |
| `starting`            | 起動中                                   | 待つ                                       |
| `running`             | 実行中                                   | 待つ / `steer` / `cancel`                  |
| `cancelling`          | 停止中                                   | 待つ                                       |
| `completed`           | 完了（終端）                             | `result`                                   |
| `failed`              | 失敗（終端）。`exitReason` を見る        | `result` で `error` を確認                 |
| `cancelled`           | キャンセル済み（終端）                   | 必要なら `resume`                          |
| `lost`                | worker が終端状態を書かずに消えた        | 手順6                                      |

ポーリングは数秒〜数十秒の間隔で行う。経過は `events.jsonl`、委譲先 CLI の stderr は `stderr.log` に残る。

### 4. 追加の指示を出す（steer）

```bash
more=$(mktemp)   # ここに追加の指示を書く
delegate steer <jobId> --message-file "$more"   # => {"steer":{"ack":"accepted"|"queued", …}}
```

- `accepted`: codex が実行中の turn に受け付けた。`queued`: claude / agy に送ったが、反映のタイミングは委譲先次第。
- `running` のときだけ受け付ける。`starting`、終了処理中、終端状態では拒否される（終了コード 4）。`start` 直後は `starting` のことが多いので、`running` になるのを待ってから送る。

### 5. 結果を取る

```bash
delegate result <jobId>
# => {"status":"completed","exitReason":"completed","finalText":"…","sessionId":"…","error":null,…}
```

- `finalText` は委譲先の回答テキストだけ。思考ログやツール出力は含まない。詳細は `events.jsonl` を見る。
- 拒否された操作は、委譲先が `finalText` で報告するとは限らない。作業が足りないときは `events.jsonl` も見る。拒否された操作が必要なら、自分で代わりに実行せず、ユーザーに確認する。
- 実行中のジョブと、`cancel` で確定する前の `lost` のジョブに使うと、終了コード 4 になる。
- 結果はユーザーに要約して伝える。委譲先が編集した内容は自分で差分を確認し、勝手に commit・merge・deploy しない。

### 6. キャンセル・lost の扱い

```bash
delegate cancel <jobId>   # 終端状態になるまで待ち、最終 state を返す
```

- 停止はプロトコルでの中断 → stdin を閉じる → プロセスグループへの SIGTERM → SIGKILL の順。子プロセスの終了を確認してから終端状態にする。
- タイムアウトなどで停止が始まっているジョブに `cancel` しても、同じ停止の完了を待って最終 state を返す。待ち時間内に終端にならなければ、終了コード 5 を返す。
- status / result が `worker_unreachable` で終了コード 5 を返したら、socket に届かないが worker の PID は残っている。`lost` とは扱わず、ユーザーに状況を報告する。
- 委譲先が始めたジョブを止められなかったときは、`failed` になり、`error.message` に残った jobId が入る。ユーザーに報告する。
- `lost` のジョブに `cancel` すると、worker の PID と委譲先のプロセスグループが残っていないことを確認できた場合だけ、`lost` を記録してロックを解放する。残っていれば終了コード 5 で止まる。そのプロセスを自分で kill せず、ユーザーに状況を報告する。

### 7. ジョブのセッションを再開する

```bash
next=$(mktemp)   # ここに次の依頼文を書く
delegate resume <終了済み jobId> --prompt-file "$next"
```

- 終了済みのジョブ（completed / failed / cancelled）の `sessionId` を引き継いで、新しいジョブを作る。元のジョブの state は変更しない。
- `--model` と `--effort` は引き継がれない。必要なら再び指定する。
- `sessionId` が無いジョブや、`lost` のジョブは再開できない（終了コード 4）。親ジョブの cwd が消えていれば終了コード 2 になる。
- 同じセッションを同時に2つ再開することはできない（終了コード 3）。

## 終了コード

| コード | 意味                                                                        |
| ------ | --------------------------------------------------------------------------- |
| 0      | 成功                                                                        |
| 2      | 引数・入力の誤り、未知の job、許可されていない再委譲（`nested_delegation`） |
| 3      | ロック競合（同じセッションの同時利用）                                        |
| 4      | 状態が合わない（終端後の steer、実行中の result、未終了の resume、開いているセッションの引き継ぎ） |
| 5      | worker に到達できない、内部エラー                                           |

## 守ること

- `--max-depth` は、ユーザーが多段の相談を許可したときだけ使う。上限を変えるために `DELEGATING_TO_AGENTS_*` の環境変数を書き換えない。
- state と events は `${XDG_STATE_HOME:-~/.local/state}/agent-plugins/delegating-to-agents/` に残る証跡なので削除しない。`--state-dir` で場所を変えられる。
- 権限を迂回するフラグは使わない。

state の項目、各 CLI との対応、状態遷移の詳細は [references/protocol.md](references/protocol.md) と [references/state.schema.json](references/state.schema.json) を参照する。
