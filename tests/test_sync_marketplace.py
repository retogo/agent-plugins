import sys
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

from sync_marketplace import build_claude_plugin_manifest, build_targets  # noqa: E402

PLUGIN = {
    "$schema": "https://antigravity.google/schemas/v1/plugin.json",
    "name": "example",
    "displayName": "Example",
    "version": "0.2.0",
    "description": "An example plugin.",
    "author": {"name": "retogo"},
    "logo": "assets/logo.svg",
    "category": "Developer Tools",
    "keywords": ["example"],
    "license": "MIT",
    "_dir_name": "example",
    "_rel_path": "plugins/example",
}


class ClaudePluginManifestTest(unittest.TestCase):
    def test_keeps_only_fields_claude_code_understands(self):
        self.assertEqual(build_claude_plugin_manifest(PLUGIN), {
            "name": "example",
            "version": "0.2.0",
            "description": "An example plugin.",
            "author": {"name": "retogo"},
            "keywords": ["example"],
            "license": "MIT",
        })


class TargetsTest(unittest.TestCase):
    def test_generates_a_claude_manifest_inside_each_plugin(self):
        targets = build_targets([PLUGIN])
        manifest_path = REPO_ROOT / "plugins" / "example" / ".claude-plugin" / "plugin.json"
        self.assertEqual(targets[manifest_path], build_claude_plugin_manifest(PLUGIN))
        self.assertIn(REPO_ROOT / ".claude-plugin" / "marketplace.json", targets)


if __name__ == "__main__":
    unittest.main()
