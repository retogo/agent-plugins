# delegating-to-agents プロトコル詳細

## 構成

- `scripts/delegate.mts`: CLI。引数を検証し、ロックを取り、state を作って worker を起動する。以降の操作は socket 経由で worker に送る。
- `scripts/worker.mts`: ジョブごとに1つの detached プロセス。委譲先 CLI を1つだけ、専用のプロセスグループで起動する。events.jsonl に書き込むのは worker だけ。state.json も実行中は worker だけが書く。delegate.mts が書くのは、ジョブ作成時の初期状態、worker が ready になる前に終了したときの `failed`、`cancel` が確定する `lost` の3つに限る。
- `scripts/lib/adapters/{codex,claude,agy}.mts`: CLI ごとのプロトコルの違いを吸収する。インターフェースは `lib/contract.mts` の `Adapter` / `AdapterContext`。

## 保存場所

| 物                            | 場所                                                                                         |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| state / events / stderr / 依頼文 | `<root>/jobs/<jobId>/{state.json,events.jsonl,stderr.log,prompt.txt}`（ディレクトリは 0700） |
| ロック                         | `<root>/locks/{writer,session}-<sha256>.lock`（O_EXCL で作成）                                  |
| 制御 socket                    | `${XDG_RUNTIME_DIR:-$TMPDIR}/d2a-<uid>/<jobId 先頭16桁>.sock`（ディレクトリ 0700、socket 0600）  |

`<root>` は `--state-dir`、`$XDG_STATE_HOME/agent-plugins/delegating-to-agents`、`$HOME/.local/state/agent-plugins/delegating-to-agents` の順に決まる。state.json は一時ファイルに書いてから rename で置き換える。socket のパスは sun_path の上限を考えて 100 バイト以下に収め、超える場合は起動を失敗させる。

## 状態遷移

```
starting ─┬─> running <──> waiting_approval
          │      │                │
          │      ├────────────────┴──> cancelling ──> cancelled | failed(timeout)
          │      └──> completed | failed
          └──> failed
(worker が終端状態を書かずに消えた非終端ジョブ) ── status で lost と表示 ── cancel で確認後に lost を記録
```

- worker が終端状態を書かずに消え、その PID も残っていない非終端ジョブは、status で `lost` と表示する。socket に届かなくても worker の PID が残っていれば、status / result は `worker_unreachable` で終了コード 5 を返す。

- 終端状態: `completed` / `failed` / `cancelled` / `lost`。終端状態への steer / approve / cancel は終了コード 4。
- 終端状態は、委譲先のプロセスが終了し、さらにそのプロセスグループが空になったことを確認してから書く。
- `exitReason`: `completed`, `agent_error`（委譲先がエラーを返した）, `interrupted`, `timeout`, `cancelled`, `child_exit`（結果を返す前に終了した）, `spawn_error`（CLI を起動できない）, `unsupported`（要求された機能を委譲先が広告していない）, `worker_error`。

## 停止シーケンス

1. プロトコルでの中断: codex `turn/interrupt`、claude の control_request `interrupt`、agy の `session/cancel` 通知。委譲先が、取り消された承認を中断より先に処理しないよう、承認より先に送る。
2. 待っている承認要求をすべて取り消す（codex `cancel`、claude `deny`、agy `outcome: cancelled`）。
3. 2 秒待ってから stdin を閉じ、さらに 2 秒待ってプロセスグループに SIGTERM、2 秒後に SIGKILL。
4. 通常完了のときも 3 から行い、親が終了した後にグループ内に残ったプロセスにも SIGTERM → SIGKILL を送る。

停止中に来た `cancel` は受け付け、同じ停止の完了を待つ。`cancel` は停止の最悪時間に余裕を足した時間だけ待ち、それでも終端にならなければ `worker_unreachable` を返す。

SIGKILL の後もグループが残った場合は `failed` / `worker_error` とし、ロックは解放せずに残す（手動で確認してから、ロックファイルを扱う）。worker 自身が SIGTERM を受けたときは cancel として扱う。PID だけを根拠に、知らないプロセスを kill することはない。

## ロック

- writer ロック: `workspace-write` のジョブが取る。キーは `git rev-parse --show-toplevel` の realpath（git 管理外なら cwd の realpath）。同じ checkout の別サブディレクトリでも競合し、別の worktree なら競合しない。read-only のジョブは取らない。
- session ロック: `resume` と `start --session` のジョブが取る。キーは `<agent>:<sessionId>`。このスキルのジョブ同士の競合だけを防ぎ、利用者が直接開いた CLI は検出しない。
- ロックを解放するのは、ロックファイルに記録された jobId のジョブだけ。古いロックを自動で回収することはない。

## CLI ごとの対応

### Codex (`codex app-server`、`jsonrpc` フィールド無しの JSON-RPC)

| 操作         | 送るもの                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------- |
| 起動         | `initialize {clientInfo}` → `initialized` 通知 → `thread/start {cwd, sandbox, approvalPolicy, model?}`         |
| 再開         | `thread/resume {threadId, cwd, sandbox, approvalPolicy, model?}`                                               |
| 依頼         | `turn/start {threadId, input:[{type:"text",text}], effort?}`                                                   |
| steer        | `turn/steer {threadId, expectedTurnId, input}`（ack は `accepted`）                                            |
| 中断         | `turn/interrupt {threadId, turnId}`                                                                            |
| 完了         | 現在の turn の `turn/completed` の `turn.status` / `turn.error` を見る                                          |
| 承認         | `item/commandExecution/requestApproval`, `item/fileChange/requestApproval` → `{decision: accept|decline|cancel}` |
| その他の要求 | JSON-RPC エラー -32601                                                                                         |

- read-only: `sandbox: "read-only"`, `approvalPolicy: "never"`。workspace-write: `sandbox: "workspace-write"`, `approvalPolicy: "on-request"`。
- `sessionId` は thread id、`activeTurnId` は turn id。`finalText` は `item/completed` の `agentMessage` の `text` を順に `\n\n` でつないだもの（reasoning は含めない）。

### Claude Code (`claude -p --input-format stream-json --output-format stream-json --verbose`)

- read-only の追加引数: `--restricted --strict-mcp-config --mcp-config {"mcpServers":{}} --tools Read,Glob,Grep --allowedTools Read,Glob,Grep --permission-mode dontAsk`。
- workspace-write の追加引数: `--permission-mode default --permission-prompt-tool stdio`（権限の確認が control_request `can_use_tool` として届く）。
- 任意: `--model`, `--effort`, `--resume <sessionId>`。
- 入力: `{"type":"user","message":{"role":"user","content":text},"parent_tool_use_id":null,"session_id":<既知の id または "">}`。
- `system/init` の `session_id` を sessionId として保存する。`assistant` の text や tool_use は events にだけ残す。
- `result` を受け取ったら stdin を閉じ、CLI の終了を待つ。終了コードが非ゼロなら `failed` / `child_exit` とする。正常終了なら最後の `result` の `is_error` / `subtype` で completed か failed を決め、`result` の文字列を `finalText` にする。
- steer は追加の user メッセージ（ack は `queued`）。最初の `result` の後は拒否する。
- 承認の応答: `{"type":"control_response","response":{"subtype":"success","request_id":…,"response":{"behavior":"allow","updatedInput":<元の input>}}}`、拒否は `{"behavior":"deny","message":…}`。`control_cancel_request` を受けたら、その承認待ちを取り下げる。
- `can_use_tool` 以外の control_request には `subtype: "error"` で応答する。`AskUserQuestion` は中継せず deny する。

### Antigravity CLI (`agy acp --sandbox`、Agent Client Protocol)

- workspace-write だけに対応する。`session/set_mode plan` や `--settings` の deny を設定しても書き込みが通ることを確認したため、read-only は `unsupported` として起動前に拒否する。
- `initialize {protocolVersion:1, clientCapabilities:{}, clientInfo}` → `session/new {cwd, mcpServers:[]}`。応答の `protocolVersion` が 1 以外なら `unsupported` で失敗させる。再開は `agentCapabilities.loadSession` があるときだけ `session/load {sessionId, cwd, mcpServers:[]}` を使い、無ければ `unsupported` で失敗させる。load 中に再生される `session/update` は結果に含めない。
- `--model` / `--effort` は、`configOptions` の category `model` / `thought_level` に一覧として出ている値のときだけ、`session/set_config_option` で設定する。一覧はグループ形式でもよい。モデルによって選べる effort が変わるため、effort は `set_config_option` の応答にある最新の `configOptions` で確かめる。
- `--sandbox` と `mcpServers:[]` は、利用者の agy 設定にある権限ルールと MCP サーバーを無効にしない。ワークスペース内の編集や設定で許可済みの操作は、承認要求を出さずに実行される。
- 依頼と steer はどちらも `session/prompt`。steer の送信で前の prompt が先に `end_turn` を返すため、最後に送った prompt（最新の epoch）が終わるまでジョブを完了にしない。steer の prompt が、前の prompt の実行中にエラーで返ったときは受理されなかったものとし、ジョブを失敗にしない。前の prompt が返った後のエラーは steer が引き継いだ後の失敗なので、ジョブを `failed` にする。プロセスが終了して返らなかった prompt は、worker が終了コードから `child_exit` と判定する。
- `session/request_permission` は中継し、`allow_once` / `reject_once` の optionId を返す。fs・terminal などその他の要求には JSON-RPC エラー -32601 を返す。
- `finalText` は `agent_message_chunk` の text をつないだもの（`agent_thought_chunk` は含めない）。steer ごとの回答は空行で区切る。

## 検証範囲

Linux で Codex CLI 0.174.0、Claude Code 2.1.339、agy 1.5.25 の起動・結果取得・実行中の steer・セッション再開・キャンセルを確認している。agy の承認中継も実機で確認した。

macOS で Codex CLI 0.179.0 と Claude Code 2.1.353 の起動・結果取得・`start --session` による引き継ぎを、read-only で確認している。macOS での agy と、実機での steer・キャンセル・承認中継は未検証。

モデルと effort の明示指定、各 CLI の承認イベントの全種類、異常終了時の挙動は fake CLI の結合テストで検証する。agy の configOptions に category `model` / `thought_level` があることは実機で確認している。
