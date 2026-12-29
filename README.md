# agent-plugins

複数のコーディングエージェント（**Claude Code**, **Codex CLI**, **Antigravity CLI**, **Grok Build**, **Muse Code**）および **`npx skills`** で共通利用できるプラグイン＆スキル集です。

## 収録プラグイン・スキル

| プラグイン                                                             | 含まれるスキル                | 概要                                                                                         |
| :--------------------------------------------------------------------- | :---------------------------- | :------------------------------------------------------------------------------------------- |
| [`installing-agent-extensions`](./plugins/installing-agent-extensions) | `installing-agent-extensions` | 公開されている skill・MCP・plugin を、各エージェントの公式コマンドでまとめてインストールする |
| [`delegating-to-agents`](./plugins/delegating-to-agents) | `delegating-to-agents` | Codex・Claude Code・Antigravity CLI に作業・レビュー・調査を委譲し、結果の取得、停止、再開を行う |
| [`crafting-3d-assets`](./plugins/crafting-3d-assets) | `crafting-3d-assets` | Three.js・Blender で 3D アセットやシーンを作り、数値の検査と批評を挟みながら段階的に品質を上げる |

---

## インストール方法

### 1. スキル単体として導入（`npx skills`）

プラグイン丸ごとではなく、必要なスキル単体だけを導入したい場合：

```bash
# 対話形式でスキルを選択して導入
npx skills add retogo/agent-plugins

# スキル名を指定してピンポイント導入（グローバル環境へ）
npx skills add retogo/agent-plugins --skill <skill-name> -g
```

### 2. 各 CLI の Plugin / Marketplace として導入

#### Antigravity CLI (`agy`)

```bash
agy plugin install https://github.com/retogo/agent-plugins/tree/main/plugins/<plugin-name>
```

#### Codex CLI (`codex`)

```bash
codex plugin marketplace add https://github.com/retogo/agent-plugins.git
codex plugin add <plugin-name>@retogo-agent-plugins
```

#### Grok Build (`grok`)

```bash
grok plugin marketplace add https://github.com/retogo/agent-plugins.git
```

#### Claude Code (`claude`)

```text
/plugin marketplace add retogo/agent-plugins
/plugin install <plugin-name>@retogo-agent-plugins
```

#### Muse Code (`muse`)

```bash
muse plugins marketplace add retogo-agent-plugins https://github.com/retogo/agent-plugins.git
muse plugins install <plugin-name>@retogo-agent-plugins
```

---

## ディレクトリ設計とルート定義ファイルについて

カタログとマニフェストは Claude Code 形式だけを置いています。Claude Code・Codex CLI・Antigravity CLI・Grok Build・Muse Code のいずれも、この形式を読んでインストールできます。

```text
agent-plugins/
├── .claude-plugin/marketplace.json  # [自動生成] マーケットプレイスのカタログ
├── plugins/                         # 【唯一の実体】手動編集するプラグイン・スキル群
│   └── <plugin-name>/
│       ├── .claude-plugin/plugin.json  # プラグイン定義の正本
│       └── skills/<skill-name>/
│           └── SKILL.md
├── scripts/
│   ├── sync_marketplace.py          # plugins/*/.claude-plugin/plugin.json からカタログを生成
│   └── validate.py                  # フロントマター・スキーマ・リンク切れ検証
└── tests/                           # scripts/ のテスト
```

### 開発・更新フロー

`plugins/` 配下を編集したら、以下のコマンドでカタログの再生成・バリデーション・テストを実行してください。

```bash
python3 scripts/sync_marketplace.py
python3 scripts/validate.py
python3 -m unittest discover -s tests
```

## License

[MIT](./LICENSE)
