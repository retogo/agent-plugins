# エージェントごとの対応表

`scripts/install_commands.py` が前提にしている各 CLI の挙動。確認した版は Claude Code 2.1.333、Codex CLI 0.172.0、Antigravity CLI 1.5.20、Muse Code 1.4.25、Grok Build 1.0.92。

## 対応スコープとコマンド

### skill

対象エージェント分を `npx --yes skills add <source> --skill <名前>... -a <対象> -y` の1回で入れる。user スコープでは `-g` を付ける。
`-a` には、Codex・Antigravity・Muse・Grok のどれかが対象なら `codex` を、Claude Code が対象なら `claude-code` を入れる。Claude Code だけが対象のときは `.agents/skills` を作らず、`.claude/skills` に直接コピーする。

| スコープ | 実体の置き場                         | Claude Code                                     |
| -------- | ------------------------------------ | ----------------------------------------------- |
| user     | `~/.agents/skills/<name>`            | `~/.claude/skills/<name>` に symlink            |
| project  | `<リポジトリ>/.agents/skills/<name>` | `<リポジトリ>/.claude/skills/<name>` に symlink |
| local    | 対応なし                             | 対応なし                                        |

Codex・Grok・Muse・Antigravity は `.agents/skills` を直接読む。Claude Code は `.claude/skills` しか読まないため symlink が要る。

### MCP

| CLI         | user                               | project                            | local                                   | コマンド                            |
| ----------- | ---------------------------------- | ---------------------------------- | --------------------------------------- | ----------------------------------- |
| Claude Code | `~/.claude.json`                   | `<リポジトリ>/.mcp.json`           | `~/.claude.json` のプロジェクト別の項目 | `claude mcp add -s <scope>`         |
| Muse        | `~/.config/muse/settings.json`     | `<リポジトリ>/.mcp.json`           | 対応なし                                | `muse mcp add --user` / `--project` |
| Grok        | `~/.grok/config.toml`              | `<ディレクトリ>/.grok/config.toml` | 対応なし                                | `grok mcp add -s <scope>`           |
| Codex       | `~/.codex/config.toml`             | CLI では書けない                   | 対応なし                                | `codex mcp add`                     |
| Antigravity | `~/.gemini/config/mcp_config.json` | CLI では書けない                   | 対応なし                                | `agy mcp add`                       |

API キーなどを後から設定する場合も、この書き込み先の該当サーバーの `env` に値を入れる。

### plugin

| CLI         | 対応スコープ         | コマンド                                                                                                             |
| ----------- | -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Claude Code | user・project・local | `claude plugin marketplace add --scope <scope> <source>` → `claude plugin install -s <scope> <plugin>@<marketplace>` |
| Codex       | user                 | `codex plugin marketplace add <source>` → `codex plugin add <plugin>@<marketplace>`                                  |
| Muse        | user                 | `muse plugins marketplace add <marketplace> <source>` → `muse plugins install <plugin>@<marketplace>`                |
| Antigravity | user                 | `agy plugin install <プラグインのディレクトリの URL>`                                                                |
| Grok        | user                 | `grok plugin install <source> --trust`                                                                               |

Claude Code と Codex は、登録済みのマーケットプレイスを追加し直しても成功する。Muse は失敗するため、スクリプトは `muse plugins marketplace list --json` で登録済みかを調べ、登録済みなら追加を省く。
Codex・Muse・Antigravity・Grok は Claude Code 形式のプラグインをそのまま受け付ける。Antigravity はインストール時に hooks の matcher や `${CLAUDE_PLUGIN_ROOT}` を自動で変換する。

## スクリプトが `[skip]` や `[manual]` にする理由

| 状況                                                       | 扱い       | 理由                                                                                                                         |
| ---------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Claude Code があるときの Grok                              | `[skip]`   | Grok は Claude Code の skill・MCP（`~/.claude.json`・`.mcp.json`）・plugin を直接読む。Grok にも入れると同じものが二重に並ぶ |
| Claude Code があるときの、Muse への project スコープの MCP | `[skip]`   | 両者は同じ `.mcp.json` を使う。Muse は同名のエントリがあると追加を拒否する                                                   |
| Codex への HTTP の MCP                                     | `[manual]` | OAuth 対応のサーバーだと、追加した直後にブラウザでの認可を待ち、応答が無いと待ち時間切れで失敗する                           |
| Claude Code が無いときの、Grok への plugin                 | `[manual]` | プラグインの hooks・MCP・skills を信頼するかどうか（`--trust`）はユーザーが判断する                                          |

## 既知の制限

- Muse は symlink を含むプラグインをインストールしない。マーケットプレイスの追加時に警告を出して、そのプラグインを飛ばす。
