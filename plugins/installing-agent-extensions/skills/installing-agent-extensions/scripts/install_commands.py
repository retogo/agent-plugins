#!/usr/bin/env python3
"""Build and run the native install commands of each coding agent CLI."""

from __future__ import annotations

import argparse
import json
import shlex
import shutil
import subprocess
import sys
from collections.abc import Set
from dataclasses import dataclass, field
from pathlib import Path

AGENT_BINARIES = {
    "claude": "claude",
    "codex": "codex",
    "antigravity": "agy",
    "muse": "muse",
    "grok": "grok",
}
SCOPES = ("user", "project", "local")
REQUIRED_FIELDS = {
    "skill": ("source", "skills"),
    "plugin": ("source", "marketplace", "plugin"),
    "mcp": ("name",),
}

INVALID_INPUT_EXIT_CODE = 2

RUN = "run"
SKIP = "skip"
UNSUPPORTED = "unsupported"
MANUAL = "manual"

SHARED_SKILLS_AGENT = "npx skills"
# npx skills の codex は実体を .agents/skills に置く。Codex・Antigravity・Muse・Grok はそこを直接読む
SHARED_SKILLS_DIR_TARGET = "codex"
SHARED_SKILLS_DIR_READERS = {"codex", "antigravity", "muse", "grok"}
# npx skills の claude-code は、shared の実体があれば .claude/skills に symlink を張り、無ければコピーする
CLAUDE_SKILLS_TARGET = "claude-code"
SKILL_SCOPES = {"user", "project"}

MCP_SCOPES = {
    "claude": {"user", "project", "local"},
    "codex": {"user"},
    "antigravity": {"user"},
    "muse": {"user", "project"},
    "grok": {"user", "project"},
}
GROK_READS_CLAUDE_REASON = "Grok は Claude Code の設定を直接読むため、Claude Code に入れれば届く"
SHARED_MCP_JSON_REASON = "project スコープの MCP は Claude Code と同じ .mcp.json に書くため、Claude Code が書けば届く"
CODEX_OAUTH_REASON = "Codex は OAuth 対応の HTTP サーバーを追加すると、その場でブラウザでの認可を待つため、手動で実行する"
GROK_TRUST_REASON ="Grok はプラグインの hooks・MCP・skills を信頼するか（--trust）の判断が要るため、内容を確認してから手動で実行する"

PLUGIN_SCOPES = {
    "claude": {"user", "project", "local"},
    "codex": {"user"},
    "antigravity": {"user"},
    "muse": {"user"},
    "grok": {"user"},
}


@dataclass
class Step:
    agent: str
    status: str
    commands: list[list[str]] = field(default_factory=list)
    reason: str = ""


def parse_agents(raw: str) -> list[str]:
    agents = [name.strip() for name in raw.split(",") if name.strip()]
    unknown = [name for name in agents if name not in AGENT_BINARIES]
    if unknown:
        raise ValueError(f"--agents に知らない名前がある: {', '.join(unknown)}（使える名前: {', '.join(AGENT_BINARIES)}）")
    return agents


def detect_agents(is_installed) -> list[str]:
    return [agent for agent, binary in AGENT_BINARIES.items() if is_installed(binary)]


def unsupported(agent: str, scope: str) -> Step:
    return Step(agent, UNSUPPORTED, reason=f"{agent} は {scope} スコープに対応していない")


def npx_skills_targets(agents: list[str]) -> list[str]:
    targets = []
    if SHARED_SKILLS_DIR_READERS & set(agents):
        targets.append(SHARED_SKILLS_DIR_TARGET)
    if "claude" in agents:
        targets.append(CLAUDE_SKILLS_TARGET)
    return targets


def plan_skill(spec: dict, scope: str, agents: list[str]) -> list[Step]:
    targets = npx_skills_targets(agents)
    if not targets:
        return []
    if scope not in SKILL_SCOPES:
        return [unsupported(SHARED_SKILLS_AGENT, scope)]
    global_flag = ["-g"] if scope == "user" else []
    # npx は skills パッケージが手元に無いとインストールの確認で止まるため --yes を付ける
    command = ["npx", "--yes", "skills", "add", spec["source"], "--skill", *spec["skills"],
               *global_flag, "-a", *targets, "-y"]
    return [Step(SHARED_SKILLS_AGENT, RUN, [command])]


def stdio_server(spec: dict) -> list[str]:
    return ["--", spec["command"], *spec.get("args", [])]


def env_flags(spec: dict, flag: str) -> list[str]:
    return [part for key, value in spec.get("env", {}).items() for part in (flag, f"{key}={value}")]


def claude_mcp(spec: dict, scope: str) -> list[list[str]]:
    base = ["claude", "mcp", "add", "-s", scope]
    if "url" in spec:
        return [[*base, "--transport", "http", spec["name"], spec["url"]]]
    # -e は値を複数取るため、サーバー名より後ろに置かないとサーバー名を値として取り込む
    return [[*base, spec["name"], *env_flags(spec, "-e"), *stdio_server(spec)]]


def codex_mcp(spec: dict, scope: str) -> list[list[str]]:
    base = ["codex", "mcp", "add"]
    if "url" in spec:
        return [[*base, spec["name"], "--url", spec["url"]]]
    return [[*base, *env_flags(spec, "--env"), spec["name"], *stdio_server(spec)]]


def antigravity_mcp(spec: dict, scope: str) -> list[list[str]]:
    base = ["agy", "mcp", "add"]
    if "url" in spec:
        return [[*base, spec["name"], spec["url"]]]
    # agy はサーバー名より後ろのフラグを受け付けない
    return [[*base, *env_flags(spec, "-e"), spec["name"], *stdio_server(spec)]]


def muse_mcp(spec: dict, scope: str) -> list[list[str]]:
    base = ["muse", "mcp", "add", spec["name"]]
    if "url" in spec:
        return [[*base, "--url", spec["url"], f"--{scope}"]]
    return [[*base, *env_flags(spec, "-e"), f"--{scope}", *stdio_server(spec)]]


def grok_mcp(spec: dict, scope: str) -> list[list[str]]:
    base = ["grok", "mcp", "add", "-s", scope]
    if "url" in spec:
        return [[*base, "-t", "http", spec["name"], spec["url"]]]
    return [[*base, *env_flags(spec, "-e"), spec["name"], *stdio_server(spec)]]


MCP_COMMANDS = {
    "claude": claude_mcp,
    "codex": codex_mcp,
    "antigravity": antigravity_mcp,
    "muse": muse_mcp,
    "grok": grok_mcp,
}


def plugin_id(spec: dict) -> str:
    return f"{spec['plugin']}@{spec['marketplace']}"


def claude_plugin(spec: dict, scope: str) -> list[list[str]]:
    return [
        ["claude", "plugin", "marketplace", "add", "--scope", scope, spec["source"]],
        ["claude", "plugin", "install", "-s", scope, plugin_id(spec)],
    ]


def codex_plugin(spec: dict, scope: str) -> list[list[str]]:
    return [
        ["codex", "plugin", "marketplace", "add", spec["source"]],
        ["codex", "plugin", "add", plugin_id(spec)],
    ]


def antigravity_plugin(spec: dict, scope: str) -> list[list[str]]:
    # agy はマーケットプレイスを介さず、プラグインのディレクトリを直接取り込む
    return [["agy", "plugin", "install", spec.get("antigravity_source", spec["source"])]]


def muse_plugin(spec: dict, scope: str) -> list[list[str]]:
    return [
        ["muse", "plugins", "marketplace", "add", spec["marketplace"], spec["source"]],
        ["muse", "plugins", "install", plugin_id(spec)],
    ]


def grok_plugin(spec: dict, scope: str) -> list[list[str]]:
    return [["grok", "plugin", "install", spec["source"], "--trust"]]


PLUGIN_COMMANDS = {
    "claude": claude_plugin,
    "codex": codex_plugin,
    "antigravity": antigravity_plugin,
    "muse": muse_plugin,
    "grok": grok_plugin,
}
PER_AGENT_TABLES = {
    "mcp": (MCP_SCOPES, MCP_COMMANDS),
    "plugin": (PLUGIN_SCOPES, PLUGIN_COMMANDS),
}


def parse_muse_marketplaces(listing: str) -> set[str]:
    return {marketplace["name"] for marketplace in json.loads(listing)["marketplaces"]}


def muse_plugin_commands(spec: dict, scope: str, muse_marketplaces: Set[str]) -> list[list[str]]:
    commands = muse_plugin(spec, scope)
    # Muse は登録済みのマーケットプレイスを追加し直すと失敗するため、追加を省く
    return commands[1:] if spec["marketplace"] in muse_marketplaces else commands


def plan_per_agent(spec: dict, scope: str, agents: list[str], muse_marketplaces: Set[str]) -> list[Step]:
    scopes, commands = PER_AGENT_TABLES[spec["kind"]]
    steps = []
    for agent in agents:
        if scope not in scopes[agent]:
            steps.append(unsupported(agent, scope))
        elif agent == "grok" and "claude" in agents:
            steps.append(Step(agent, SKIP, reason=GROK_READS_CLAUDE_REASON))
        elif spec["kind"] == "mcp" and agent == "muse" and scope == "project" and "claude" in agents:
            steps.append(Step(agent, SKIP, reason=SHARED_MCP_JSON_REASON))
        elif spec["kind"] == "plugin" and agent == "grok":
            steps.append(Step(agent, MANUAL, commands[agent](spec, scope), GROK_TRUST_REASON))
        elif spec["kind"] == "mcp" and agent == "codex" and "url" in spec:
            steps.append(Step(agent, MANUAL, commands[agent](spec, scope), CODEX_OAUTH_REASON))
        elif spec["kind"] == "plugin" and agent == "muse":
            steps.append(Step(agent, RUN, muse_plugin_commands(spec, scope, muse_marketplaces)))
        else:
            steps.append(Step(agent, RUN, commands[agent](spec, scope)))
    return steps


def validate_spec(spec: dict, scope: str) -> None:
    kind = spec.get("kind")
    if kind not in REQUIRED_FIELDS:
        raise ValueError(f"kind は {', '.join(REQUIRED_FIELDS)} のいずれか: {kind!r}")
    if scope not in SCOPES:
        raise ValueError(f"scope は {', '.join(SCOPES)} のいずれか: {scope!r}")
    missing = [name for name in REQUIRED_FIELDS[kind] if not spec.get(name)]
    if missing:
        raise ValueError(f"{kind} に必要な項目が無い: {', '.join(missing)}")
    for name in ("skills", "args"):
        if name in spec and not is_string_list(spec[name]):
            raise ValueError(f"{name} は文字列の配列にする: {spec[name]!r}")
    if "env" in spec and not is_string_dict(spec["env"]):
        raise ValueError(f"env は値が文字列の object にする: {spec['env']!r}")
    if kind == "mcp" and ("command" in spec) == ("url" in spec):
        raise ValueError("mcp は command（stdio）と url（http）のどちらか一方だけを指定する")
    if kind == "mcp" and "url" in spec and ("args" in spec or "env" in spec):
        raise ValueError("url（http）の mcp には args と env を指定できない")


def is_string_list(value) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def is_string_dict(value) -> bool:
    return isinstance(value, dict) and all(isinstance(item, str) for item in value.values())


def build_plan(spec: dict, scope: str, agents: list[str], muse_marketplaces: Set[str] = frozenset()) -> list[Step]:
    validate_spec(spec, scope)
    if spec["kind"] == "skill":
        return plan_skill(spec, scope, agents)
    return plan_per_agent(spec, scope, agents, muse_marketplaces)


def format_plan(steps: list[Step]) -> str:
    lines = []
    for step in steps:
        header = f"[{step.status}] {step.agent}"
        lines.append(f"{header}: {step.reason}" if step.reason else header)
        lines.extend(f"  $ {shlex.join(command)}" for command in step.commands)
    return "\n".join(lines)


def apply_plan(steps: list[Step], runner) -> int:
    for step in steps:
        if step.status != RUN:
            continue
        for command in step.commands:
            returncode = runner(command)
            if returncode != 0:
                return returncode
    return 0


def run_command(command: list[str]) -> int:
    print(f"$ {shlex.join(command)}", flush=True)
    return subprocess.run(command, check=False).returncode


def registered_muse_marketplaces() -> set[str]:
    listing = subprocess.run(["muse", "plugins", "marketplace", "list", "--json"],
                             check=True, capture_output=True, text=True).stdout
    return parse_muse_marketplaces(listing)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--spec", required=True, help="インストール対象の JSON ファイル。- なら標準入力")
    parser.add_argument("--scope", required=True, choices=SCOPES)
    parser.add_argument("--agents", help="対象エージェントをカンマ区切りで指定。省略時は PATH から検出")
    parser.add_argument("--apply", action="store_true", help="計画を表示したあと run の手順を実行する")
    args = parser.parse_args()

    spec_text = sys.stdin.read() if args.spec == "-" else Path(args.spec).read_text(encoding="utf-8")
    spec = json.loads(spec_text)
    try:
        agents = parse_agents(args.agents) if args.agents else detect_agents(shutil.which)
        muse_marketplaces = registered_muse_marketplaces() if spec.get("kind") == "plugin" and "muse" in agents else set()
        steps = build_plan(spec, args.scope, agents, muse_marketplaces)
    except ValueError as error:
        print(f"error: {error}", file=sys.stderr)
        return INVALID_INPUT_EXIT_CODE
    print(format_plan(steps))
    if not args.apply:
        return 0
    return apply_plan(steps, run_command)


if __name__ == "__main__":
    raise SystemExit(main())
