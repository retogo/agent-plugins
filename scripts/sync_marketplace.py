#!/usr/bin/env python3
"""Generate marketplace catalog manifests for all target coding agent CLIs.

Scans `plugins/*/plugin.json` as the single source of truth and writes:
  - ./marketplace.json                    (Antigravity CLI)
  - ./.agents/plugins/marketplace.json    (Codex CLI)
  - ./.grok-plugin/marketplace.json       (Grok Build)
  - ./.claude-plugin/marketplace.json     (Claude Code / npx skills)
  - ./plugins/*/.claude-plugin/plugin.json (Claude Code 形式のマニフェスト。Muse が読む)
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
REPO_SLUG = "retogo/agent-plugins"
REPO_URL = f"https://github.com/{REPO_SLUG}"


def load_plugins() -> list[dict[str, Any]]:
    plugins_dir = REPO_ROOT / "plugins"
    if not plugins_dir.exists():
        return []

    plugins: list[dict[str, Any]] = []
    for plugin_dir in sorted(p for p in plugins_dir.iterdir() if p.is_dir() and not p.name.startswith(".")):
        manifest_path = plugin_dir / "plugin.json"
        if not manifest_path.exists():
            continue
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        data["_dir_name"] = plugin_dir.name
        data["_rel_path"] = f"plugins/{plugin_dir.name}"
        plugins.append(data)
    return plugins


def build_antigravity_marketplace(plugins: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "$schema": "https://antigravity.google/schemas/v1/marketplace.json",
        "name": "retogo-agent-plugins",
        "repository": REPO_URL,
        "plugins": [
            {
                "name": p["name"],
                "displayName": p.get("displayName", p["name"]),
                "version": p.get("version", "0.1.0"),
                "path": p["_rel_path"],
                "category": p.get("category", "Developer Tools"),
                "description": p.get("description", ""),
            }
            for p in plugins
        ],
    }


def build_codex_marketplace(plugins: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "name": "retogo-agent-plugins",
        "interface": {
            "displayName": "retogo Agent Plugins",
        },
        "plugins": [
            {
                "name": p["name"],
                "description": p.get("description", ""),
                "category": p.get("category", "Productivity"),
                "interface": {
                    "displayName": p.get("displayName", p["name"]),
                },
                "source": {
                    "source": "local",
                    "path": f"./{p['_rel_path']}",
                },
                "policy": {
                    "installation": "AVAILABLE",
                    "authentication": "ON_INSTALL",
                },
            }
            for p in plugins
        ],
    }


def build_grok_marketplace(plugins: list[dict[str, Any]]) -> dict[str, Any]:
    entries: list[dict[str, Any]] = []
    for p in plugins:
        entry: dict[str, Any] = {
            "name": p["name"],
            "version": p.get("version", "0.1.0"),
            "description": p.get("description", ""),
            "path": p["_rel_path"],
            "source": {
                "type": "local",
                "path": f"./{p['_rel_path']}",
            },
        }
        entries.append(entry)

    return {
        "name": "retogo-agent-plugins",
        "repository": REPO_URL,
        "plugins": entries,
    }


def build_claude_marketplace(plugins: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "$schema": "https://anthropic.com/claude-code/marketplace.schema.json",
        "name": "retogo-agent-plugins",
        "description": "Portable plugins and skills for coding agents",
        "owner": {
            "name": "retogo",
        },
        "metadata": {
            "pluginRoot": "./plugins",
        },
        "plugins": [
            {
                "name": p["name"],
                "version": p.get("version", "0.1.0"),
                "description": p.get("description", ""),
                "source": f"./{p['_rel_path']}",
            }
            for p in plugins
        ],
    }


CLAUDE_PLUGIN_FIELDS = ("name", "version", "description", "author", "homepage", "repository", "license", "keywords")


def build_claude_plugin_manifest(plugin: dict[str, Any]) -> dict[str, Any]:
    return {field: plugin[field] for field in CLAUDE_PLUGIN_FIELDS if field in plugin}


def build_targets(plugins: list[dict[str, Any]]) -> dict[Path, dict[str, Any]]:
    targets: dict[Path, dict[str, Any]] = {
        REPO_ROOT / "marketplace.json": build_antigravity_marketplace(plugins),
        REPO_ROOT / ".agents" / "plugins" / "marketplace.json": build_codex_marketplace(plugins),
        REPO_ROOT / ".grok-plugin" / "marketplace.json": build_grok_marketplace(plugins),
        REPO_ROOT / ".claude-plugin" / "marketplace.json": build_claude_marketplace(plugins),
    }
    # Muse はルートの plugin.json（Antigravity の形式）を読まないため、Claude Code 形式のマニフェストも置く
    for plugin in plugins:
        targets[REPO_ROOT / plugin["_rel_path"] / ".claude-plugin" / "plugin.json"] = build_claude_plugin_manifest(plugin)
    return targets


def format_json(data: dict[str, Any]) -> str:
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="Sync marketplace.json catalogs from plugins/*/plugin.json")
    parser.add_argument("--check", action="store_true", help="Exit non-zero if any catalog file is out of sync")
    args = parser.parse_args()

    targets = build_targets(load_plugins())

    out_of_sync: list[Path] = []
    for path, payload in targets.items():
        rendered = format_json(payload)
        if args.check:
            if not path.exists() or path.read_text(encoding="utf-8") != rendered:
                out_of_sync.append(path)
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(rendered, encoding="utf-8")
            print(f"Updated {path.relative_to(REPO_ROOT)}")

    if args.check and out_of_sync:
        for p in out_of_sync:
            print(f"Out of sync: {p.relative_to(REPO_ROOT)}", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
