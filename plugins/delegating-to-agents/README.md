# delegating-to-agents

Codex CLI・Claude Code・Antigravity CLI (agy) に、作業・レビュー・調査を委譲するスキルです。結果の取得、停止、セッションの再開までの手順をまとめています。

- 各 CLI の非対話実行を直接使います。専用のスクリプトやランタイムは要りません。対象は POSIX（Linux / macOS）です。
- 各 CLI 公式の自動判定（auto）で動きます。作業フォルダ内の編集や安全なコマンドは確認なしで実行し、危険と判定された操作は拒否します。
- バックグラウンドでの実行と停止には、呼び出し元のエージェントの機能を使います。
- 委譲先がさらに別のエージェントに相談するのは、ユーザーが許可したときだけです。

手順は [SKILL.md](skills/delegating-to-agents/SKILL.md)、実機で確認した範囲は [references/verification.md](skills/delegating-to-agents/references/verification.md) を参照してください。
