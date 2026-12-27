import {
  CameraPreset,
  CanonicalQualityTier,
  LightingMood,
  LightingSettings,
  MaterialSpec,
  RenderJobRecord,
  RenderOutputPurpose,
} from '../types/architecture.ts';
import {
  createRevisionedScenePayload,
  RevisionedScenePayload,
} from '../utils/sceneRevision.ts';
import { Project } from '../types/architecture.ts';

export interface BlenderMaterialMapping {
  materialId: string;
  name: string;
  category: MaterialSpec['category'];
  baseColorRgba: [number, number, number, number];
  roughness: number;
  metallic: number;
  coatWeight: number;
  coatRoughness: number;
  transmissionWeight: number;
  ior: number;
  bumpStrength: number;
  noiseScale: number;
}

export interface BlenderCameraSpec {
  id: string;
  name: string;
  purpose: RenderOutputPurpose;
  location: [number, number, number]; // Blender Z-up: (x, -z, y)
  target: [number, number, number];   // Blender Z-up: (x, -z, y)
  lensMm: number;
  sensorWidthMm: number;
  fStop: number;
}

export interface BlenderCyclesLightingConfig {
  mood: LightingMood;
  skyType: 'NISHITA';
  sunElevationDeg: number;
  sunRotationDeg: number;
  sunEnergy: number;
  sunColorRgb: [number, number, number];
  worldStrength: number;
  interiorPointEnergyWatts: number;
  colorManagementView: 'AgX';
  exposureOffset: number;
}

export interface BlenderWorkerStatus {
  enabled: boolean;
  status: 'connected' | 'not_configured' | 'offline';
  workerUrlConfigured: boolean;
  blenderDetected: boolean;
  endpointContract: string;
  note: string;
}

export interface BlenderWorkerJobRequest {
  jobId: string;
  projectId: string;
  projectName: string;
  revision: number;
  revisionId: string;
  checksum: string;
  engine: 'CYCLES';
  device: 'GPU' | 'CPU_FALLBACK';
  purpose: RenderOutputPurpose;
  qualityTier: CanonicalQualityTier;
  samples: number;
  denoising: boolean;
  resolutionX: number;
  resolutionY: number;
  outputFormat: 'PNG' | 'JPEG';
  useGlbInput: boolean;
  glbInputUrl?: string;
  activeCameraId: string;
  cameras: BlenderCameraSpec[];
  lighting: BlenderCyclesLightingConfig;
  materialMap: BlenderMaterialMapping[];
  scriptFilename: string;
  outputFilename: string;
}

export interface BlenderAdapterInterface {
  getWorkerStatus(): BlenderWorkerStatus;
  buildJobRequest(
    project: Project,
    options: {
      jobId?: string;
      purpose: RenderOutputPurpose;
      qualityTier: CanonicalQualityTier;
      camera?: CameraPreset;
      outputFormat?: 'png' | 'jpeg';
      glbInputUrl?: string;
    },
  ): BlenderWorkerJobRequest;
  generatePythonScript(
    scene: RevisionedScenePayload,
    job: BlenderWorkerJobRequest,
  ): string;
}

/**
 * Converts a Three.js Y-up coordinate `(x, y, z)` to Blender Z-up `(x, -z, y)`.
 */
export function threeToBlenderCoords(p: { x: number; y: number; z: number }): [number, number, number] {
  return [
    Number(p.x.toFixed(3)),
    Number((-p.z).toFixed(3)),
    Number(p.y.toFixed(3)),
  ];
}

function hexToRgba(hex: string): [number, number, number, number] {
  const clean = hex.replace('#', '');
  const r = Number((parseInt(clean.slice(0, 2) || 'cc', 16) / 255).toFixed(4));
  const g = Number((parseInt(clean.slice(2, 4) || 'cc', 16) / 255).toFixed(4));
  const b = Number((parseInt(clean.slice(4, 6) || 'cc', 16) / 255).toFixed(4));
  return [r, g, b, 1.0];
}

export function mapCanonicalMaterialToBlender(spec: MaterialSpec): BlenderMaterialMapping {
  const isGlass = spec.category === 'glass';
  const isPolishedStone = spec.category === 'marble' || spec.category === 'granite';
  return {
    materialId: spec.id,
    name: spec.name,
    category: spec.category,
    baseColorRgba: hexToRgba(spec.baseColor),
    roughness: Number(spec.roughness.toFixed(3)),
    metallic: Number(spec.metalness.toFixed(3)),
    coatWeight: isPolishedStone ? 0.35 : isGlass ? 0.9 : 0.0,
    coatRoughness: isGlass ? 0.04 : 0.16,
    transmissionWeight: isGlass ? Math.max(0.5, 1.0 - (spec.opacity ?? 0.3)) : 0.0,
    ior: isGlass ? 1.52 : 1.45,
    bumpStrength: isGlass ? 0.0 : Number(Math.min(0.35, (spec.bumpScale || 0.015) * 8.0).toFixed(3)),
    noiseScale: spec.category === 'stone' || spec.category === 'concrete' ? 18.0 : 28.0,
  };
}

export function mapCameraToBlender(cam: CameraPreset): BlenderCameraSpec {
  return {
    id: cam.id,
    name: cam.name,
    purpose: cam.purpose,
    location: threeToBlenderCoords(cam.position),
    target: threeToBlenderCoords(cam.target),
    lensMm: cam.focalLengthMm,
    sensorWidthMm: 36,
    fStop: cam.purpose === 'interior_luxury' || cam.purpose === 'room_specific' ? 5.6 : 8.0,
  };
}

export function mapLightingToCycles(lighting: LightingSettings): BlenderCyclesLightingConfig {
  const moodPresets: Record<
    LightingMood,
    { sunColor: [number, number, number]; worldStrength: number; sunMult: number; intWatts: number }
  > = {
    daylight: { sunColor: [1.0, 0.96, 0.9], worldStrength: 0.75, sunMult: 1.15, intWatts: 120 },
    golden_hour: { sunColor: [1.0, 0.82, 0.58], worldStrength: 0.55, sunMult: 1.05, intWatts: 280 },
    twilight: { sunColor: [0.88, 0.62, 0.44], worldStrength: 0.25, sunMult: 0.45, intWatts: 520 },
    night: { sunColor: [0.46, 0.58, 0.78], worldStrength: 0.08, sunMult: 0.2, intWatts: 680 },
    studio: { sunColor: [1.0, 1.0, 1.0], worldStrength: 0.6, sunMult: 0.9, intWatts: 200 },
  };
  const cfg = moodPresets[lighting.mood] ?? moodPresets.daylight;
  return {
    mood: lighting.mood,
    skyType: 'NISHITA',
    sunElevationDeg: lighting.sunElevation,
    sunRotationDeg: lighting.sunAzimuth,
    sunEnergy: Number((lighting.sunIntensity * cfg.sunMult).toFixed(2)),
    sunColorRgb: cfg.sunColor,
    worldStrength: cfg.worldStrength,
    interiorPointEnergyWatts: Math.round(cfg.intWatts * lighting.interiorWarmth),
    colorManagementView: 'AgX',
    exposureOffset: Number(((lighting.exposure - 1.0) * 0.8).toFixed(2)),
  };
}

export function getCyclesPresetParams(tier: CanonicalQualityTier): {
  samples: number;
  resolutionX: number;
  resolutionY: number;
} {
  if (tier === 'draft') {
    return { samples: 64, resolutionX: 1280, resolutionY: 720 };
  }
  if (tier === 'preview') {
    return { samples: 512, resolutionX: 3840, resolutionY: 2160 };
  }
  return { samples: 256, resolutionX: 1920, resolutionY: 1080 };
}

/**
 * Generates an updated Blender 4.x Python automation script that supports both:
 *   1. Direct GLB import (`--glb ./scene.glb`) preserving exported Three.js hierarchy
 *   2. Native bmesh reconstruction from the shared canonical revision payload
 *
 * Always locks the output to the exact same `revisionId` and checksum.
 */
export function generateBlenderAdapterScript(
  scene: RevisionedScenePayload,
  job: BlenderWorkerJobRequest,
): string {
  const toPy = (val: unknown) =>
    JSON.stringify(val, null, 2)
      .replace(/\btrue\b/g, 'True')
      .replace(/\bfalse\b/g, 'False')
      .replace(/\bnull\b/g, 'None');

  return `"""
ALTERIA 2.0 — Blender 4.x Cycles External Worker Script
Project:  ${scene.projectName}
Revision: #${job.revision} (${job.revisionId} · checksum ${job.checksum})
Purpose:  ${job.purpose}
Engine:   CYCLES (${job.resolutionX}x${job.resolutionY} @ ${job.samples} samples, AgX)

Usage:
  blender --background --python ${job.scriptFilename} -- --output ./renders/
  blender --background --python ${job.scriptFilename} -- --glb ./scene.glb --output ./renders/
"""

import bpy
import bmesh
import math
import os
import sys
from mathutils import Vector, Matrix

JOB_SPEC = ${toPy(job)}
CANONICAL_BUILDING = ${toPy(scene.building)}


def parse_args():
    argv = sys.argv
    if "--" not in argv:
        return {"glb": None, "output": os.path.abspath("./renders")}
    extra = argv[argv.index("--") + 1:]
    out = {"glb": None, "output": os.path.abspath("./renders")}
    for i, token in enumerate(extra):
        if token == "--glb" and i + 1 < len(extra):
            out["glb"] = os.path.abspath(extra[i + 1])
        elif token == "--output" and i + 1 < len(extra):
            out["output"] = os.path.abspath(extra[i + 1])
    return out


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def get_or_create_collection(name, parent=None):
    if name in bpy.data.collections:
        return bpy.data.collections[name]
    col = bpy.data.collections.new(name)
    (bpy.context.scene.collection if parent is None else parent).children.link(col)
    return col


def build_materials():
    created = {}
    for spec in JOB_SPEC["materialMap"]:
        mat = bpy.data.materials.new(name=spec["name"])
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes.get("Principled BSDF")
        bsdf.inputs["Base Color"].default_value = tuple(spec["baseColorRgba"])
        bsdf.inputs["Roughness"].default_value = float(spec["roughness"])
        bsdf.inputs["Metallic"].default_value = float(spec["metallic"])
        if "Coat Weight" in bsdf.inputs and spec["coatWeight"] > 0:
            bsdf.inputs["Coat Weight"].default_value = float(spec["coatWeight"])
            bsdf.inputs["Coat Roughness"].default_value = float(spec["coatRoughness"])
        if spec["transmissionWeight"] > 0 and "Transmission Weight" in bsdf.inputs:
            bsdf.inputs["Transmission Weight"].default_value = float(spec["transmissionWeight"])
            bsdf.inputs["IOR"].default_value = float(spec["ior"])
        if spec["bumpStrength"] > 0:
            nt = mat.node_tree
            tc = nt.nodes.new("ShaderNodeTexCoord")
            noise = nt.nodes.new("ShaderNodeTexNoise")
            noise.inputs["Scale"].default_value = float(spec["noiseScale"])
            noise.inputs["Detail"].default_value = 5.0
            bump = nt.nodes.new("ShaderNodeBump")
            bump.inputs["Strength"].default_value = float(spec["bumpStrength"])
            nt.links.new(tc.outputs["Object"], noise.inputs["Vector"])
            nt.links.new(noise.outputs["Fac"], bump.inputs["Height"])
            nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
        created[spec["materialId"]] = mat
    return created


def add_box(name, center, size, rot_z, col, mat=None):
    mesh = bpy.data.meshes.new(name)
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0, matrix=Matrix.Diagonal((size[0], size[1], size[2], 1.0)))
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    obj.location = Vector(center)
    obj.rotation_euler = (0.0, 0.0, rot_z)
    col.objects.link(obj)
    if mat:
        obj.data.materials.append(mat)
    return obj


def build_from_canonical(mats):
    root = get_or_create_collection(f"{JOB_SPEC['projectName']}_{JOB_SPEC['revisionId']}")
    default_mat = next(iter(mats.values()), None)
    for floor in CANONICAL_BUILDING["floors"]:
        col = get_or_create_collection(floor["name"], root)
        elev = float(floor["elevation"])
        slab_t = float(floor["slabThickness"])
        for room in floor["rooms"]:
            pts = room["boundary"]
            if len(pts) < 3:
                continue
            mesh = bpy.data.meshes.new(f"RoomSlab_{room['id']}")
            bm = bmesh.new()
            verts = [bm.verts.new((p["x"], -p["z"], elev)) for p in pts]
            face = bm.faces.new(verts)
            ext = bmesh.ops.extrude_face_region(bm, geom=[face])
            ext_v = [e for e in ext["geom"] if isinstance(e, bmesh.types.BMVert)]
            bmesh.ops.translate(bm, vec=(0, 0, -slab_t), verts=ext_v)
            bm.to_mesh(mesh)
            bm.free()
            obj = bpy.data.objects.new(f"RoomSlab_{room['id']}", mesh)
            col.objects.link(obj)
            obj.data.materials.append(mats.get(room["floorMaterialId"], default_mat))
        for wall in floor["walls"]:
            sx, sz = wall["start"]["x"], wall["start"]["z"]
            ex, ez = wall["end"]["x"], wall["end"]["z"]
            dx, dy = ex - sx, (-ez) - (-sz)
            length = math.hypot(dx, dy)
            if length < 0.05:
                continue
            ang = math.atan2(dy, dx)
            cx, cy = (sx + ex) * 0.5, (-sz - ez) * 0.5
            wh, wt = float(wall["height"]), float(wall["thickness"])
            add_box(f"Wall_{wall['id']}", (cx, cy, elev + wh * 0.5), (length, wt, wh), ang, col, mats.get(wall["materialId"], default_mat))
        for c in floor["columns"]:
            ch = float(c["height"])
            add_box(f"Column_{c['id']}", (c["position"]["x"], -c["position"]["z"], elev + ch * 0.5), (c["width"], c["depth"], ch), 0.0, col, mats.get(c["materialId"], default_mat))


def setup_cycles_lighting_and_cameras():
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.samples = int(JOB_SPEC["samples"])
    scene.cycles.use_denoising = bool(JOB_SPEC["denoising"])
    scene.render.resolution_x = int(JOB_SPEC["resolutionX"])
    scene.render.resolution_y = int(JOB_SPEC["resolutionY"])
    scene.render.image_settings.file_format = JOB_SPEC["outputFormat"]
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.exposure = float(JOB_SPEC["lighting"]["exposureOffset"])

    # Nishita sky shader matching canonical sun elevation/azimuth
    lcfg = JOB_SPEC["lighting"]
    world = bpy.data.worlds.new("ALTERIA_World")
    scene.world = world
    world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputWorld")
    bg = nt.nodes.new("ShaderNodeBackground")
    bg.inputs["Strength"].default_value = float(lcfg["worldStrength"])
    sky = nt.nodes.new("ShaderNodeTexSky")
    sky.sky_type = "NISHITA"
    sky.sun_elevation = math.radians(float(lcfg["sunElevationDeg"]))
    sky.sun_rotation = math.radians(float(lcfg["sunRotationDeg"]))
    nt.links.new(sky.outputs["Color"], bg.inputs["Color"])
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])

    # Key Sun Light
    sun_d = bpy.data.lights.new("ALTERIA_Key_Sun", type="SUN")
    sun_d.energy = float(lcfg["sunEnergy"])
    sun_d.color = tuple(lcfg["sunColorRgb"])
    sun_o = bpy.data.objects.new("ALTERIA_Key_Sun", sun_d)
    sun_o.rotation_euler = (math.radians(90 - lcfg["sunElevationDeg"]), 0.0, math.radians(-lcfg["sunRotationDeg"]))
    scene.collection.objects.link(sun_o)

    # Synchronized Camera Rig from canonical CameraPreset list
    for cam in JOB_SPEC["cameras"]:
        cd = bpy.data.cameras.new(cam["name"])
        cd.lens = float(cam["lensMm"])
        cd.sensor_width = float(cam["sensorWidthMm"])
        co = bpy.data.objects.new(cam["name"], cd)
        co.location = Vector(cam["location"])
        direction = Vector(cam["target"]) - co.location
        co.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        scene.collection.objects.link(co)
        if cam["id"] == JOB_SPEC["activeCameraId"]:
            scene.camera = co


def main():
    args = parse_args()
    os.makedirs(args["output"], exist_ok=True)
    clear_scene()
    if args["glb"] and os.path.exists(args["glb"]):
        bpy.ops.import_scene.gltf(filepath=args["glb"])
        print("Imported GLB scene:", args["glb"])
    else:
        mats = build_materials()
        build_from_canonical(mats)
    setup_cycles_lighting_and_cameras()

    blend_out = os.path.join(args["output"], f"{JOB_SPEC['projectId']}_{JOB_SPEC['revisionId']}.blend")
    bpy.ops.wm.save_as_mainfile(filepath=blend_out)
    scene_out = os.path.join(args["output"], JOB_SPEC["outputFilename"])
    bpy.context.scene.render.filepath = scene_out
    if os.environ.get("ALTERIA_AUTO_RENDER") == "1":
        bpy.ops.render.render(write_still=True)
        print("Completed Cycles render:", scene_out)
    else:
        print("Saved Cycles scene ready for render:", blend_out)


if __name__ == "__main__":
    main()
`;
}

export function createBlenderAdapter(workerUrl?: string): BlenderAdapterInterface {
  const configured = Boolean(workerUrl && workerUrl.trim().length > 0);
  return {
    getWorkerStatus(): BlenderWorkerStatus {
      return {
        enabled: configured,
        status: configured ? 'connected' : 'not_configured',
        workerUrlConfigured: configured,
        blenderDetected: false,
        endpointContract: 'POST {BLENDER_WORKER_URL}/v1/jobs · GET {BLENDER_WORKER_URL}/v1/jobs/:id',
        note: configured
          ? 'External Blender Cycles worker URL is configured. Jobs dispatch against the canonical revisioned scene.'
          : 'Blender worker is not configured on this server. Offline final Cycles rendering is disabled; scene bundle export (.py / .glb / .json) and Three.js real-time rendering remain active.',
      };
    },

    buildJobRequest(project, options): BlenderWorkerJobRequest {
      const scene = createRevisionedScenePayload(project);
      const activeCam = options.camera ?? scene.cameras[0];
      const preset = getCyclesPresetParams(options.qualityTier);
      const fmt = (options.outputFormat ?? 'png').toUpperCase() as 'PNG' | 'JPEG';
      const slug = project.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
      const jobId = options.jobId ?? `cy-${Date.now().toString(36)}`;
      return {
        jobId,
        projectId: project.id,
        projectName: project.name,
        revision: scene.revision,
        revisionId: scene.revisionId,
        checksum: scene.checksum,
        engine: 'CYCLES',
        device: 'GPU',
        purpose: options.purpose,
        qualityTier: options.qualityTier,
        samples: preset.samples,
        denoising: true,
        resolutionX: preset.resolutionX,
        resolutionY: preset.resolutionY,
        outputFormat: fmt,
        useGlbInput: Boolean(options.glbInputUrl),
        glbInputUrl: options.glbInputUrl,
        activeCameraId: activeCam.id,
        cameras: scene.cameras.map(mapCameraToBlender),
        lighting: mapLightingToCycles(scene.building.lighting),
        materialMap: scene.materials.map(mapCanonicalMaterialToBlender),
        scriptFilename: `${slug}_${scene.revisionId}_cycles.py`,
        outputFilename: `${slug}_${scene.revisionId}_${options.purpose}.${fmt.toLowerCase()}`,
      };
    },

    generatePythonScript(scene, job) {
      return generateBlenderAdapterScript(scene, job);
    },
  };
}

export function createUnavailableBlenderJobRecord(
  projectId: string,
  revisionId: string,
  revisionNumber: number,
  label: string,
  purpose: RenderOutputPurpose,
  quality: CanonicalQualityTier,
  lightingMood: LightingMood,
  resolution: string,
  samples: number,
  outputFormat: 'png' | 'jpeg',
  cameraId?: string,
  cameraName?: string,
  floorId?: string,
  roomId?: string,
): RenderJobRecord {
  const now = new Date().toISOString();
  return {
    id: `job-${Date.now().toString(36)}`,
    projectId,
    revisionId,
    revisionNumber,
    label,
    engine: 'blender_cycles',
    purpose,
    quality,
    status: 'unavailable',
    floorId,
    roomId,
    cameraId,
    cameraName,
    lightingMood,
    resolution,
    samples,
    outputFormat,
    errorMessage: 'Blender Cycles worker is not configured. No offline render was executed.',
    createdAt: now,
    updatedAt: now,
  };
}
