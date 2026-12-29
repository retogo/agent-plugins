import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "skills" / "crafting-3d-assets" / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

import image_metrics  # noqa: E402


def solid(value, size=(20, 10)):
    width, height = size
    return np.full((height, width, 3), value, dtype=np.uint8)


class ImageMetricsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def save(self, name, array):
        path = self.dir / name
        Image.fromarray(array).save(path)
        return str(path)

    def run_cli(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = image_metrics.main([str(a) for a in args])
        return code, json.loads(out.getvalue()) if out.getvalue() else err.getvalue()


class StatsTest(ImageMetricsTest):
    def test_counts_crushed_and_blown_out_pixels(self):
        pixels = solid(128)
        pixels[:, :5] = 0
        pixels[:, 5:7] = 255
        code, report = self.run_cli("stats", self.save("a.png", pixels))
        self.assertEqual(code, 0)
        image = report["images"][0]
        self.assertAlmostEqual(image["dark_ratio"], 0.25)
        self.assertAlmostEqual(image["blown_ratio"], 0.10)

    def test_saturated_color_is_not_blown_out(self):
        _, report = self.run_cli("stats", self.save("a.png", solid((255, 40, 0))))
        self.assertEqual(report["images"][0]["blown_ratio"], 0)

    def test_transparent_pixels_are_ignored(self):
        pixels = np.zeros((10, 20, 4), dtype=np.uint8)
        pixels[:, :10] = (128, 128, 128, 255)
        _, report = self.run_cli("stats", self.save("a.png", pixels))
        self.assertEqual(report["images"][0]["dark_ratio"], 0)

    def test_region_limits_the_measurement(self):
        pixels = solid((200, 100, 50))
        pixels[:, 10:] = (50, 100, 200)
        path = self.save("a.png", pixels)
        _, warm = self.run_cli("stats", path, "--region", "0,0,0.5,1")
        _, cool = self.run_cli("stats", path, "--region", "0.5,0,0.5,1")
        self.assertAlmostEqual(warm["images"][0]["red_blue_ratio"], 4.0)
        self.assertAlmostEqual(cool["images"][0]["red_blue_ratio"], 0.25)

    def test_exceeding_a_limit_fails(self):
        path = self.save("a.png", solid(0))
        code, report = self.run_cli("stats", path, "--max-dark", "0.3")
        self.assertEqual(code, 1)
        self.assertFalse(report["passed"])
        self.assertIn("dark_ratio", report["failures"][0])

    def test_invalid_input_is_reported_separately_from_failure(self):
        code, _ = self.run_cli("stats", self.dir / "missing.png")
        self.assertEqual(code, 2)
        path = self.save("a.png", solid(0))
        self.assertEqual(self.run_cli("stats", path, "--region", "0,0,2,1")[0], 2)


class CompareTest(ImageMetricsTest):
    def test_reports_change_and_writes_side_by_side(self):
        after = solid(100)
        after[:, :5] = 200
        out = self.dir / "side.png"
        code, report = self.run_cli(
            "compare", self.save("a.png", solid(100)), self.save("b.png", after), "--out", out)
        self.assertEqual(code, 0)
        self.assertAlmostEqual(report["changed_ratio"], 0.25)
        with Image.open(out) as image:
            self.assertGreaterEqual(image.width, 40)

    def test_different_sizes_are_rejected(self):
        code, message = self.run_cli(
            "compare", self.save("a.png", solid(1)), self.save("b.png", solid(1, (30, 10))))
        self.assertEqual(code, 2)
        self.assertIn("size", message)


class FlickerTest(ImageMetricsTest):
    def test_oscillating_pixels_are_flicker(self):
        frames = []
        for i in range(4):
            pixels = solid(100)
            pixels[:, :10] = 100 if i % 2 else 160
            frames.append(self.save(f"{i}.png", pixels))
        code, report = self.run_cli("flicker", *frames, "--max-flicker", "0.01")
        self.assertEqual(code, 1)
        self.assertAlmostEqual(report["flicker_ratio"], 0.5)

    def test_steady_brightening_is_not_flicker(self):
        frames = [self.save(f"{i}.png", solid(50 + 30 * i)) for i in range(4)]
        code, report = self.run_cli("flicker", *frames, "--max-flicker", "0.01")
        self.assertEqual(code, 0)
        self.assertEqual(report["flicker_ratio"], 0)

    def test_needs_three_frames(self):
        path = self.save("a.png", solid(1))
        self.assertEqual(self.run_cli("flicker", path, path)[0], 2)


class SilhouetteTest(ImageMetricsTest):
    def shape(self, name, width, height, scale=1, offset=5):
        pixels = np.full((200, 200, 3), 240, dtype=np.uint8)
        pixels[offset:offset + height * scale, offset:offset + width * scale] = 30
        return self.save(name, pixels)

    def test_same_proportions_match_at_any_scale_and_position(self):
        code, report = self.run_cli(
            "silhouette", self.shape("a.png", 40, 20), self.shape("b.png", 40, 20, 3, 30),
            "--max-aspect-error", "0.02", "--min-iou", "0.95")
        self.assertEqual(code, 0)
        self.assertAlmostEqual(report["aspect_error"], 0)
        self.assertGreater(report["iou"], 0.99)

    def test_wrong_proportions_fail(self):
        code, report = self.run_cli(
            "silhouette", self.shape("a.png", 40, 20), self.shape("b.png", 50, 20),
            "--max-aspect-error", "0.02")
        self.assertEqual(code, 1)
        self.assertAlmostEqual(report["aspect_error"], 0.25)

    def test_transparent_background_is_used_as_the_mask(self):
        pixels = np.zeros((100, 100, 4), dtype=np.uint8)
        pixels[10:30, 10:50] = (0, 0, 0, 255)
        _, report = self.run_cli(
            "silhouette", self.shape("a.png", 40, 20), self.save("b.png", pixels))
        self.assertAlmostEqual(report["aspect_error"], 0)

    def test_blank_image_is_rejected(self):
        self.assertEqual(
            self.run_cli("silhouette", self.shape("a.png", 40, 20), self.save("b.png", solid(9)))[0], 2)


if __name__ == "__main__":
    unittest.main()
