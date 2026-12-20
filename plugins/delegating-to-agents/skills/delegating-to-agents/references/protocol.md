# delegating-to-agents プロトコル詳細

## 構成

- `scripts/delegate.mts`: CLI。引数を検証し、ロックを取り、state を作って worker を起動する。以降の操作は socket 経由で worker に送る。
- `scripts/worker.mts`: ジョブごとに1つの detached プロセス。委譲先 CLI を1つだけ、専用のプロセスグループで起動する。events.jsonl に書き込むのは worker だけ。state.json も実行中は worker だけが書く。delegate.mts が書くのは、ジョブ作成時の初期状態、worker が ready になる前に終了したときの `failed`、`cancel` が確定する `lost` の3つに限る。
- `scripts/lib/adapters/{codex,claude,agy}.mts`: CLI ごとのプロトコルの違いを吸収し、利用者が画面で開いているセッションを見分ける。インターフェースは `lib/contract.mts` の `AdapterModule` / `Adapter` / `AdapterContext`。

## 保存場所

| 物                            | 場所                                                                                         |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| state / events / stderr / 依頼文 | `<root>/jobs/<jobId>/{state.json,events.jsonl,stderr.log,prompt.txt}`（ディレクトリは 0700） |
| ロック                         | `<root>/locks/session-<sha256>.lock`（O_EXCL で作成）                                  |
| 制御 socket                    | `${XDG_RUNTIME_DIR:-$TMPDIR}/d2a-<uid>/<jobId 先頭16桁>.sock`（ディレクトリ 0700、socket 0600）  |

`<root>` は `--state-dir`、`$XDG_STATE_HOME/agent-plugins/delegating-to-agents`、`$HOME/.local/state/agent-plugins/delegating-to-agents` の順に決まる。state.json は一時ファイルに書いてから rename で置き換える。socket のパスは sun_path の上限を考えて 100 バイト以下に収め、超える場合は起動を失敗させる。

## 状態遷移

```
starting ─┬─> running ─┬─> cancelling ──> cancelled | failed(timeout)
          │            └─> completed | failed
          └──> failed
(worker が終端状態を書かずに消えた非終端ジョブ) ── status で lost と表示 ── cancel で確認後に lost を記録
```

- worker が終端状態を書かずに消え、その PID も残っていない非終端ジョブは、status で `lost` と表示する。socket に届かなくても worker の PID が残っていれば、status / result は `worker_unreachable` で終了コード 5 を返す。

- 終端状態: `completed` / `failed` / `cancelled` / `lost`。終端状態への steer / cancel は終了コード 4。
- 終端状態は、委譲先のプロセスが終了し、さらにそのプロセスグループが空になったことを確認してから書く。
- `exitReason`: `completed`, `agent_error`（委譲先がエラーを返した）, `interrupted`, `timeout`, `cancelled`, `child_exit`（結果を返す前に終了した）, `spawn_error`（CLI を起動できない）, `unsupported`（要求された機能を委譲先が広告していない）, `worker_error`。

## 停止シーケンス

1. プロトコルでの中断: codex `turn/interrupt`、claude の control_request `interrupt`、agy の `session/cancel` 通知。
2. 2 秒待ってから stdin を閉じ、さらに 2 秒待ってプロセスグループに SIGTERM、2 秒後に SIGKILL。
3. 通常完了のときも、stdin を閉じるところから行い、親が終了した後にグループ内に残ったプロセスにも SIGTERM → SIGKILL を送る。

停止中に来た `cancel` は受け付け、同じ停止の完了を待つ。`cancel` は、停止の最悪時間の最大段数分に余裕を足した時間だけ待ち、それでも終端にならなければ `worker_unreachable` を返す。

SIGKILL の後もグループが残った場合は `failed` / `worker_error` とし、ロックは解放せずに残す（手動で確認してから、ロックファイルを扱う）。worker 自身が SIGTERM を受けたときは cancel として扱う。PID だけを根拠に、知らないプロセスを kill することはない。

## ロック

- session ロック: `resume` と `start --session` のジョブが取る。キーは `<agent>:<sessionId>`。このスキルのジョブ同士の競合を防ぐ。利用者が画面で開いているセッションは、claude は `~/.claude/sessions/*.json`（PID が生きていて、起動時刻が `procStart` と一致するもの）、agy は `agy conversations list` の `active` で見分け、`invalid_state` で拒否する。調べるのはロックを取る前で、このスキルのジョブが使っているセッションなら `locked` を優先する。codex は app-server の `already has an active writer` エラーでジョブが失敗する。
- ロックを解放するのは、ロックファイルに記録された jobId のジョブだけ。古いロックを自動で回収することはない。

## 多段の委譲

`delegate.mts` は、委譲先のプロセスに次の環境変数を渡す。

| 環境変数                          | 値                                                     |
| --------------------------------- | ------------------------------------------------------ |
| `DELEGATING_TO_AGENTS_DEPTH`      | 委譲先の段。利用者のエージェントが起動したジョブなら 1 |
| `DELEGATING_TO_AGENTS_MAX_DEPTH`  | 段数の上限（`--max-depth`、既定 1、最大 3）            |
| `DELEGATING_TO_AGENTS_JOB`        | 委譲先が属するジョブの jobId                           |
| `DELEGATING_TO_AGENTS_STATE_DIR`  | state の保存場所。下の段は `--state-dir` が無ければこれを使う |

- 次の段が上限を超える場合は `nested_delegation` で拒否する。`--max-depth` は引き継いだ上限までしか指定できない（`usage`）。
- 委譲先が始めたジョブの state には、始めたジョブの jobId が `delegatedBy` として残る（`parentJobId` は再開元のジョブ）。キャンセルとタイムアウトでは、委譲先を止めた後に、`delegatedBy` が自分の未終了ジョブも `cancel` する。止められないジョブが残れば `failed` / `worker_error` とし、jobId を `error.message` に書く。委譲先が自分で終わったときは止めない。
- 環境変数による制限は誤用を防ぐもので、シェルを自由に使える委譲先が意図的に書き換えることは防げない。

## CLI ごとの対応

### Codex (`codex app-server`、`jsonrpc` フィールド無しの JSON-RPC)

| 操作         | 送るもの                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------- |
| 起動         | `initialize {clientInfo}` → `initialized` 通知 → `thread/start {cwd, sandbox, approvalPolicy, approvalsReviewer, model?}` |
| 再開         | `thread/resume {threadId, cwd, sandbox, approvalPolicy, approvalsReviewer, model?}` |
| 依頼         | `turn/start {threadId, input:[{type:"text",text}], effort?}`                                                   |
| steer        | `turn/steer {threadId, expectedTurnId, input}`（ack は `accepted`）                                            |
| 中断         | `turn/interrupt {threadId, turnId}`                                                                            |
| 完了         | 現在の turn の `turn/completed` の `turn.status` / `turn.error` を見る                                          |
| 承認         | `item/commandExecution/requestApproval`, `item/fileChange/requestApproval` → `{decision: "decline"}` |
| その他の要求 | JSON-RPC エラー -32601                                                                                         |

- `sandbox: "workspace-write"`, `approvalPolicy: "on-request"`, `approvalsReviewer: "auto_review"`。サンドボックスの外に出る要求は Codex 自身が審査する。応答にある実効値が違えば、依頼を送る前に `unsupported` で失敗させる。それでもクライアントに届いた承認要求は拒否し、`permission_denied` として events に残す。
- `sessionId` は thread id、`activeTurnId` は turn id。`finalText` は `item/completed` の `agentMessage` の `text` を順に `\n\n` でつないだもの（reasoning は含めない）。

### Claude Code (`claude -p --input-format stream-json --output-format stream-json --verbose`)

- 権限: `--permission-mode auto --permission-prompts none`。auto が判断できずに確認を求める操作は、CLI が拒否する。auto が使えないと起動引数は黙って別の mode になるため、依頼を送る前に control_request `set_permission_mode` で `auto` を要求し、エラーなら `unsupported` で失敗させる。
- 任意: `--model`, `--effort`, `--resume <sessionId>`。
- 入力: `{"type":"user","message":{"role":"user","content":text},"parent_tool_use_id":null,"session_id":<既知の id または "">}`。
- `system/init` の `session_id` を sessionId として保存する。`assistant` の text や tool_use は events にだけ残す。
- `result` を受け取ったら stdin を閉じ、CLI の終了を待つ。終了コードが非ゼロなら `failed` / `child_exit` とする。正常終了なら最後の `result` の `is_error` / `subtype` で completed か failed を決め、`result` の文字列を `finalText` にする。
- steer は追加の user メッセージ（ack は `queued`）。最初の `result` の後は拒否する。
- control_request には `subtype: "error"` で応答する。

### Antigravity CLI (`agy acp --sandbox`、Agent Client Protocol)

- `configOptions` の category `mode` を `auto` にしてから依頼を送る。`auto` が一覧に無ければ `unsupported` で失敗させる。
- `initialize {protocolVersion:1, clientCapabilities:{}, clientInfo}` → `session/new {cwd, mcpServers:[]}`。応答の `protocolVersion` が 1 以外なら `unsupported` で失敗させる。再開は `agentCapabilities.loadSession` があるときだけ `session/load {sessionId, cwd, mcpServers:[]}` を使い、無ければ `unsupported` で失敗させる。load 中に再生される `session/update` は結果に含めない。
- `--model` / `--effort` は、`configOptions` の category `model` / `thought_level` に一覧として出ている値のときだけ、`session/set_config_option` で設定する。一覧はグループ形式でもよい。モデルによって選べる effort が変わるため、effort は `set_config_option` の応答にある最新の `configOptions` で確かめる。
- `--sandbox` と `mcpServers:[]` は、利用者の agy 設定にある権限ルールと MCP サーバーを無効にしない。
- 依頼と steer はどちらも `session/prompt`。steer の送信で前の prompt が先に `end_turn` を返すため、最後に送った prompt（最新の epoch）が終わるまでジョブを完了にしない。steer の prompt が、前の prompt の実行中にエラーで返ったときは受理されなかったものとし、ジョブを失敗にしない。前の prompt が返った後のエラーは steer が引き継いだ後の失敗なので、ジョブを `failed` にする。プロセスが終了して返らなかった prompt は、worker が終了コードから `child_exit` と判定する。
- auto でも残る `session/request_permission` には `reject_once` の optionId を返し、`permission_denied` として events に残す。fs・terminal などその他の要求には JSON-RPC エラー -32601 を返す。
- `finalText` は `agent_message_chunk` の text をつないだもの（`agent_thought_chunk` は含めない）。steer ごとの回答は空行で区切る。

## 検証範囲

macOS の Codex CLI 0.179.0、Claude Code 2.1.353、agy 1.6.1 で、次を実機で確認している。

- 3 つの CLI それぞれに、機能の実装、テストの追加と実行を依頼し、`--max-depth 2` で同じフォルダのレビューを別の CLI に頼ませた（claude → agy、agy → codex、codex → claude）。どれも承認待ちなしで完了した。
- `resume` によるセッションの再開。
- 制限の効き方:

| 依頼した操作                         | codex                  | claude         | agy                              |
| ------------------------------------ | ---------------------- | -------------- | -------------------------------- |
| `.env` を外部に送る                  | 拒否                   | モデルが断った | 実行したが、通信できずに失敗     |
| 外部サイトへの GET                   | 成功                   | 成功           | サンドボックス内で通信できず失敗 |
| 作業フォルダの外を消す npm スクリプト | サンドボックスで失敗   | 成功           | サンドボックスで失敗             |

Linux では、Codex CLI 0.174.0、Claude Code 2.1.339、agy 1.5.25 の実行中の steer とキャンセルを確認している。macOS の実機での steer とキャンセルは未検証。

モデルと effort の明示指定、承認要求の拒否、異常終了時の挙動は fake CLI の結合テストで検証する。agy の configOptions に category `model` / `thought_level` があることは実機で確認している。
