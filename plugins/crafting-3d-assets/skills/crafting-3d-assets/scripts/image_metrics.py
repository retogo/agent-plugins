#!/usr/bin/env python3
# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "pillow"]
# ///
"""Measure rendered images so that quality checks rest on numbers.

Exit codes: 0 = passed, 1 = a limit was exceeded, 2 = invalid input.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image

LUMA_WEIGHTS = np.array([0.2126, 0.7152, 0.0722])
SIDE_BY_SIDE_GAP = 8
SILHOUETTE_HEIGHT = 512


def load_rgba(path: str) -> np.ndarray:
    with Image.open(path) as image:
        return np.asarray(image.convert("RGBA"))


def load_same_size(paths: list[str]) -> list[np.ndarray]:
    images = [load_rgba(path) for path in paths]
    if len({image.shape for image in images}) > 1:
        raise ValueError("images must have the same size; render them with the same camera and resolution")
    return images


def luma(rgba: np.ndarray) -> np.ndarray:
    return rgba[..., :3] @ LUMA_WEIGHTS


def parse_region(text: str) -> tuple[float, float, float, float]:
    try:
        x, y, width, height = (float(v) for v in text.split(","))
    except ValueError:
        raise argparse.ArgumentTypeError("expected x,y,width,height") from None
    if min(x, y) < 0 or min(width, height) <= 0 or x + width > 1 or y + height > 1:
        raise argparse.ArgumentTypeError("region must stay within 0-1")
    return x, y, width, height


def crop_region(rgba: np.ndarray, region: tuple[float, float, float, float] | None) -> np.ndarray:
    if region is None:
        return rgba
    rows, cols = rgba.shape[:2]
    x, y, width, height = region
    cropped = rgba[round(y * rows):round((y + height) * rows), round(x * cols):round((x + width) * cols)]
    if cropped.size == 0:
        raise ValueError("region is smaller than one pixel")
    return cropped


def image_stats(rgba: np.ndarray, dark_level: float, blown_level: float) -> dict:
    pixels = rgba[rgba[..., 3] >= 128]
    if len(pixels) == 0:
        raise ValueError("image has no opaque pixels")
    values = luma(pixels)
    red, green, blue = pixels[:, :3].mean(axis=0)
    p5, p50, p95 = np.percentile(values, [5, 50, 95])
    return {
        "mean_luma": round(float(values.mean()), 2),
        "luma_p5": round(float(p5), 2),
        "luma_p50": round(float(p50), 2),
        "luma_p95": round(float(p95), 2),
        "dark_ratio": round(float((values <= dark_level).mean()), 5),
        "blown_ratio": round(float((pixels[:, :3].min(axis=1) >= blown_level).mean()), 5),
        "mean_rgb": [round(float(v), 1) for v in (red, green, blue)],
        "red_blue_ratio": round(float(red / max(blue, 1e-6)), 3),
    }


def check_max(failures: list[str], label: str, value: float, limit: float | None) -> None:
    if limit is not None and value > limit:
        failures.append(f"{label} {value} > {limit}")


def check_min(failures: list[str], label: str, value: float, limit: float | None) -> None:
    if limit is not None and value < limit:
        failures.append(f"{label} {value} < {limit}")


def run_stats(args: argparse.Namespace, failures: list[str]) -> dict:
    images = []
    for path in args.images:
        stats = image_stats(crop_region(load_rgba(path), args.region), args.dark_level, args.blown_level)
        images.append({"path": path, **stats})
        check_max(failures, f"{path}: dark_ratio", stats["dark_ratio"], args.max_dark)
        check_max(failures, f"{path}: blown_ratio", stats["blown_ratio"], args.max_blown)
    return {"images": images}


def run_compare(args: argparse.Namespace, failures: list[str]) -> dict:
    before, after = load_same_size([args.before, args.after])
    difference = np.abs(before[..., :3].astype(int) - after[..., :3].astype(int)).max(axis=-1)
    before_stats = image_stats(before, args.dark_level, args.blown_level)
    after_stats = image_stats(after, args.dark_level, args.blown_level)
    if args.out:
        rows, cols = before.shape[:2]
        canvas = Image.new("RGBA", (cols * 2 + SIDE_BY_SIDE_GAP, rows), "white")
        canvas.paste(Image.fromarray(before), (0, 0))
        canvas.paste(Image.fromarray(after), (cols + SIDE_BY_SIDE_GAP, 0))
        canvas.save(args.out)
    return {
        "changed_ratio": round(float((difference > args.threshold).mean()), 5),
        "mean_difference": round(float(difference.mean()), 3),
        "before": before_stats,
        "after": after_stats,
    }


def run_flicker(args: argparse.Namespace, failures: list[str]) -> dict:
    if len(args.frames) < 3:
        raise ValueError("flicker needs at least 3 consecutive frames")
    frames = np.stack([luma(image) for image in load_same_size(args.frames)])
    steps = np.diff(frames, axis=0)
    reversed_direction = (steps[:-1] * steps[1:] < 0) & (
        np.minimum(np.abs(steps[:-1]), np.abs(steps[1:])) > args.threshold)
    per_frame = reversed_direction.mean(axis=(1, 2))
    ratio = round(float(per_frame.max()), 5)
    check_max(failures, "flicker_ratio", ratio, args.max_flicker)
    return {"flicker_ratio": ratio, "worst_frame": args.frames[int(per_frame.argmax()) + 1]}


def silhouette_mask(rgba: np.ndarray, path: str, threshold: float) -> np.ndarray:
    """Return the subject cropped to its bounding box, using alpha or the corner color as background."""
    if (rgba[..., 3] < 128).any():
        mask = rgba[..., 3] >= 128
    else:
        corners = rgba[[0, 0, -1, -1], [0, -1, 0, -1], :3]
        background = np.median(corners, axis=0)
        mask = np.abs(rgba[..., :3] - background).max(axis=-1) > threshold
    if not mask.any():
        raise ValueError(f"{path}: no subject found against the background")
    rows, cols = np.where(mask.any(axis=1))[0], np.where(mask.any(axis=0))[0]
    return mask[rows[0]:rows[-1] + 1, cols[0]:cols[-1] + 1]


def normalized(mask: np.ndarray) -> np.ndarray:
    width = max(1, round(mask.shape[1] / mask.shape[0] * SILHOUETTE_HEIGHT))
    return np.asarray(Image.fromarray(mask).resize((width, SILHOUETTE_HEIGHT), Image.Resampling.NEAREST))


def centered(mask: np.ndarray, width: int) -> np.ndarray:
    left = (width - mask.shape[1]) // 2
    return np.pad(mask, ((0, 0), (left, width - mask.shape[1] - left)))


def run_silhouette(args: argparse.Namespace, failures: list[str]) -> dict:
    reference, render = (
        silhouette_mask(load_rgba(path), path, args.threshold) for path in (args.reference, args.render))
    reference_aspect = reference.shape[1] / reference.shape[0]
    render_aspect = render.shape[1] / render.shape[0]
    aspect_error = round(abs(render_aspect / reference_aspect - 1), 5)

    reference, render = normalized(reference), normalized(render)
    width = max(reference.shape[1], render.shape[1])
    reference, render = centered(reference, width), centered(render, width)
    iou = round(float((reference & render).sum() / (reference | render).sum()), 5)

    if args.out:
        overlay = np.full((*reference.shape, 3), 255, dtype=np.uint8)
        overlay[reference & render] = (160, 160, 160)
        overlay[reference & ~render] = (220, 40, 40)
        overlay[render & ~reference] = (40, 90, 220)
        Image.fromarray(overlay).save(args.out)
    check_max(failures, "aspect_error", aspect_error, args.max_aspect_error)
    check_min(failures, "iou", iou, args.min_iou)
    return {
        "reference_aspect": round(reference_aspect, 4),
        "render_aspect": round(render_aspect, 4),
        "aspect_error": aspect_error,
        "iou": iou,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)

    levels = argparse.ArgumentParser(add_help=False)
    levels.add_argument("--dark-level", type=float, default=13, help="luma (0-255) at or below this is dark")
    levels.add_argument("--blown-level", type=float, default=250, help="all channels at or above this are blown out")

    stats = commands.add_parser("stats", parents=[levels], help="brightness, clipping and color balance")
    stats.add_argument("images", nargs="+")
    stats.add_argument("--region", type=parse_region, help="x,y,width,height as 0-1 fractions")
    stats.add_argument("--max-dark", type=float)
    stats.add_argument("--max-blown", type=float)
    stats.set_defaults(run=run_stats)

    compare = commands.add_parser("compare", parents=[levels], help="before / after of one stage")
    compare.add_argument("before")
    compare.add_argument("after")
    compare.add_argument("--threshold", type=float, default=4, help="channel difference that counts as changed")
    compare.add_argument("--out", type=Path, help="write a side-by-side image (left = before)")
    compare.set_defaults(run=run_compare)

    flicker = commands.add_parser("flicker", help="pixels that oscillate over consecutive frames")
    flicker.add_argument("frames", nargs="+")
    flicker.add_argument("--threshold", type=float, default=8, help="luma step that counts as a jump")
    flicker.add_argument("--max-flicker", type=float)
    flicker.set_defaults(run=run_flicker)

    silhouette = commands.add_parser("silhouette", help="proportions against an orthographic reference")
    silhouette.add_argument("reference")
    silhouette.add_argument("render")
    silhouette.add_argument("--threshold", type=float, default=24, help="difference from the background color")
    silhouette.add_argument("--max-aspect-error", type=float)
    silhouette.add_argument("--min-iou", type=float)
    silhouette.add_argument("--out", type=Path, help="write an overlay (red = missing, blue = extra)")
    silhouette.set_defaults(run=run_silhouette)
    return parser


def main(argv: list[str] | None = None) -> int:
    try:
        args = build_parser().parse_args(argv)
    except SystemExit as exc:
        return int(exc.code or 0)
    failures: list[str] = []
    try:
        report = args.run(args, failures)
    except (OSError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    print(json.dumps({"passed": not failures, "failures": failures, **report}, indent=2, ensure_ascii=False))
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
