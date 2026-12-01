# installing-agent-extensions

GitHub などで公開されている skill・MCP サーバー・plugin を、Claude Code / Codex CLI / Antigravity CLI / Muse Code / Grok Build に、各 CLI の公式コマンドでまとめてインストールするスキルです。

- 入れる対象の種類とスコープ（user / project / local）はエージェントが判断し、各 CLI のコマンドは `scripts/install_commands.py` が組み立てます。
- 他のエージェント経由で届くものは入れず、対応していないスコープは別のスコープに置き換えずに「未対応」と表示します。
- ブラウザでの認可や信頼の判断が要る手順は、コマンドを示すだけで自動では実行しません。

## スクリプトを直接使う

```bash
python3 skills/installing-agent-extensions/scripts/install_commands.py --scope user --spec - <<'EOF'
{"kind": "mcp", "name": "context7", "url": "https://mcp.context7.com/mcp"}
EOF
```

計画を表示するだけで、`--apply` を付けたときだけ実行します。仕様の書き方は [SKILL.md](skills/installing-agent-extensions/SKILL.md) を参照してください。

## テスト

```bash
python3 tests/test_install_commands.py
```
