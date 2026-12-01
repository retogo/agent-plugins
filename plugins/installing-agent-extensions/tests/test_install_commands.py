import sys
import unittest
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "skills" / "installing-agent-extensions" / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

from install_commands import (  # noqa: E402
    apply_plan,
    build_plan,
    detect_agents,
    format_plan,
    parse_agents,
    parse_muse_marketplaces,
)

ALL_AGENTS = ["claude", "codex", "antigravity", "muse", "grok"]
SKILL_SPEC = {"kind": "skill", "source": "mattpocock/skills", "skills": ["tdd", "grilling"]}


def by_agent(plan):
    return {step.agent: step for step in plan}


class SkillTest(unittest.TestCase):
    def test_user_scope_installs_once_into_shared_directory_and_links_claude(self):
        plan = build_plan(SKILL_SPEC, "user", ALL_AGENTS)
        self.assertEqual(len(plan), 1)
        step = plan[0]
        self.assertEqual(step.status, "run")
        self.assertEqual(
            step.commands,
            [["npx", "--yes", "skills", "add", "mattpocock/skills", "--skill", "tdd", "grilling",
              "-g", "-a", "codex", "claude-code", "-y"]],
        )

    def test_project_scope_installs_into_the_repository(self):
        plan = build_plan(SKILL_SPEC, "project", ALL_AGENTS)
        self.assertEqual(
            plan[0].commands,
            [["npx", "--yes", "skills", "add", "mattpocock/skills", "--skill", "tdd", "grilling",
              "-a", "codex", "claude-code", "-y"]],
        )

    def test_targets_only_the_requested_agents(self):
        codex_only = build_plan(SKILL_SPEC, "user", ["codex"])[0].commands[0]
        claude_only = build_plan(SKILL_SPEC, "user", ["claude"])[0].commands[0]
        self.assertEqual(codex_only[-4:], ["-g", "-a", "codex", "-y"])
        self.assertEqual(claude_only[-4:], ["-g", "-a", "claude-code", "-y"])

    def test_no_agents_means_no_steps(self):
        self.assertEqual(build_plan(SKILL_SPEC, "user", []), [])

    def test_local_scope_is_unsupported(self):
        plan = build_plan(SKILL_SPEC, "local", ALL_AGENTS)
        self.assertEqual([(s.status, s.commands) for s in plan], [("unsupported", [])])


STDIO_MCP = {"kind": "mcp", "name": "codegraph", "command": "codegraph", "args": ["serve", "--mcp"]}
HTTP_MCP = {"kind": "mcp", "name": "context7", "url": "https://mcp.context7.com/mcp"}


class McpTest(unittest.TestCase):
    def test_user_scope_stdio_uses_each_cli_and_skips_grok_reading_claude(self):
        steps = by_agent(build_plan(STDIO_MCP, "user", ALL_AGENTS))
        server = ["--", "codegraph", "serve", "--mcp"]
        self.assertEqual(steps["claude"].commands, [["claude", "mcp", "add", "-s", "user", "codegraph", *server]])
        self.assertEqual(steps["codex"].commands, [["codex", "mcp", "add", "codegraph", *server]])
        self.assertEqual(steps["antigravity"].commands, [["agy", "mcp", "add", "codegraph", *server]])
        self.assertEqual(steps["muse"].commands, [["muse", "mcp", "add", "codegraph", "--user", *server]])
        self.assertEqual({a: s.status for a, s in steps.items()},
                         {"claude": "run", "codex": "run", "antigravity": "run", "muse": "run", "grok": "skip"})

    def test_user_scope_http_uses_each_cli_url_form(self):
        steps = by_agent(build_plan(HTTP_MCP, "user", ALL_AGENTS))
        url = "https://mcp.context7.com/mcp"
        self.assertEqual(steps["claude"].commands,
                         [["claude", "mcp", "add", "-s", "user", "--transport", "http", "context7", url]])
        self.assertEqual(steps["codex"].commands, [["codex", "mcp", "add", "context7", "--url", url]])
        self.assertEqual(steps["antigravity"].commands, [["agy", "mcp", "add", "context7", url]])
        self.assertEqual(steps["muse"].commands, [["muse", "mcp", "add", "context7", "--url", url, "--user"]])

    def test_codex_http_is_manual_because_it_waits_for_browser_oauth(self):
        steps = by_agent(build_plan(HTTP_MCP, "user", ["codex"]))
        self.assertEqual(steps["codex"].status, "manual")
        self.assertIn("OAuth", steps["codex"].reason)

    def test_project_scope_writes_shared_mcp_json_once_via_claude(self):
        steps = by_agent(build_plan(STDIO_MCP, "project", ALL_AGENTS))
        self.assertEqual(steps["claude"].commands,
                         [["claude", "mcp", "add", "-s", "project", "codegraph", "--", "codegraph", "serve", "--mcp"]])
        self.assertEqual({a: s.status for a, s in steps.items()},
                         {"claude": "run", "codex": "unsupported", "antigravity": "unsupported",
                          "muse": "skip", "grok": "skip"})

    def test_local_scope_is_claude_only(self):
        steps = by_agent(build_plan(STDIO_MCP, "local", ALL_AGENTS))
        self.assertEqual(steps["claude"].commands,
                         [["claude", "mcp", "add", "-s", "local", "codegraph", "--", "codegraph", "serve", "--mcp"]])
        self.assertEqual({a: s.status for a, s in steps.items()},
                         {"claude": "run", "codex": "unsupported", "antigravity": "unsupported",
                          "muse": "unsupported", "grok": "unsupported"})

    def test_env_is_passed_in_each_cli_form(self):
        spec = {**STDIO_MCP, "env": {"LOG_LEVEL": "debug"}}
        steps = by_agent(build_plan(spec, "user", ["claude", "codex", "antigravity", "muse"]))
        server = ["--", "codegraph", "serve", "--mcp"]
        self.assertEqual(steps["claude"].commands,
                         [["claude", "mcp", "add", "-s", "user", "codegraph", "-e", "LOG_LEVEL=debug", *server]])
        self.assertEqual(steps["codex"].commands,
                         [["codex", "mcp", "add", "--env", "LOG_LEVEL=debug", "codegraph", *server]])
        self.assertEqual(steps["antigravity"].commands,
                         [["agy", "mcp", "add", "-e", "LOG_LEVEL=debug", "codegraph", *server]])
        self.assertEqual(steps["muse"].commands,
                         [["muse", "mcp", "add", "codegraph", "-e", "LOG_LEVEL=debug", "--user", *server]])

    def test_grok_gets_its_own_entry_without_claude(self):
        steps = by_agent(build_plan(HTTP_MCP, "project", ["grok", "muse"]))
        self.assertEqual(steps["grok"].commands,
                         [["grok", "mcp", "add", "-s", "project", "-t", "http", "context7",
                           "https://mcp.context7.com/mcp"]])
        self.assertEqual(steps["muse"].commands,
                         [["muse", "mcp", "add", "context7", "--url", "https://mcp.context7.com/mcp", "--project"]])


PLUGIN_SOURCE = "https://github.com/mattpocock/skills"
PLUGIN = {"kind": "plugin", "source": PLUGIN_SOURCE, "marketplace": "mattpocock", "plugin": "mattpocock-skills"}


class PluginTest(unittest.TestCase):
    def test_user_scope_adds_marketplace_then_installs(self):
        steps = by_agent(build_plan(PLUGIN, "user", ALL_AGENTS))
        plugin_id = "mattpocock-skills@mattpocock"
        self.assertEqual(steps["claude"].commands, [
            ["claude", "plugin", "marketplace", "add", "--scope", "user", PLUGIN_SOURCE],
            ["claude", "plugin", "install", "-s", "user", plugin_id],
        ])
        self.assertEqual(steps["codex"].commands, [
            ["codex", "plugin", "marketplace", "add", PLUGIN_SOURCE],
            ["codex", "plugin", "add", plugin_id],
        ])
        self.assertEqual(steps["antigravity"].commands, [["agy", "plugin", "install", PLUGIN_SOURCE]])
        self.assertEqual(steps["muse"].commands, [
            ["muse", "plugins", "marketplace", "add", "mattpocock", PLUGIN_SOURCE],
            ["muse", "plugins", "install", plugin_id],
        ])
        self.assertEqual(steps["grok"].status, "skip")

    def test_muse_skips_adding_an_already_registered_marketplace(self):
        steps = by_agent(build_plan(PLUGIN, "user", ["muse"], muse_marketplaces={"mattpocock"}))
        self.assertEqual(steps["muse"].commands, [["muse", "plugins", "install", "mattpocock-skills@mattpocock"]])

    def test_parses_registered_muse_marketplaces(self):
        listing = '{"marketplaces": [{"name": "mattpocock", "plugin_count": 0}], "warnings": []}'
        self.assertEqual(parse_muse_marketplaces(listing), {"mattpocock"})

    def test_grok_without_claude_needs_the_user_to_trust_the_plugin(self):
        steps = by_agent(build_plan(PLUGIN, "user", ["grok"]))
        self.assertEqual(steps["grok"].status, "manual")
        self.assertEqual(steps["grok"].commands, [["grok", "plugin", "install", PLUGIN_SOURCE, "--trust"]])

    def test_antigravity_installs_from_the_plugin_directory_when_given(self):
        plugin_dir = "https://github.com/retogo/agent-plugins/tree/main/plugins/example"
        spec = {**PLUGIN, "antigravity_source": plugin_dir}
        steps = by_agent(build_plan(spec, "user", ["antigravity"]))
        self.assertEqual(steps["antigravity"].commands, [["agy", "plugin", "install", plugin_dir]])

    def test_project_scope_is_claude_only(self):
        steps = by_agent(build_plan(PLUGIN, "project", ALL_AGENTS))
        self.assertEqual(steps["claude"].commands[-1],
                         ["claude", "plugin", "install", "-s", "project", "mattpocock-skills@mattpocock"])
        self.assertEqual({a: s.status for a, s in steps.items()},
                         {"claude": "run", "codex": "unsupported", "antigravity": "unsupported",
                          "muse": "unsupported", "grok": "unsupported"})


class SpecValidationTest(unittest.TestCase):
    def assert_rejected(self, spec, scope="user", message=""):
        with self.assertRaisesRegex(ValueError, message):
            build_plan(spec, scope, ALL_AGENTS)

    def test_rejects_unknown_kind(self):
        self.assert_rejected({"kind": "theme", "source": "x"}, message="kind")

    def test_rejects_unknown_scope(self):
        self.assert_rejected(SKILL_SPEC, scope="global", message="scope")

    def test_rejects_missing_required_fields(self):
        self.assert_rejected({"kind": "plugin", "source": PLUGIN_SOURCE, "plugin": "p"}, message="marketplace")
        self.assert_rejected({"kind": "skill", "source": "a/b", "skills": []}, message="skills")

    def test_rejects_strings_where_lists_are_expected(self):
        self.assert_rejected({"kind": "skill", "source": "a/b", "skills": "tdd"}, message="skills")
        self.assert_rejected({**STDIO_MCP, "args": "-y foo"}, message="args")

    def test_rejects_env_that_is_not_an_object_of_strings(self):
        self.assert_rejected({**STDIO_MCP, "env": ["LOG_LEVEL=debug"]}, message="env")
        self.assert_rejected({**STDIO_MCP, "env": {"PORT": 8080}}, message="env")

    def test_rejects_args_or_env_with_url(self):
        self.assert_rejected({**HTTP_MCP, "args": ["x"]}, message="url")
        self.assert_rejected({**HTTP_MCP, "env": {"A": "b"}}, message="url")

    def test_mcp_needs_exactly_one_of_command_or_url(self):
        self.assert_rejected({"kind": "mcp", "name": "x"}, message="command")
        self.assert_rejected({"kind": "mcp", "name": "x", "command": "c", "url": "https://x"}, message="command")


class CliTest(unittest.TestCase):
    def test_detects_agents_by_their_binary_names(self):
        installed = {"claude", "agy", "grok"}
        self.assertEqual(detect_agents(lambda binary: binary in installed), ["claude", "antigravity", "grok"])

    def test_parse_agents_strips_spaces(self):
        self.assertEqual(parse_agents("claude, codex"), ["claude", "codex"])

    def test_parse_agents_rejects_unknown_names(self):
        with self.assertRaisesRegex(ValueError, "antigravity"):
            parse_agents("claude,agy")

    def test_plan_shows_commands_and_reasons(self):
        text = format_plan(build_plan(STDIO_MCP, "project", ["claude", "codex", "grok"]))
        self.assertIn("[run] claude\n  $ claude mcp add -s project codegraph -- codegraph serve --mcp", text)
        self.assertIn("[unsupported] codex: codex は project スコープに対応していない", text)
        self.assertIn("[skip] grok: Grok は Claude Code の設定を直接読む", text)

    def test_apply_runs_only_runnable_steps_and_stops_at_first_failure(self):
        plan = build_plan(PLUGIN, "user", ["claude", "codex", "antigravity", "grok"])
        executed = []

        def runner(command):
            executed.append(command[0])
            return 1 if command[0] == "codex" else 0

        self.assertEqual(apply_plan(plan, runner), 1)
        self.assertEqual(executed, ["claude", "claude", "codex"])


if __name__ == "__main__":
    unittest.main()
