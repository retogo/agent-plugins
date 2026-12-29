// Staged render pipeline for Three.js. Every effect can be switched on and off at runtime.
// Requires WebGPURenderer (it falls back to WebGL 2 by itself). Checked with three r188.
import * as THREE from 'three/webgpu';
import {
  builtinAOContext, builtinIndirectSpecularContext, convertToTexture, densityFogFactor, exponentialHeightFogFactor,
  float, fog, luminance, metalness, mix, mrt, normalView, pass, renderOutput, roughness, saturation, screenUV,
  uniform, vec2, vec3, vec4, velocity, velocityViewZ,
} from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { denoise } from 'three/addons/tsl/display/DenoiseNode.js';
import { film } from 'three/addons/tsl/display/FilmNode.js';
import { motionBlur } from 'three/addons/tsl/display/MotionBlur.js';
import { reprojectedBeauty } from 'three/addons/tsl/display/ReprojectedBeautyNode.js';
import { ssr } from 'three/addons/tsl/display/SSRNode.js';
import { traa } from 'three/addons/tsl/display/TRAANode.js';

export const STAGES = [
  ['environment', 'materials', 'contact'],
  ['fog', 'reflections'],
  ['grading', 'taa', 'motionBlur', 'bloom'],
];

const DEFAULTS = {
  environmentIntensity: 1,
  aoRadius: 0.5,
  resolutionScale: 1, // of ambient occlusion and reflections
  fogColor: 0x8899aa,
  fogDensity: 0.02,
  fogHeight: 0, // world height below which ground fog gathers; 0 keeps distance fog only
  reflectionDistance: 8,
  toneMapping: THREE.AgXToneMapping,
  exposure: 1,
  saturation: 1.05,
  shadowTint: [0.97, 1.0, 1.05],
  highlightTint: [1.04, 1.0, 0.96],
  grain: 0,
  motionBlurAmount: 0.5,
  bloomStrength: 0.15,
  bloomRadius: 0.4,
  bloomThreshold: 1,
};

/**
 * @param {object} context
 * @param {THREE.WebGPURenderer} context.renderer - Already initialized with `await renderer.init()`.
 * @param {THREE.Scene} context.scene
 * @param {THREE.Camera} context.camera
 * @param {THREE.Texture} [context.environment] - Equirectangular HDRI.
 * @param {object} [context.settings] - Overrides of DEFAULTS.
 *
 * Meshes with `userData.pbrMaterial` switch between it and their original material.
 * Lights with `userData.contactShadow = true` cast shadows only while `contact` is on.
 * Objects added later are picked up by the next call to set(), setStage() or configure().
 */
export function createQualityPipeline({ renderer, scene, camera, environment = null, settings = {} }) {
  const config = { ...DEFAULTS, ...settings };
  const flags = Object.fromEntries(STAGES.flat().map((name) => [name, false]));
  const original = {
    environment: scene.environment,
    environmentIntensity: scene.environmentIntensity,
    fogNode: scene.fogNode,
    toneMapping: renderer.toneMapping,
    exposure: renderer.toneMappingExposure,
  };
  const pipeline = new THREE.RenderPipeline(renderer);
  pipeline.outputColorTransform = false;
  let disposables = [];
  let dirty = true;

  const track = (node) => {
    disposables.push(node);
    return node;
  };

  function applySceneState() {
    scene.environment = flags.environment ? environment : original.environment;
    scene.environmentIntensity = flags.environment ? config.environmentIntensity : original.environmentIntensity;
    scene.fogNode = flags.fog ? createFog() : original.fogNode;
    renderer.toneMappingExposure = flags.grading ? config.exposure : original.exposure;
    if (flags.contact) renderer.shadowMap.enabled = true;
    scene.traverse((object) => {
      if (object.isMesh && object.userData.pbrMaterial) {
        object.userData.baseMaterial ??= object.material;
        object.material = flags.materials ? object.userData.pbrMaterial : object.userData.baseMaterial;
      }
      if (object.isLight && object.userData.contactShadow) object.castShadow = flags.contact;
    });
  }

  function createFog() {
    const distance = densityFogFactor(float(config.fogDensity));
    const factor = config.fogHeight > 0
      ? distance.max(exponentialHeightFogFactor(float(config.fogDensity), float(config.fogHeight)))
      : distance;
    return fog(new THREE.Color(config.fogColor), factor);
  }

  function buildGraph() {
    disposables.forEach((node) => node.dispose());
    disposables = [];

    const needsPrePass = flags.contact || flags.reflections || flags.taa || flags.motionBlur;
    const needsVelocity = flags.reflections || flags.taa || flags.motionBlur;
    // TAA replaces MSAA; the two cannot share a pass.
    const beautyPass = track(pass(scene, camera, flags.taa ? { samples: 0 } : {}));
    let prePass, depth, normal, motion;

    if (needsPrePass) {
      prePass = track(pass(scene, camera, { samples: 0 }));
      const targets = { output: normalView };
      if (needsVelocity) targets.velocity = vec3(velocity, velocityViewZ);
      if (flags.reflections) targets.surface = vec2(metalness, roughness);
      prePass.setMRT(mrt(targets));
      depth = prePass.getTextureNode('depth');
      normal = prePass.getTextureNode('output');
      if (needsVelocity) motion = prePass.getTextureNode('velocity');
    }

    let context = null;
    if (flags.contact) {
      const occlusion = track(ao(depth, normal, camera));
      occlusion.radius.value = config.aoRadius;
      occlusion.resolutionScale = config.resolutionScale;
      occlusion.useTemporalFiltering = flags.taa;
      // TAA averages the noise over time; without it a spatial filter has to remove the noise.
      const filtered = flags.taa
        ? occlusion.getTextureNode()
        : track(denoise(occlusion.getTextureNode(), { depth, normal, camera })).getTextureNode();
      context = builtinAOContext(filtered.sample(screenUV).r, context);
    }
    if (flags.reflections) {
      const surface = prePass.getTextureNode('surface');
      const reflection = track(ssr(reprojectedBeauty(beautyPass, prePass), depth, normal, {
        metalnessNode: surface.r,
        roughnessNode: surface.g,
        reflectNonMetals: true, // water and glass are dielectrics
        camera,
      }));
      reflection.maxDistance.value = config.reflectionDistance;
      reflection.resolutionScale = config.resolutionScale;
      context = builtinIndirectSpecularContext(reflection.getTextureNode().sample(screenUV), context);
    }
    if (context) beautyPass.contextNode = context;

    let color = beautyPass.getTextureNode('output');
    if (flags.taa) color = track(traa(color, depth, motion, camera));
    if (flags.motionBlur) {
      color = motionBlur(track(convertToTexture(color)), motion.xy.mul(config.motionBlurAmount));
    }
    if (flags.bloom) {
      const glow = track(bloom(color, config.bloomStrength, config.bloomRadius, config.bloomThreshold));
      color = color.add(glow);
    }
    color = renderOutput(color, flags.grading ? config.toneMapping : original.toneMapping, renderer.outputColorSpace);
    if (flags.grading) color = grade(color);

    pipeline.outputNode = color;
    pipeline.needsUpdate = true;
  }

  function grade(color) {
    const level = luminance(color.rgb).smoothstep(0, 1);
    const tint = mix(uniform(new THREE.Vector3(...config.shadowTint)), uniform(new THREE.Vector3(...config.highlightTint)), level);
    const graded = vec4(saturation(color.rgb.mul(tint), float(config.saturation)), color.a);
    return config.grain > 0 ? film(graded, float(config.grain)) : graded;
  }

  function set(changes) {
    for (const [name, enabled] of Object.entries(changes)) {
      if (!(name in flags)) throw new Error(`Unknown effect: ${name}`);
      flags[name] = Boolean(enabled);
    }
    dirty = true;
  }

  return {
    flags,
    set,
    /** Enable every effect up to the given stage (0-3) and disable the rest. */
    setStage(stage) {
      set(Object.fromEntries(STAGES.flatMap((names, index) => names.map((name) => [name, index < stage]))));
    },
    configure(changes) {
      Object.assign(config, changes);
      dirty = true;
    },
    render() {
      if (dirty) {
        applySceneState();
        buildGraph();
        dirty = false;
      }
      pipeline.render();
    },
  };
}
