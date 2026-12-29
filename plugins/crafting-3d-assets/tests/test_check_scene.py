import sys
import unittest
from pathlib import Path

try:
    import bpy
except ImportError:
    bpy = None

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "skills" / "crafting-3d-assets" / "scripts"
sys.path.insert(0, str(SCRIPTS_DIR))

if bpy:
    import check_scene


@unittest.skipUnless(bpy, "bpy is not installed")
class CheckSceneTest(unittest.TestCase):
    def setUp(self):
        bpy.ops.wm.read_factory_settings(use_empty=True)

    def box(self, name, size, center, rotation=(0, 0, 0)):
        bpy.ops.mesh.primitive_cube_add(size=1, location=center, rotation=rotation)
        obj = bpy.context.object
        obj.name = name
        obj.scale = size
        return obj

    def table(self, gap=0.0):
        self.box("top", (1.2, 0.6, 0.05), (0, 0, 0.725 + gap))
        for i, (x, y) in enumerate([(-0.5, -0.2), (0.5, -0.2), (-0.5, 0.2), (0.5, 0.2)]):
            self.box(f"leg{i}", (0.05, 0.05, 0.7), (x, y, 0.35))

    def failures(self, **spec):
        return check_scene.check(spec)["failures"]

    def test_valid_table_passes(self):
        self.table()
        report = check_scene.check({
            "size": [1.2, 0.6, 0.75],
            "parts": {"top": {"size": [1.2, 0.6, 0.05]}},
            "contacts": [["leg0", "top"]],
            "max_triangles": 60,
        })
        self.assertEqual(report["failures"], [])
        self.assertEqual(report["triangles"], 60)

    def test_gap_leaves_the_part_floating(self):
        self.table(gap=0.01)
        failures = self.failures(contacts=[["leg0", "top"]])
        self.assertTrue(any("leg0 / top" in f and "0.01" in f for f in failures), failures)
        self.assertTrue(any("floating" in f and "top" in f for f in failures), failures)

    def test_allow_floating(self):
        self.table(gap=0.01)
        self.assertEqual(self.failures(allow_floating=["top"]), [])

    def test_crossed_beams_touch_without_any_vertex_on_the_other(self):
        self.box("lower", (2, 0.1, 0.1), (0, 0, 0.05))
        self.box("upper", (0.1, 2, 0.1), (0, 0, 0.15))
        self.assertEqual(self.failures(contacts=[["lower", "upper"]]), [])

    def test_crossed_beams_gap_is_measured_between_edges(self):
        self.box("lower", (2, 0.1, 0.1), (0, 0, 0.05), )
        self.box("upper", (0.1, 2, 0.1), (0, 0, 0.17))
        report = check_scene.check({"contacts": [["lower", "upper"]]})
        self.assertAlmostEqual(report["contacts"][0]["gap"], 0.02, places=5)

    def test_wrong_size_and_triangle_budget(self):
        self.table()
        failures = self.failures(size=[1.2, 0.6, 0.9], max_triangles=10)
        self.assertEqual(len(failures), 2, failures)

    def test_modifiers_are_included(self):
        self.box("a", (1, 1, 1), (0, 0, 0.5)).modifiers.new("array", "ARRAY").count = 3
        report = check_scene.check({"size": [3, 1, 1]})
        self.assertEqual(report["failures"], [])
        self.assertEqual(report["triangles"], 36)

    def test_ignored_parts_are_not_measured(self):
        self.table()
        self.box("fog", (50, 50, 10), (0, 0, 0))
        self.assertEqual(self.failures(size=[1.2, 0.6, 0.75], ignore=["fog"]), [])

    def test_unknown_names_and_keys_are_errors(self):
        self.table()
        with self.assertRaisesRegex(ValueError, "nope"):
            check_scene.check({"contacts": [["nope", "top"]]})
        with self.assertRaisesRegex(ValueError, "contact"):
            check_scene.check({"contact": []})

    def test_empty_scene_is_an_error(self):
        with self.assertRaisesRegex(ValueError, "mesh"):
            check_scene.check({})

    def test_reads_glb(self):
        import tempfile
        self.table()
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "table.glb")
            bpy.ops.export_scene.gltf(filepath=path)
            check_scene.load_scene(path)
            self.assertEqual(self.failures(size=[1.2, 0.6, 0.75], contacts=[["leg0", "top"]]), [])


if __name__ == "__main__":
    unittest.main()
