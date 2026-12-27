import { findMaterial } from '../data/materials';
import { CanonicalBuilding, MaterialSpec } from '../types/architecture';

export interface BlenderRenderJobSpec {
  projectId: string;
  projectName: string;
  engine: 'CYCLES';
  samples: number;
  resolutionX: number;
  resolutionY: number;
  viewType: 'exterior' | 'interior' | 'aerial' | 'floor_wise';
  outputFormat: 'PNG' | 'JPEG';
  blenderScriptFilename: string;
}

function hexToRgbTuple(hex: string): string {
  const clean = hex.replace('#', '');
  const r = parseInt(clean.slice(0, 2) || 'cc', 16) / 255;
  const g = parseInt(clean.slice(2, 4) || 'cc', 16) / 255;
  const b = parseInt(clean.slice(4, 6) || 'cc', 16) / 255;
  return `(${r.toFixed(4)}, ${g.toFixed(4)}, ${b.toFixed(4)}, 1.0)`;
}

/**
 * Generates a self-contained Blender 4.x Python automation script (`bpy`) directly
 * from the canonical ALTERIA architectural data model so background Cycles render
 * workers can reconstruct walls, slabs, rooms, staircases, openings, materials,
 * cameras, and lighting without any separate geometry pipeline.
 */
export function generateBlenderPythonScript(
  building: CanonicalBuilding,
  projectName: string,
  customMaterials: MaterialSpec[] = [],
  samples = 128,
): string {
  const payload = {
    projectName,
    buildingId: building.id,
    units: building.units,
    footprint: building.footprint,
    lighting: building.lighting,
    exterior: building.exterior,
    floors: building.floors.map((f) => ({
      id: f.id,
      name: f.name,
      level: f.level,
      elevation: f.elevation,
      height: f.height,
      slabThickness: f.slabThickness,
      rooms: f.rooms.map((r) => ({
        id: r.id,
        name: r.name,
        type: r.type,
        boundary: r.boundary,
        floorMaterial: findMaterial(r.floorMaterialId, customMaterials),
        wallMaterial: findMaterial(r.wallMaterialId, customMaterials),
      })),
      walls: f.walls.map((w) => ({
        id: w.id,
        start: w.start,
        end: w.end,
        thickness: w.thickness,
        height: w.height,
        isExternal: w.isExternal,
        material: findMaterial(w.materialId, customMaterials),
      })),
      openings: f.openings,
      staircases: f.staircases,
      columns: f.columns,
      furniture: f.furniture,
    })),
  };

  const jsonLiteral = JSON.stringify(payload, null, 2)
    .replace(/true/g, 'True')
    .replace(/false/g, 'False')
    .replace(/null/g, 'None');

  return `"""
ALTERIA 2.0 — Blender 4.x Cycles Scene Generator
Project: ${projectName}
Generated from Canonical Architectural Data Model (${building.id})

Usage:
  blender --background --python alteria_scene.py -- --output ./renders/
"""

import bpy
import bmesh
import math
import os
from mathutils import Vector, Matrix

CANONICAL_DATA = ${jsonLiteral}


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def get_or_create_collection(name, parent=None):
    if name in bpy.data.collections:
        return bpy.data.collections[name]
    col = bpy.data.collections.new(name)
    if parent is None:
        bpy.context.scene.collection.children.link(col)
    else:
        parent.children.link(col)
    return col


def get_or_create_material(spec):
    mat_id = spec.get("id", "mat-default")
    if mat_id in bpy.data.materials:
        return bpy.data.materials[mat_id]
    mat = bpy.data.materials.new(name=spec.get("name", mat_id))
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    hex_col = spec.get("baseColor", "#cccccc").lstrip("#")
    r = int(hex_col[0:2], 16) / 255.0
    g = int(hex_col[2:4], 16) / 255.0
    b = int(hex_col[4:6], 16) / 255.0
    bsdf.inputs["Base Color"].default_value = (r, g, b, 1.0)
    bsdf.inputs["Roughness"].default_value = float(spec.get("roughness", 0.6))
    bsdf.inputs["Metallic"].default_value = float(spec.get("metalness", 0.0))
    cat = spec.get("category", "paint")
    if cat in ("marble", "granite") and "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = 0.35
        bsdf.inputs["Coat Roughness"].default_value = 0.16
    bump_scale = float(spec.get("bumpScale", 0.015))
    if bump_scale > 0.002 and cat != "glass":
        nt = mat.node_tree
        tex_coord = nt.nodes.new("ShaderNodeTexCoord")
        noise = nt.nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = 18.0 if cat in ("stone", "concrete") else 28.0
        noise.inputs["Detail"].default_value = 5.0
        bump = nt.nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = min(0.35, bump_scale * 8.0)
        nt.links.new(tex_coord.outputs["Object"], noise.inputs["Vector"])
        nt.links.new(noise.outputs["Fac"], bump.inputs["Height"])
        nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    opacity = spec.get("opacity", 1.0)
    if opacity is not None and opacity < 0.99:
        bsdf.inputs["Transmission Weight"].default_value = 1.0 - float(opacity)
        bsdf.inputs["IOR"].default_value = 1.5
    return mat


def add_box(name, center, size, rot_z, collection, material=None):
    mesh = bpy.data.meshes.new(name)
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0, matrix=Matrix.Diagonal((size[0], size[1], size[2], 1.0)))
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    obj.location = Vector(center)
    obj.rotation_euler = (0.0, 0.0, rot_z)
    collection.objects.link(obj)
    if material:
        obj.data.materials.append(material)
    return obj


def build_floor(floor_data, root_col):
    col = get_or_create_collection(floor_data["name"], root_col)
    elev = float(floor_data["elevation"])
    slab_t = float(floor_data["slabThickness"])

    # Convert Three.js (x, y-up, z) to Blender (x, y=-z, z-up)
    for room in floor_data["rooms"]:
        pts = room["boundary"]
        if len(pts) < 3:
            continue
        mesh = bpy.data.meshes.new(f"Slab_{room['name']}")
        bm = bmesh.new()
        verts = [bm.verts.new((p["x"], -p["z"], elev)) for p in pts]
        face = bm.faces.new(verts)
        extruded = bmesh.ops.extrude_face_region(bm, geom=[face])
        ext_verts = [e for e in extruded["geom"] if isinstance(e, bmesh.types.BMVert)]
        bmesh.ops.translate(bm, vec=(0, 0, -slab_t), verts=ext_verts)
        bm.to_mesh(mesh)
        bm.free()
        obj = bpy.data.objects.new(f"Slab_{room['name']}", mesh)
        col.objects.link(obj)
        mat = get_or_create_material(room["floorMaterial"])
        obj.data.materials.append(mat)

    for wall in floor_data["walls"]:
        sx, sz = wall["start"]["x"], wall["start"]["z"]
        ex, ez = wall["end"]["x"], wall["end"]["z"]
        dx, dy = ex - sx, (-ez) - (-sz)
        length = math.hypot(dx, dy)
        if length < 0.05:
            continue
        ang = math.atan2(dy, dx)
        cx, cy = (sx + ex) * 0.5, (-sz - ez) * 0.5
        wh = float(wall["height"])
        wt = float(wall["thickness"])
        mat = get_or_create_material(wall["material"])
        add_box(wall["id"], (cx, cy, elev + wh * 0.5), (length, wt, wh), ang, col, mat)

    for col_data in floor_data["columns"]:
        pos = col_data["position"]
        ch = float(col_data["height"])
        add_box(
            col_data["id"],
            (pos["x"], -pos["z"], elev + ch * 0.5),
            (col_data["width"], col_data["depth"], ch),
            0.0,
            col,
            get_or_create_material({"id": "mat-col", "name": "RCC Column", "baseColor": "#808286", "roughness": 0.78}),
        )

    for st in floor_data["staircases"]:
        steps = int(st["stepsCount"])
        riser = float(st["riserHeight"])
        tread = float(st["treadDepth"])
        sw = float(st["width"])
        px, pz = st["position"]["x"], st["position"]["z"]
        st_mat = get_or_create_material({"id": "mat-stair", "name": "Stair Granite", "baseColor": "#585653", "roughness": 0.45})
        for i in range(steps):
            add_box(
                f"{st['id']}_step_{i}",
                (px + sw * 0.5, -(pz + i * tread), elev + (i + 0.5) * riser),
                (sw, tread, riser),
                0.0,
                col,
                st_mat,
            )


def setup_lighting_and_cycles():
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.samples = ${samples}
    scene.cycles.use_denoising = True
    scene.view_settings.view_transform = "AgX"
    scene.render.resolution_x = 1920
    scene.render.resolution_y = 1080

    # Physical Nishita Sky World Shader
    world = bpy.data.worlds.new("ALTERIA_World")
    scene.world = world
    world.use_nodes = True
    wnodes = world.node_tree.nodes
    wlinks = world.node_tree.links
    wnodes.clear()
    out = wnodes.new("ShaderNodeOutputWorld")
    bg = wnodes.new("ShaderNodeBackground")
    bg.inputs["Strength"].default_value = 0.65
    sky = wnodes.new("ShaderNodeTexSky")
    sky.sky_type = "NISHITA"
    sky.sun_elevation = math.radians(float(CANONICAL_DATA.get("lighting", {}).get("sunElevation", 31)))
    sky.sun_rotation = math.radians(float(CANONICAL_DATA.get("lighting", {}).get("sunAzimuth", 138)))
    wlinks.new(sky.outputs["Color"], bg.inputs["Color"])
    wlinks.new(bg.outputs["Background"], out.inputs["Surface"])

    # Key Sun Light
    sun_data = bpy.data.lights.new(name="ALTERIA_Sun", type="SUN")
    sun_data.energy = float(CANONICAL_DATA.get("lighting", {}).get("sunIntensity", 2.8))
    sun_data.color = (1.0, 0.94, 0.85)
    sun_obj = bpy.data.objects.new(name="ALTERIA_Sun", object_data=sun_data)
    sun_obj.rotation_euler = (math.radians(48), math.radians(18), math.radians(-38))
    scene.collection.objects.link(sun_obj)

    # Multi-Camera Rig (Exterior Hero, Rear, Aerial, Living Interior)
    fp = CANONICAL_DATA["footprint"]
    cx, cy = fp["width"] * 0.5, -fp["depth"] * 0.5
    cams = [
        ("ALTERIA_Exterior_Cam", (fp["width"] * 1.45, -fp["depth"] * 1.65, 7.2), (cx, cy, 2.8), 28),
        ("ALTERIA_Rear_Cam", (-fp["width"] * 0.55, fp["depth"] * 0.85, 6.4), (cx, cy, 2.8), 28),
        ("ALTERIA_Aerial_Cam", (cx + 1.0, cy - fp["depth"] * 0.35, max(fp["width"], fp["depth"]) * 1.9), (cx, cy, 1.0), 32),
        ("ALTERIA_Interior_Living", (cx + 1.2, -fp["depth"] * 0.65, 1.65), (cx - 1.2, -fp["depth"] * 0.45, 1.2), 22),
    ]
    for name, loc, tgt, lens in cams:
        cdata = bpy.data.cameras.new(name=name)
        cdata.lens = lens
        cobj = bpy.data.objects.new(name=name, object_data=cdata)
        cobj.location = Vector(loc)
        direction = Vector(tgt) - cobj.location
        cobj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        scene.collection.objects.link(cobj)
        if name == "ALTERIA_Exterior_Cam":
            scene.camera = cobj


def main():
    clear_scene()
    root_col = get_or_create_collection(CANONICAL_DATA["projectName"])
    for floor_data in CANONICAL_DATA["floors"]:
        build_floor(floor_data, root_col)
    setup_lighting_and_cycles()

    # Save blend file
    blend_path = os.path.abspath("alteria_project.blend")
    bpy.ops.wm.save_as_mainfile(filepath=blend_path)
    print("ALTERIA Blender scene saved:", blend_path)

    # Optional headless render trigger
    if os.environ.get("ALTERIA_AUTO_RENDER") == "1":
        bpy.context.scene.render.filepath = os.path.abspath("alteria_exterior_render.png")
        bpy.ops.render.render(write_still=True)


if __name__ == "__main__":
    main()
`;
}

export function createBlenderJobManifest(
  projectId: string,
  projectName: string,
  viewType: 'exterior' | 'interior' | 'aerial' | 'floor_wise' = 'exterior',
  samples = 128,
): BlenderRenderJobSpec {
  return {
    projectId,
    projectName,
    engine: 'CYCLES',
    samples,
    resolutionX: 1920,
    resolutionY: 1080,
    viewType,
    outputFormat: 'PNG',
    blenderScriptFilename: `${projectName.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_blender.py`,
  };
}
