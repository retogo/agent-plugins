---
name: delegating-to-agents
description: >-
  Codex CLI・Claude Code・Antigravity CLI (agy) に、作業・レビュー・調査を各 CLI の非対話実行で委譲し、
  結果の取得・停止・セッションの再開を行う。
  「codex にレビューさせて」「claude に裏で調べさせて」「agy に実装を任せて」「委譲した作業の続きを頼んで」
  と依頼されたときに使う。委譲先からさらに別のエージェントに相談させる多段の委譲は、ユーザーが許可したときだけ行う。Grok/Muse への委譲には使わない。
---

# delegating-to-agents

委譲先の CLI を非対話モードで直接起動する。

- 対象は POSIX（Linux / macOS）。出力の確認に `jq` を使う。無ければ、同じ項目を `grep` などで取り出す。
- 委譲先の CLI（`codex` / `claude` / `agy`）は、利用者の環境で導入と認証が済んでいる前提。認証情報をコピーしたり受け渡したりしない。

## 手順

### 1. 委譲先と権限を決める

- ユーザーが指名した委譲先をそのまま使う。未導入・認証失敗・非対応でも、別の委譲先に置き換えない。
- 委譲先は各 CLI 公式の自動判定で動く。作業フォルダ内の編集や安全なコマンドは確認なしで実行され、危険と判定された操作は拒否される。

| 委譲先 | 自動判定                                                                                 |
| ------ | ---------------------------------------------------------------------------------------- |
| codex  | `workspace-write` サンドボックス。外に出る操作は自動レビューが審査する                   |
| claude | permission mode `auto`。サンドボックスは無く、作業フォルダの外の削除でも実行しうる       |
| agy    | `auto` モードと terminal sandbox。シェルから通信できない。個人アカウントでだけ使える     |

- 権限を迂回するフラグは使わない。
- claude と agy は、利用者の CLI 設定にある権限ルールと MCP サーバーもそのまま使う。

### 2. 依頼文を書く

ジョブごとに専用のディレクトリを作り、依頼文をファイルに書く。依頼文をコマンドラインに直接書くと、シェルに展開されることがある。

```bash
mktemp -d   # 表示されたパスを、以下の <job> に使う。依頼文は <job>/prompt.txt に書く
```

依頼文には次を含める。

- 目的、対象のファイル、完了条件、報告してほしい内容。委譲先はこの会話を知らない。
- 依頼する操作。ユーザーが許可したものだけを書く。
- 「他のエージェントに委譲しない」。多段の相談をユーザーが許可したときだけ、相談してよい相手と回数を代わりに書き、相談先にはそれ以上委譲させない。
- レビューや調査だけなら「ファイルを編集しない」。

この手順の権限では編集を禁止できない。レビューや調査だけなら、起動の前にファイルの状態を記録し、手順 4 で比べる。`git status` では、もともと変更中だったファイルへの編集を見分けられない。

```bash
cat > <job>/snapshot.sh <<'EOF'
cd <リポジトリのルート> && git rev-parse HEAD && git ls-files -coz --exclude-standard | xargs -0 shasum 2>&1
EOF
sh <job>/snapshot.sh > <job>/before.txt
```

### 3. 起動する

作業フォルダに `cd` し、呼び出し元のバックグラウンド実行機能で起動する。末尾に `&` は付けない。呼び出し元が終了の検知や停止をできなくなるため。バックグラウンド実行が無ければ、フォアグラウンドで終わるまで待つ。

**codex**

```bash
cd <作業フォルダ> && codex exec --approve-for-me --json -o <job>/final.txt - \
  < <job>/prompt.txt > <job>/out.jsonl 2> <job>/stderr.log
```

Git リポジトリの外では `--skip-git-repo-check` を足す。

**claude**

```bash
cd <作業フォルダ> && claude -p --permission-mode auto --permission-prompts none \
  --output-format stream-json --verbose \
  < <job>/prompt.txt > <job>/out.jsonl 2> <job>/stderr.log
```

**agy**

```bash
cd <作業フォルダ> && agy --mode auto --sandbox --output-format json -p "$(cat <job>/prompt.txt)" \
  < /dev/null > <job>/out.json 2> <job>/stderr.log
```

モデルと effort は、ユーザーが指定した場合だけ渡す。モデルは `--model <model>`、effort は `--effort <effort>` で、codex の effort だけは `-c model_reasoning_effort="<effort>"` を使う。

`auto` が使えないと、CLI は別のモードで続行することがある。起動したら1回確かめ、`auto` でなければ止めてユーザーに報告する。codex では確認しなくてよい。

```bash
# claude: auto と表示される
for i in $(seq 30); do grep -q '"subtype":"init"' <job>/out.jsonl && break; sleep 1; done
jq -r 'select(.subtype=="init").permissionMode' <job>/out.jsonl
# agy: 有効なモードは出力されない。警告が出ていないことだけを確かめる
sleep 5; grep -e '--mode' <job>/stderr.log
```

同じフォルダで複数のジョブを動かせる。並行して編集させるときは、変更がぶつからないよう、ジョブごとに別の `git worktree` で起動する。

### 4. 結果を取る

ログは大きくなるので、全体を読まずに必要な項目だけを取り出す。

```bash
# codex: 回答は final.txt
jq -c 'select(.type=="thread.started" or .type=="turn.completed" or .item.status=="failed")' <job>/out.jsonl; cat <job>/final.txt
# claude
jq -c 'select(.type=="result") | {is_error, result, permission_denials, session_id}' <job>/out.jsonl
# agy
jq -c '{status, response, conversation_id, error}' <job>/out.json
```

終了コードが 0 でも、出力の成否を必ず確かめる。

| 委譲先 | 成功の条件                                     | セッション ID     | 拒否された操作                             |
| ------ | ---------------------------------------------- | ----------------- | ------------------------------------------ |
| codex  | 終了コード 0 で、`turn.completed` の行がある   | `thread_id`       | `status` が `failed` の項目に含まれうる    |
| claude | 終了コード 0 で、`is_error` が `false`         | `session_id`      | `permission_denials`                       |
| agy    | 終了コード 0 で、`status` が `SUCCESS`         | `conversation_id` | 出力に項目が無い。`response` の報告で見る |

- 失敗したら、`stderr.log` と出力の末尾を `tail -c 4000` で見て、ユーザーに報告する。
- 拒否された操作が必要なら、自分で代わりに実行せず、ユーザーに確認する。
- 結果はユーザーに要約して伝える。委譲先が編集した内容は自分で差分を確認し、勝手に commit・merge・deploy しない。
- 続きを頼めるように、セッション ID と作業フォルダを控えておく。

レビューや調査だけを頼んだときは、起動前の記録と比べる。差分が無ければ編集されていない。

```bash
sh <job>/snapshot.sh | diff <job>/before.txt -
```

`.gitignore` の対象は比べない。利用者や他のジョブが同じフォルダを編集していれば、その変更も差分に出る。

### 5. 止める

呼び出し元の機能で、起動したバックグラウンドタスクを止める。実行時間の上限が必要なときも、呼び出し元の機能を使う。自分が起動したもの以外のプロセスは止めない。

止めた時点までの編集は残るので、差分を確認してユーザーに伝える。

### 6. 続きを頼む

新しい `<job>` を作り、次の依頼文を書いて、同じ作業フォルダで起動する。次の部分だけを変え、権限、モデル、effort、出力先の指定はすべて付け直す。

| 委譲先 | 変更点                                                |
| ------ | ----------------------------------------------------- |
| codex  | 末尾の `-` を `resume <セッション ID> -` に替える     |
| claude | `--resume <セッション ID>` を足す                     |
| agy    | `--conversation <セッション ID>` を足す               |

- codex のオプションは `resume` より前に置く。`--approve-for-me` は `resume` の後では使えない。
- 実行中のジョブに指示を追加することはできない。止めてから、追加の指示を書いて続きを頼む。
- ユーザーが画面で使っていたセッションも、同じ方法で引き継げる。先に、そのセッションを閉じたかユーザーに確認する。
- 同じセッションを同時に2か所で使わない。codex は拒否するが、claude と agy は両方が動き、履歴が混ざるおそれがある。
- セッション ID は全体を渡す。分からなければユーザーに聞き、推測したり、最新のセッションで代用したりしない。

実機で確認した範囲と制限の効き方は [references/verification.md](references/verification.md) にある。
