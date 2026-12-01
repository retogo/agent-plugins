#!/usr/bin/env python3
"""Generate the marketplace catalog from each plugin's Claude Code manifest.

Reads `plugins/*/.claude-plugin/plugin.json` and writes `./.claude-plugin/marketplace.json`.
Claude Code, Codex CLI, Antigravity CLI, Grok Build, and Muse Code all read this one
Claude Code format catalog and manifest.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
PLUGINS_DIR = REPO_ROOT / "plugins"
MARKETPLACE_PATH = REPO_ROOT / ".claude-plugin" / "marketplace.json"
MANIFEST_RELATIVE_PATH = Path(".claude-plugin") / "plugin.json"
DEFAULT_VERSION = "0.1.0"


def load_plugins(plugins_dir: Path) -> list[dict[str, Any]]:
    if not plugins_dir.exists():
        return []

    plugins: list[dict[str, Any]] = []
    for plugin_dir in sorted(p for p in plugins_dir.iterdir() if p.is_dir() and not p.name.startswith(".")):
        manifest_path = plugin_dir / MANIFEST_RELATIVE_PATH
        if not manifest_path.exists():
            continue
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
        data["_rel_path"] = f"plugins/{plugin_dir.name}"
        plugins.append(data)
    return plugins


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
                "version": p.get("version", DEFAULT_VERSION),
                "description": p.get("description", ""),
                "source": f"./{p['_rel_path']}",
            }
            for p in plugins
        ],
    }


def build_targets(plugins: list[dict[str, Any]]) -> dict[Path, dict[str, Any]]:
    return {MARKETPLACE_PATH: build_claude_marketplace(plugins)}


def format_json(data: dict[str, Any]) -> str:
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(description="Sync .claude-plugin/marketplace.json from plugins/*/.claude-plugin/plugin.json")
    parser.add_argument("--check", action="store_true", help="Exit non-zero if the catalog is out of sync")
    args = parser.parse_args()

    targets = build_targets(load_plugins(PLUGINS_DIR))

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
