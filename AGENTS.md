# Repository Guidelines (`agent-plugins`)

このリポジトリは、複数のコーディングエージェント（Claude Code / Codex CLI / Antigravity CLI / Grok Build / Muse Code）および `npx skills` 向けに、Plugin と Agent Skills (`SKILL.md`) を一元管理・配信するためのモノレポです。

## 基本原則

1. **Single Source of Truth（唯一の実体）**
   - 手動で作成・編集するプラグインおよびスキルの実体は、必ず `plugins/<plugin-name>/` 配下に配置する。
   - ルート直下の各種マーケットプレイス定義ファイル（`marketplace.json`, `.agents/plugins/marketplace.json`, `.grok-plugin/marketplace.json`, `.claude-plugin/marketplace.json`）は自動生成ファイルであるため、直接手編集せず `python3 scripts/sync_marketplace.py` で更新する。
   - プラグイン内の `.claude-plugin/plugin.json` も、`plugins/<plugin-name>/plugin.json` から生成するファイルなので手編集しない。

2. **自己完結性とパス安全性**
   - 各プラグイン（`plugins/<plugin-name>/`）はディレクトリ単体で完結させる。
   - プラグイン外を指す相対パス（`../`）やシンボリックリンクをプラグイン内部に含めない（各 CLI の厳格なバリデーションを通すため）。

3. **スキル名の一意性**
   - `npx skills add retogo/agent-plugins --skill <skill-name>` で単体指定できるよう、`<skill-name>` はリポジトリ内の全プラグインを通じて一意な `kebab-case` にする。
   - ディレクトリ名と `SKILL.md` フロントマターの `name` は必ず一致させる。

4. **Progressive Disclosure（段階的開示）**
   - `SKILL.md` は起動判断に必要な `description` とコア手順・判断フローに絞り、目安として 300 行以内に保つ。
   - 詳細な仕様表・変換ルール・長文ドキュメントは `references/` に分離し、`SKILL.md` から相対リンクで参照させる。
   - 機械的・決定論的に処理できる作業は `scripts/` にスクリプトとして切り出す。

## 変更後の必須チェック

プラグインやスキルを追加・更新したら、コミット前に必ず以下を実行すること：

```bash
python3 scripts/sync_marketplace.py
python3 scripts/validate.py
python3 -m unittest discover -s tests
```
