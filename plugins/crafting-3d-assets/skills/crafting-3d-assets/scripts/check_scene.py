#!/usr/bin/env python3
# /// script
# requires-python = "==3.13.*"
# dependencies = ["bpy", "numpy"]
# ///
"""Check the size, triangle count and part gaps of a 3D scene.

Inside Blender (or over its MCP server), import this module and call check(spec).
From a shell:
  blender -b scene.blend --python-exit-code 2 -P check_scene.py -- --spec spec.json
  uv run check_scene.py --scene model.glb --spec spec.json

Lengths are in scene units, Z is up. Exit codes: 0 = passed, 1 = failed, 2 = invalid input.
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass
from pathlib import Path

import bpy
import numpy as np
from mathutils.bvhtree import BVHTree

SPEC_KEYS = {
    "size", "size_tolerance", "parts", "max_triangles",
    "contacts", "gap_tolerance", "allow_floating", "ground_z", "ignore",
}
AXES = "xyz"
EDGE_CHUNK = 256


@dataclass
class Part:
    name: str
    vertices: np.ndarray
    triangles: np.ndarray
    tree: BVHTree

    @property
    def low(self) -> np.ndarray:
        return self.vertices.min(axis=0)

    @property
    def high(self) -> np.ndarray:
        return self.vertices.max(axis=0)

    @property
    def size(self) -> np.ndarray:
        return self.high - self.low

    def edges(self) -> np.ndarray:
        pairs = np.sort(self.triangles[:, [[0, 1], [1, 2], [2, 0]]].reshape(-1, 2), axis=1)
        return self.vertices[np.unique(pairs, axis=0)]


def load_scene(path: str) -> None:
    suffix = Path(path).suffix.lower()
    if not Path(path).is_file():
        raise ValueError(f"scene not found: {path}")
    if suffix == ".blend":
        bpy.ops.wm.open_mainfile(filepath=path)
    elif suffix in (".glb", ".gltf"):
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=path)
    else:
        raise ValueError(f"unsupported scene format: {suffix}")


def collect_parts() -> dict[str, Part]:
    """Read every renderable mesh in world space, with modifiers and instances applied."""
    bpy.context.view_layer.update()
    parts: dict[str, Part] = {}
    for instance in bpy.context.evaluated_depsgraph_get().object_instances:
        obj = instance.object
        if obj.type not in {"MESH", "CURVE", "SURFACE", "FONT", "META"} or obj.original.hide_render:
            continue
        mesh = obj.to_mesh()
        if mesh is None:
            continue
        mesh.calc_loop_triangles()
        count = len(mesh.loop_triangles)
        if count:
            vertices = np.empty(len(mesh.vertices) * 3, dtype=np.float32)
            mesh.vertices.foreach_get("co", vertices)
            triangles = np.empty(count * 3, dtype=np.int32)
            mesh.loop_triangles.foreach_get("vertices", triangles)
            matrix = np.array(instance.matrix_world)
            world = vertices.reshape(-1, 3) @ matrix[:3, :3].T + matrix[:3, 3]
            triangles = triangles.reshape(-1, 3)
            name = obj.name
            suffix = 1
            while name in parts:
                name = f"{obj.name}#{suffix}"
                suffix += 1
            parts[name] = Part(name, world, triangles, BVHTree.FromPolygons(world.tolist(), triangles.tolist()))
        obj.to_mesh_clear()
    return parts


def box_distance(low_a, high_a, low_b, high_b) -> np.ndarray:
    return np.linalg.norm(np.maximum(0, np.maximum(low_a - high_b, low_b - high_a)), axis=-1)


def segment_distance(a: np.ndarray, b: np.ndarray) -> float:
    """Minimum distance between two sets of segments, shaped (n, 2, 3) and (m, 2, 3)."""
    p, q = a[:, None, 0], b[None, :, 0]
    u, v, w = (a[:, 1] - a[:, 0])[:, None], (b[:, 1] - b[:, 0])[None], p - q
    uu, vv, uv = (u * u).sum(-1), (v * v).sum(-1), (u * v).sum(-1)
    uw, vw = (u * w).sum(-1), (v * w).sum(-1)
    determinant = uu * vv - uv * uv
    crossing = determinant > 1e-12 * uu * vv
    s = np.where(crossing, (uv * vw - vv * uw) / np.where(crossing, determinant, 1), 0).clip(0, 1)
    t = ((uv * s + vw) / np.maximum(vv, 1e-30)).clip(0, 1)
    s = ((uv * t - uw) / np.maximum(uu, 1e-30)).clip(0, 1)
    return float(np.linalg.norm(w + s[..., None] * u - t[..., None] * v, axis=-1).min())


def surface_gap(a: Part, b: Part) -> float:
    """Distance between two surfaces; 0 when they intersect."""
    if a.tree.overlap(b.tree):
        return 0.0
    best = min(
        min(target.tree.find_nearest(vertex)[3] for vertex in source.vertices.tolist())
        for source, target in ((a, b), (b, a)))
    edges_a, edges_b = (
        edges[box_distance(edges.min(axis=1), edges.max(axis=1), other.low, other.high) <= best]
        for edges, other in ((a.edges(), b), (b.edges(), a)))
    for start in range(0, len(edges_a), EDGE_CHUNK):
        chunk = edges_a[start:start + EDGE_CHUNK]
        near = edges_b[box_distance(
            edges_b.min(axis=1), edges_b.max(axis=1), chunk.min(axis=(0, 1)), chunk.max(axis=(0, 1))) <= best]
        for near_start in range(0, len(near), EDGE_CHUNK):
            best = min(best, segment_distance(chunk, near[near_start:near_start + EDGE_CHUNK]))
    return best


def find_floating(parts: dict[str, Part], ground_z: float, tolerance: float) -> list[str]:
    """Return the parts with no chain of contacts down to the ground."""
    supported = [part for part in parts.values() if part.low[2] <= ground_z + tolerance]
    remaining = {name: part for name, part in parts.items() if part.low[2] > ground_z + tolerance}
    while supported:
        support = supported.pop()
        for name, part in list(remaining.items()):
            if box_distance(support.low, support.high, part.low, part.high) > tolerance:
                continue
            if surface_gap(support, part) <= tolerance:
                supported.append(remaining.pop(name))
    return sorted(remaining)


def size_failures(label: str, actual: np.ndarray, expected: list[float], tolerance: float) -> list[str]:
    if len(expected) != 3 or min(expected) <= 0:
        raise ValueError(f"{label}: size must be three positive numbers")
    return [
        f"{label}: {axis} = {value:.5g}, expected {target:.5g} ({value / target - 1:+.1%})"
        for axis, value, target in zip(AXES, actual, expected)
        if abs(value / target - 1) > tolerance
    ]


def check(spec: dict) -> dict:
    unknown_keys = set(spec) - SPEC_KEYS
    if unknown_keys:
        raise ValueError(f"unknown spec keys: {sorted(unknown_keys)}")
    parts = collect_parts()
    if not parts:
        raise ValueError("the scene has no renderable mesh")
    part_specs = spec.get("parts", {})
    contacts = spec.get("contacts", [])
    allow_floating = spec.get("allow_floating", [])
    ignored = spec.get("ignore", [])
    named = {*part_specs, *allow_floating, *ignored, *(name for pair in contacts for name in pair)}
    if named - set(parts):
        raise ValueError(f"unknown parts: {sorted(named - set(parts))}; the scene has {sorted(parts)}")

    parts = {name: part for name, part in parts.items() if name not in ignored}
    if not parts:
        raise ValueError("every part is ignored")

    size_tolerance = spec.get("size_tolerance", 0.02)
    gap_tolerance = spec.get("gap_tolerance", 0.0005)
    failures: list[str] = []

    low = np.min([part.low for part in parts.values()], axis=0)
    high = np.max([part.high for part in parts.values()], axis=0)
    if "size" in spec:
        failures += size_failures("scene", high - low, spec["size"], size_tolerance)
    for name, part_spec in part_specs.items():
        failures += size_failures(name, parts[name].size, part_spec["size"], size_tolerance)

    triangles = sum(len(part.triangles) for part in parts.values())
    if triangles > spec.get("max_triangles", triangles):
        failures.append(f"triangles: {triangles} > {spec['max_triangles']}")

    contact_report = []
    for first, second in contacts:
        gap = surface_gap(parts[first], parts[second])
        contact_report.append({"parts": [first, second], "gap": round(gap, 6)})
        if gap > gap_tolerance:
            failures.append(f"{first} / {second}: gap {gap:.5g} > {gap_tolerance}")

    floating = [name for name in find_floating(parts, spec.get("ground_z", 0.0), gap_tolerance)
                if name not in allow_floating]
    failures += [f"{name}: floating, no contact with the ground or a supported part" for name in floating]

    return {
        "passed": not failures,
        "failures": failures,
        "size": [round(float(v), 5) for v in high - low],
        "bounds": [[round(float(v), 5) for v in corner] for corner in (low, high)],
        "triangles": triangles,
        "contacts": contact_report,
        "parts": {
            name: {
                "size": [round(float(v), 5) for v in part.size],
                "min_z": round(float(part.low[2]), 5),
                "triangles": len(part.triangles),
            }
            for name, part in parts.items()
        },
    }


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--scene", help=".blend, .glb or .gltf; omit to check the scene already open in Blender")
    parser.add_argument("--spec", type=Path, help="JSON file with the expected values")
    args = parser.parse_args(argv)
    try:
        spec = json.loads(args.spec.read_text(encoding="utf-8")) if args.spec else {}
        if args.scene:
            load_scene(args.scene)
        report = check(spec)
    except (OSError, RuntimeError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(report, indent=2, ensure_ascii=False))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    arguments = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
    sys.exit(main(arguments))
