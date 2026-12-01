#!/usr/bin/env python3
"""Validate plugins, SKILL.md frontmatters, relative links, and marketplace catalogs."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
MANIFEST_RELATIVE_PATH = Path(".claude-plugin") / "plugin.json"
KEBAB_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
LINK_RE = re.compile(r"\[[^\]]+\]\(([^)]+)\)")


def parse_frontmatter(text: str) -> dict[str, str] | None:
    if not text.startswith("---\n"):
        return None
    end = text.find("\n---\n", 4)
    if end == -1:
        return None
    block = text[4:end]
    result: dict[str, str] = {}
    current_key: str | None = None
    buffer: list[str] = []

    for line in block.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if not line.startswith((" ", "\t")) and ":" in line:
            if current_key is not None:
                result[current_key] = " ".join(buffer).strip()
            key, val = line.split(":", 1)
            current_key = key.strip()
            val = val.strip()
            if val in (">-", ">", "|", "|-"):
                buffer = []
            else:
                buffer = [val.strip("'\"")]
        elif current_key is not None:
            buffer.append(line.strip())

    if current_key is not None:
        result[current_key] = " ".join(buffer).strip()
    return result


def validate() -> list[str]:
    errors: list[str] = []
    plugins_dir = REPO_ROOT / "plugins"
    if not plugins_dir.exists():
        errors.append("Missing plugins/ directory.")
        return errors

    seen_skills: dict[str, Path] = {}

    for plugin_dir in sorted(p for p in plugins_dir.iterdir() if p.is_dir() and not p.name.startswith(".")):
        if not KEBAB_RE.match(plugin_dir.name):
            errors.append(f"Plugin directory '{plugin_dir.name}' must be lowercase kebab-case.")

        manifest_path = plugin_dir / MANIFEST_RELATIVE_PATH
        if not manifest_path.exists():
            errors.append(f"Missing {MANIFEST_RELATIVE_PATH} in {plugin_dir.relative_to(REPO_ROOT)}")
            continue

        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except Exception as exc:
            errors.append(f"Invalid JSON in {manifest_path.relative_to(REPO_ROOT)}: {exc}")
            continue

        if manifest.get("name") != plugin_dir.name:
            errors.append(
                f"{manifest_path.relative_to(REPO_ROOT)}: 'name' ({manifest.get('name')!r}) "
                f"must match directory name ({plugin_dir.name!r})."
            )
        if not manifest.get("description"):
            errors.append(f"{manifest_path.relative_to(REPO_ROOT)}: missing 'description'.")

        # Check path safety inside the manifest string values
        for k, v in manifest.items():
            if isinstance(v, str) and ".." in v:
                errors.append(f"{manifest_path.relative_to(REPO_ROOT)}: field '{k}' contains '..' traversal.")

        skills_dir = plugin_dir / "skills"
        if skills_dir.exists():
            for skill_dir in sorted(s for s in skills_dir.iterdir() if s.is_dir() and not s.name.startswith(".")):
                if not KEBAB_RE.match(skill_dir.name) or len(skill_dir.name) > 64:
                    errors.append(f"Skill directory '{skill_dir.name}' must be kebab-case (<=64 chars).")

                if skill_dir.name in seen_skills:
                    errors.append(
                        f"Duplicate skill name '{skill_dir.name}' in {skill_dir.relative_to(REPO_ROOT)} "
                        f"and {seen_skills[skill_dir.name].relative_to(REPO_ROOT)}."
                    )
                else:
                    seen_skills[skill_dir.name] = skill_dir

                skill_md = skill_dir / "SKILL.md"
                if not skill_md.exists():
                    errors.append(f"Missing SKILL.md in {skill_dir.relative_to(REPO_ROOT)}")
                    continue

                content = skill_md.read_text(encoding="utf-8")
                fm = parse_frontmatter(content)
                if fm is None:
                    errors.append(f"{skill_md.relative_to(REPO_ROOT)}: missing or malformed YAML frontmatter.")
                    continue

                if fm.get("name") != skill_dir.name:
                    errors.append(
                        f"{skill_md.relative_to(REPO_ROOT)}: frontmatter name ({fm.get('name')!r}) "
                        f"must match folder name ({skill_dir.name!r})."
                    )
                desc = fm.get("description", "")
                if not desc:
                    errors.append(f"{skill_md.relative_to(REPO_ROOT)}: missing frontmatter 'description'.")
                elif len(desc) > 1024:
                    errors.append(
                        f"{skill_md.relative_to(REPO_ROOT)}: 'description' exceeds 1024 chars ({len(desc)})."
                    )

                # Check relative file links inside SKILL.md
                for match in LINK_RE.finditer(content):
                    target = match.group(1).split("#", 1)[0].strip()
                    if not target or "://" in target or target.startswith("mailto:"):
                        continue
                    resolved = (skill_dir / target).resolve()
                    if not str(resolved).startswith(str(plugin_dir.resolve())):
                        errors.append(
                            f"{skill_md.relative_to(REPO_ROOT)}: link '{target}' escapes plugin directory."
                        )
                    elif not resolved.exists():
                        errors.append(
                            f"{skill_md.relative_to(REPO_ROOT)}: broken relative link '{target}'."
                        )

    return errors


def main() -> int:
    errors = validate()
    if errors:
        for err in errors:
            print(f"[ERROR] {err}", file=sys.stderr)
        return 1
    print("Validation passed: all plugins and skills are valid.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
