"""Staged Cycles pipeline for Blender. Every effect can be switched on and off.

Import it inside Blender (or over its MCP server), create a QualityPipeline once,
then call set_stage() or set() and render. Checked with Blender 5.3.
"""

from __future__ import annotations

import math
from pathlib import Path

import bpy
from mathutils import Vector

STAGES = (
    ("environment", "materials", "contact"),
    ("fog", "reflections"),
    ("grading", "motion_blur", "bloom", "lens", "grain"),
)
EFFECTS = tuple(name for stage in STAGES for name in stage)
FOG_NAME = "QualityFog"
CLAY_NAME = "QualityClay"

DEFAULTS = {
    "hdri": None,                 # path to an .exr / .hdr; a physical sky is used when omitted
    "hdri_strength": 1.0,
    "hdri_rotation": 0.0,         # degrees around Z; line it up with the key light
    "samples": 128,
    "fog_density": 0.02,
    "fog_anisotropy": 0.3,
    "fog_size": (60.0, 60.0, 12.0),
    "look": "AgX - Medium High Contrast",
    "exposure": 0.0,
    "shutter": 0.5,
    "bloom_strength": 0.15,
    "bloom_threshold": 1.0,
    "lens_distortion": 0.01,
    "lens_dispersion": 0.005,
    "grain": 0.02,
}


def add_wear(material, *, dirt_color=(0.06, 0.045, 0.03), dirt=0.5, scale=3.0, bump=0.2,
             dry_roughness=0.85, wet_roughness=0.05, wetness=0.0, cavity=0.0):
    """Layer dirt, bumps and wet patches on a Principled BSDF material.

    Coordinates are in object space, so `scale` keeps the same meaning on every object.
    `dirt`, `wetness` and `cavity` run from 0 to 1. `cavity` gathers dirt in creases and at contacts.
    """
    tree = material.node_tree
    nodes, link = tree.nodes, tree.links.new
    shader = next(node for node in nodes if node.type == "BSDF_PRINCIPLED")
    coordinates = nodes.new("ShaderNodeTexCoord").outputs["Object"]

    def noise(noise_scale, detail):
        node = nodes.new("ShaderNodeTexNoise")
        node.inputs["Scale"].default_value = noise_scale
        node.inputs["Detail"].default_value = detail
        link(coordinates, node.inputs["Vector"])
        return node.outputs[0]

    def ramp(source, low, high):
        node = nodes.new("ShaderNodeMapRange")
        node.interpolation_type = "SMOOTHSTEP"
        node.inputs["From Min"].default_value = low
        node.inputs["From Max"].default_value = high
        link(source, node.inputs["Value"])
        return node.outputs["Result"]

    def math_node(operation, a, b):
        node = nodes.new("ShaderNodeMath")
        node.operation = operation
        node.use_clamp = True
        for socket, value in zip(node.inputs, (a, b)):
            if isinstance(value, (int, float)):
                socket.default_value = value
            else:
                link(value, socket)
        return node.outputs[0]

    dirt_mask = math_node("MULTIPLY", ramp(noise(scale, 8), 0.45, 0.65), dirt)
    if cavity > 0:
        occlusion = nodes.new("ShaderNodeAmbientOcclusion")
        occlusion.inputs["Distance"].default_value = 0.15
        crease = math_node("MULTIPLY", math_node("SUBTRACT", 1.0, occlusion.outputs["AO"]), cavity)
        dirt_mask = math_node("ADD", dirt_mask, crease)

    base_color = shader.inputs["Base Color"]
    mix = nodes.new("ShaderNodeMix")
    mix.data_type = "RGBA"
    factor = next(s for s in mix.inputs if s.name == "Factor" and s.type == "VALUE")
    first, second = (next(s for s in mix.inputs if s.name == name and s.type == "RGBA") for name in "AB")
    first.default_value = base_color.default_value
    if base_color.is_linked:
        link(base_color.links[0].from_socket, first)
    second.default_value = (*dirt_color, 1)
    link(dirt_mask, factor)
    link(next(s for s in mix.outputs if s.type == "RGBA"), base_color)

    fine = noise(scale * 12, 6)
    dry = math_node("ADD", dry_roughness - 0.15, math_node("MULTIPLY", fine, 0.3))
    height = fine
    if wetness > 0:
        edge = 0.7 - 0.4 * wetness
        wet_mask = ramp(noise(scale * 0.25, 2), edge, edge + 0.04)
        dry_mask = math_node("SUBTRACT", 1.0, wet_mask)
        rough = math_node("ADD", math_node("MULTIPLY", dry, dry_mask), math_node("MULTIPLY", wet_mask, wet_roughness))
        height = math_node("MULTIPLY", fine, dry_mask)  # standing water is flat
    else:
        rough = dry
    link(rough, shader.inputs["Roughness"])

    bump_node = nodes.new("ShaderNodeBump")
    bump_node.inputs["Strength"].default_value = bump
    bump_node.inputs["Distance"].default_value = 0.01
    link(height, bump_node.inputs["Height"])
    if shader.inputs["Normal"].is_linked:
        link(shader.inputs["Normal"].links[0].from_socket, bump_node.inputs["Normal"])
    link(bump_node.outputs["Normal"], shader.inputs["Normal"])


class QualityPipeline:
    def __init__(self, scene=None, **settings):
        unknown = set(settings) - set(DEFAULTS)
        if unknown:
            raise ValueError(f"unknown settings: {sorted(unknown)}")
        self.scene = scene or bpy.context.scene
        self.config = {**DEFAULTS, **settings}
        self.flags = dict.fromkeys(EFFECTS, False)
        self.original_world = self.scene.world
        self.original_view = (self.scene.view_settings.view_transform, self.scene.view_settings.look,
                              self.scene.view_settings.exposure)
        self.world = self._create_world()
        self.clay = bpy.data.materials.new(CLAY_NAME)
        self.fog = self._create_fog()
        self.effects = {
            "bloom": self._create_effect("QualityBloom", self._bloom),
            "lens": self._create_effect("QualityLens", self._lens),
            "grain": self._create_effect("QualityGrain", self._grain),
        }
        self._configure_cycles()
        self._apply()

    def set(self, **changes):
        unknown = set(changes) - set(self.flags)
        if unknown:
            raise ValueError(f"unknown effects: {sorted(unknown)}")
        self.flags.update({name: bool(value) for name, value in changes.items()})
        self._apply()

    def set_stage(self, stage):
        """Enable every effect up to the given stage (0-3) and disable the rest."""
        self.set(**{name: index < stage for index, names in enumerate(STAGES) for name in names})

    def render(self, path, camera=None, percentage=100):
        scene = self.scene
        previous = (scene.camera, scene.render.filepath, scene.render.resolution_percentage)
        if camera is not None:
            scene.camera = camera
        scene.render.filepath = str(Path(path).resolve())
        scene.render.resolution_percentage = percentage
        scene.render.image_settings.file_format = "PNG"
        try:
            bpy.ops.render.render(write_still=True, scene=scene.name)
        finally:
            scene.camera, scene.render.filepath, scene.render.resolution_percentage = previous

    def _apply(self):
        scene, flags, config = self.scene, self.flags, self.config
        scene.world = self.world if flags["environment"] else self.original_world
        for layer in scene.view_layers:
            layer.material_override = None if flags["materials"] else self.clay
        # Cycles shadows come from the geometry itself, so "contact" switches the shadow rays of the lights.
        for obj in scene.objects:
            if obj.type == "LIGHT":
                obj.data.use_shadow = flags["contact"]
        self.fog.hide_render = not flags["fog"]
        scene.cycles.max_bounces = 12 if flags["reflections"] else 4
        scene.cycles.glossy_bounces = 6 if flags["reflections"] else 0
        scene.cycles.transmission_bounces = 12 if flags["reflections"] else 0
        view = scene.view_settings
        transform, look, exposure = (
            ("AgX", config["look"], config["exposure"]) if flags["grading"] else self.original_view)
        view.look = "None"
        view.view_transform = transform
        view.look = look
        view.exposure = exposure
        scene.render.use_motion_blur = flags["motion_blur"]
        scene.render.motion_blur_shutter = config["shutter"]
        scene.render.use_compositing = True
        for name, effect in self.effects.items():
            effect.enable_for_render = effect.enable_for_preview = flags[name]

    def _configure_cycles(self):
        cycles = self.scene.cycles if hasattr(self.scene, "cycles") else None
        if cycles is None:
            raise RuntimeError("enable the Cycles add-on first: addon_utils.enable('cycles')")
        self.scene.render.engine = "CYCLES"
        if bpy.app.background:
            self.scene.render.compositor_device = "CPU"  # headless machines often have no GPU context
        cycles.samples = self.config["samples"]
        cycles.use_denoising = True

    def _create_world(self):
        world = bpy.data.worlds.new("QualityWorld")
        nodes, link = world.node_tree.nodes, world.node_tree.links.new
        background = next(node for node in nodes if node.type == "BACKGROUND")
        background.inputs["Strength"].default_value = self.config["hdri_strength"]
        if self.config["hdri"]:
            source = nodes.new("ShaderNodeTexEnvironment")
            source.image = bpy.data.images.load(str(Path(self.config["hdri"]).resolve()), check_existing=True)
            mapping = nodes.new("ShaderNodeMapping")
            mapping.inputs["Rotation"].default_value[2] = math.radians(self.config["hdri_rotation"])
            link(nodes.new("ShaderNodeTexCoord").outputs["Generated"], mapping.inputs["Vector"])
            link(mapping.outputs["Vector"], source.inputs["Vector"])
        else:
            source = nodes.new("ShaderNodeTexSky")
        link(source.outputs[0], background.inputs["Color"])
        return world

    def _create_fog(self):
        size = Vector(self.config["fog_size"])
        x, y, z = size / 2
        corners = [(sx * x, sy * y, sz * z + z - 0.01) for sx in (-1, 1) for sy in (-1, 1) for sz in (-1, 1)]
        faces = [(0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)]
        mesh = bpy.data.meshes.new(FOG_NAME)
        mesh.from_pydata(corners, [], faces)
        material = bpy.data.materials.new(FOG_NAME)
        nodes, link = material.node_tree.nodes, material.node_tree.links.new
        nodes.clear()
        volume = nodes.new("ShaderNodeVolumePrincipled")
        volume.inputs["Density"].default_value = self.config["fog_density"]
        volume.inputs["Anisotropy"].default_value = self.config["fog_anisotropy"]
        link(volume.outputs["Volume"], nodes.new("ShaderNodeOutputMaterial").inputs["Volume"])
        mesh.materials.append(material)
        fog = bpy.data.objects.new(FOG_NAME, mesh)
        fog.display_type = "WIRE"
        self.scene.collection.objects.link(fog)
        return fog

    def _create_effect(self, name, build):
        group = bpy.data.node_groups.new(name, "CompositorNodeTree")
        group.interface.new_socket("Image", in_out="INPUT", socket_type="NodeSocketColor")
        group.interface.new_socket("Image", in_out="OUTPUT", socket_type="NodeSocketColor")
        source = group.nodes.new("NodeGroupInput").outputs["Image"]
        result = build(group, source)
        group.links.new(result, group.nodes.new("NodeGroupOutput").inputs["Image"])
        effect = self.scene.compositor_effects.new(name)
        effect.node_group = group
        return effect

    def _bloom(self, group, source):
        glare = group.nodes.new("CompositorNodeGlare")
        glare.inputs["Type"].default_value = "Bloom"
        glare.inputs["Threshold"].default_value = self.config["bloom_threshold"]
        glare.inputs["Strength"].default_value = self.config["bloom_strength"]
        group.links.new(source, glare.inputs["Image"])
        return glare.outputs["Image"]

    def _lens(self, group, source):
        lens = group.nodes.new("CompositorNodeLensdist")
        lens.inputs["Distortion"].default_value = self.config["lens_distortion"]
        lens.inputs["Dispersion"].default_value = self.config["lens_dispersion"]
        lens.inputs["Fit"].default_value = True
        group.links.new(source, lens.inputs["Image"])
        return lens.outputs["Image"]

    def _grain(self, group, source):
        nodes, link = group.nodes, group.links.new
        noise = nodes.new("ShaderNodeTexWhiteNoise")
        noise.noise_dimensions = "4D"
        link(nodes.new("CompositorNodeImageCoordinates").outputs["Pixel"], noise.inputs["Vector"])
        link(nodes.new("CompositorNodeSceneTime").outputs["Frame"], noise.inputs["W"])
        gain = nodes.new("ShaderNodeMapRange")
        gain.inputs["To Min"].default_value = 1 - self.config["grain"]
        gain.inputs["To Max"].default_value = 1 + self.config["grain"]
        link(noise.outputs["Value"], gain.inputs["Value"])
        scale = nodes.new("ShaderNodeVectorMath")
        scale.operation = "SCALE"
        link(source, scale.inputs[0])
        link(gain.outputs["Result"], scale.inputs["Scale"])
        return scale.outputs["Vector"]
