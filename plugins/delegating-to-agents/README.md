# delegating-to-agents

Codex CLI・Claude Code・Antigravity CLI (agy) に作業をバックグラウンドで委譲し、状態確認・結果取得・追加指示 (steer)・キャンセル・セッション再開を共通の JSON コマンドで扱うスキルです。

- ジョブごとに detached worker が委譲先 CLI を1つ起動し、専用の Unix socket で制御します。対象は POSIX（Linux / macOS）、Node.js 24 以上で、TypeScript のままビルドせずに実行します。実行時の依存パッケージはありません。
- 各 CLI 公式の自動判定（auto）で動きます。作業フォルダ内の編集や安全なコマンドは確認なしで実行し、危険と判定された操作は拒否します。承認待ちで止まることはありません。
- 委譲先がさらに別のエージェントに相談することは、`--max-depth` で許可したときだけできます。既定では拒否します。
- 画面で開いているセッションは引き継ぎません。履歴の分岐を防ぐためです。
- state・イベント・stderr は `${XDG_STATE_HOME:-~/.local/state}/agent-plugins/delegating-to-agents/` に証跡として残り、自動では削除されません。

## 使い方

```bash
node skills/delegating-to-agents/scripts/delegate.mts start --agent codex --cwd "$PWD" --prompt-file req.txt
node skills/delegating-to-agents/scripts/delegate.mts start --agent codex --session <sessionId> --cwd "$PWD" --prompt-file req.txt  # 終了済みの既存セッションを引き継ぐ
node skills/delegating-to-agents/scripts/delegate.mts status <jobId>
node skills/delegating-to-agents/scripts/delegate.mts result <jobId>
```

手順と判断の流れは [SKILL.md](skills/delegating-to-agents/SKILL.md)、プロトコルと state の詳細は [references/protocol.md](skills/delegating-to-agents/references/protocol.md) を参照してください。

## テスト

```bash
npm ci          # 開発用依存の導入
npm run verify  # 型検査・lint・静的検査・結合テスト
npm test        # fake CLI と実際の delegate / worker プロセスを使う結合テスト (node:test)
npm run check   # node --check、権限迂回フラグの検査、SKILL.md の行数
```
