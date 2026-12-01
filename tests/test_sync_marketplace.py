import json
import sys
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "scripts"))

from sync_marketplace import build_targets, load_plugins  # noqa: E402

MANIFEST = {
    "name": "example",
    "version": "0.2.0",
    "description": "An example plugin.",
    "author": {"name": "retogo"},
}


class LoadPluginsTest(unittest.TestCase):
    def test_reads_the_claude_code_manifest_of_each_plugin(self):
        with tempfile.TemporaryDirectory() as tmp:
            plugins_dir = Path(tmp)
            manifest_dir = plugins_dir / "example" / ".claude-plugin"
            manifest_dir.mkdir(parents=True)
            (manifest_dir / "plugin.json").write_text(json.dumps(MANIFEST), encoding="utf-8")
            root_only = plugins_dir / "root-only"
            root_only.mkdir()
            (root_only / "plugin.json").write_text(json.dumps({"name": "root-only"}), encoding="utf-8")

            plugins = load_plugins(plugins_dir)

        self.assertEqual([p["name"] for p in plugins], ["example"])
        self.assertEqual(plugins[0]["_rel_path"], "plugins/example")


class TargetsTest(unittest.TestCase):
    def test_generates_only_the_claude_code_marketplace(self):
        plugin = {**MANIFEST, "_rel_path": "plugins/example"}
        targets = build_targets([plugin])
        self.assertEqual(list(targets), [REPO_ROOT / ".claude-plugin" / "marketplace.json"])
        entry = targets[REPO_ROOT / ".claude-plugin" / "marketplace.json"]["plugins"][0]
        self.assertEqual(entry, {
            "name": "example",
            "version": "0.2.0",
            "description": "An example plugin.",
            "source": "./plugins/example",
        })


if __name__ == "__main__":
    unittest.main()
