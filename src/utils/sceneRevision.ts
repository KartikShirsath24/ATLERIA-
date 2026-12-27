import { DEFAULT_MATERIALS } from '../data/materials.ts';
import {
  ArchitecturalValidationReport,
  BuildingRevisionRecord,
  CameraPreset,
  CanonicalBuilding,
  CanonicalQualityTier,
  MaterialSpec,
  Project,
  RenderQualityPreset,
} from '../types/architecture.ts';
import { validateArchitecture } from './architecturalValidator.ts';
import { computeRoomBounds } from './geometryMath.ts';

/**
 * Normalizes legacy and current quality preset identifiers into the canonical
 * three-tier system: 'draft' | 'high' | 'preview'.
 */
export function normalizeQualityTier(preset: RenderQualityPreset | string | undefined): CanonicalQualityTier {
  if (preset === 'draft' || preset === 'realtime') return 'draft';
  if (preset === 'preview' || preset === 'ultra') return 'preview';
  return 'high';
}

export function qualityTierLabel(tier: CanonicalQualityTier): string {
  switch (tier) {
    case 'draft':
      return 'Draft (Performance)';
    case 'preview':
      return 'Preview (Max Real-Time)';
    default:
      return 'High (Balanced)';
  }
}

/**
 * Deterministic lightweight FNV-1a checksum across canonical building geometry
 * and settings so both Three.js and Blender exports prove they consume the exact
 * same building revision.
 */
export function computeBuildingChecksum(building: CanonicalBuilding): string {
  const canonicalSubset = {
    id: building.id,
    footprint: building.footprint,
    floors: building.floors.map((f) => ({
      id: f.id,
      elev: f.elevation,
      h: f.height,
      rooms: f.rooms.map((r) => [r.id, r.name, r.type, r.boundary, r.floorMaterialId, r.wallMaterialId]),
      walls: f.walls.map((w) => [w.id, w.start, w.end, w.height, w.thickness, w.materialId]),
      openings: f.openings.map((o) => [o.id, o.wallId, o.offsetAlongWall, o.width, o.height, o.sillHeight, o.type]),
      stairs: f.staircases.map((s) => [s.id, s.position, s.width, s.length, s.stepsCount, s.rotation]),
      furniture: f.furniture.map((fu) => [fu.id, fu.position, fu.rotation, fu.dimensions, fu.customGlbUrl ?? '']),
    })),
    exterior: building.exterior,
    lighting: building.lighting,
  };
  const str = JSON.stringify(canonicalSubset);
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * Ensures vertical FOV degrees and 35mm equivalent focal length stay physically synchronized
 * for both Three.js (vertical FOV) and Blender Cycles (36mm full-frame horizontal / 24mm vertical sensor).
 */
export function fovToFocalLengthMm(fovDeg: number, sensorHeightMm = 24): number {
  const clamped = Math.max(12, Math.min(100, fovDeg));
  const halfRad = (clamped * Math.PI) / 360;
  return Number(((sensorHeightMm * 0.5) / Math.tan(halfRad)).toFixed(1));
}

export function focalLengthMmToFov(lensMm: number, sensorHeightMm = 24): number {
  const clamped = Math.max(12, Math.min(150, lensMm));
  const rad = 2 * Math.atan(sensorHeightMm / (2 * clamped));
  return Number(((rad * 180) / Math.PI).toFixed(1));
}

/**
 * Generates shared canonical camera presets directly from the building geometry.
 * Consumed identically by Three.js and the Blender Cycles adapter.
 */
export function getCanonicalCameras(building: CanonicalBuilding): CameraPreset[] {
  if (building.cameras && building.cameras.length > 0) {
    return building.cameras;
  }

  const w = Math.max(6, building.footprint.width || 11);
  const d = Math.max(6, building.footprint.depth || 12);
  const cx = Number((w * 0.5).toFixed(2));
  const cz = Number((d * 0.5).toFixed(2));
  const span = Math.max(w, d);
  const totalH = building.floors.reduce((s, f) => s + f.height + f.slabThickness, 0) || 6.4;
  const midY = Number((totalH * 0.45).toFixed(2));

  const presets: CameraPreset[] = [
    {
      id: 'cam-hero',
      name: 'Exterior Hero',
      purpose: 'exterior_arch',
      position: { x: Number((cx + span * 1.15).toFixed(2)), y: Number((midY + span * 0.48).toFixed(2)), z: Number((cz + span * 1.48).toFixed(2)) },
      target: { x: cx, y: Number((midY * 0.85).toFixed(2)), z: cz },
      fov: 40,
      focalLengthMm: fovToFocalLengthMm(40),
      isDefault: true,
    },
    {
      id: 'cam-rear',
      name: 'Rear Elevation',
      purpose: 'exterior_arch',
      position: { x: Number((cx - span * 1.1).toFixed(2)), y: Number((midY + span * 0.45).toFixed(2)), z: Number((cz - span * 1.42).toFixed(2)) },
      target: { x: cx, y: Number((midY * 0.85).toFixed(2)), z: cz },
      fov: 40,
      focalLengthMm: fovToFocalLengthMm(40),
    },
    {
      id: 'cam-side',
      name: 'Side Profile',
      purpose: 'presentation',
      position: { x: Number((cx + span * 1.75).toFixed(2)), y: Number((midY + span * 0.35).toFixed(2)), z: cz },
      target: { x: cx, y: Number((midY * 0.85).toFixed(2)), z: cz },
      fov: 38,
      focalLengthMm: fovToFocalLengthMm(38),
    },
    {
      id: 'cam-aerial',
      name: 'Aerial Site View',
      purpose: 'aerial',
      position: { x: Number((cx + 1.2).toFixed(2)), y: Number((span * 1.95).toFixed(2)), z: Number((cz + span * 0.45).toFixed(2)) },
      target: { x: cx, y: 0.8, z: cz },
      fov: 38,
      focalLengthMm: fovToFocalLengthMm(38),
    },
  ];

  // Add one canonical room-specific interior camera for primary living / first room
  const ground = building.floors[0];
  const primaryRoom =
    ground?.rooms.find((r) => r.type === 'living_dining' || r.type === 'living') ??
    ground?.rooms[0];
  if (ground && primaryRoom && primaryRoom.boundary.length >= 3) {
    const rb = computeRoomBounds(primaryRoom.boundary);
    presets.push({
      id: `cam-room-${primaryRoom.id}`,
      name: `${primaryRoom.name} Interior`,
      purpose: 'interior_luxury',
      position: {
        x: Number((rb.centerX + rb.width * 0.32).toFixed(2)),
        y: Number((ground.elevation + 1.6).toFixed(2)),
        z: Number((rb.centerZ + rb.depth * 0.34).toFixed(2)),
      },
      target: {
        x: Number((rb.centerX - rb.width * 0.14).toFixed(2)),
        y: Number((ground.elevation + 1.15).toFixed(2)),
        z: Number((rb.centerZ - rb.depth * 0.12).toFixed(2)),
      },
      fov: 54,
      focalLengthMm: fovToFocalLengthMm(54),
      floorId: ground.id,
      roomId: primaryRoom.id,
    });
  }

  return presets;
}

export function buildRoomCameraPreset(
  building: CanonicalBuilding,
  floorId: string,
  roomId: string,
): CameraPreset | null {
  const floor = building.floors.find((f) => f.id === floorId);
  const room = floor?.rooms.find((r) => r.id === roomId);
  if (!floor || !room || room.boundary.length < 3) return null;
  const rb = computeRoomBounds(room.boundary);
  return {
    id: `cam-room-${room.id}`,
    name: `${room.name} View`,
    purpose: 'room_specific',
    position: {
      x: Number((rb.centerX + Math.max(1.2, rb.width * 0.34)).toFixed(2)),
      y: Number((floor.elevation + 1.55).toFixed(2)),
      z: Number((rb.centerZ + Math.max(1.2, rb.depth * 0.34)).toFixed(2)),
    },
    target: {
      x: Number(rb.centerX.toFixed(2)),
      y: Number((floor.elevation + 1.0).toFixed(2)),
      z: Number(rb.centerZ.toFixed(2)),
    },
    fov: 54,
    focalLengthMm: fovToFocalLengthMm(54),
    floorId: floor.id,
    roomId: room.id,
  };
}

export function getActiveRevisionInfo(building: CanonicalBuilding): {
  revision: number;
  revisionId: string;
  checksum: string;
  updatedAt: string;
} {
  const checksum = computeBuildingChecksum(building);
  const revision = building.revision && building.revision > 0 ? building.revision : 1;
  const revisionId = building.revisionId || `rev-${revision}-${checksum.slice(0, 6)}`;
  const updatedAt = building.revisionUpdatedAt || new Date().toISOString();
  return { revision, revisionId, checksum, updatedAt };
}

/**
 * Computes a new immutable building revision snapshot whenever structural edits occur.
 * Preserves deterministic revision history (up to latest 24 snapshots).
 */
export function stampBuildingRevision(
  project: Project,
  note = 'Updated canonical architectural model',
): Project {
  const building = project.building;
  const checksum = computeBuildingChecksum(building);
  const prevRev = building.revision ?? 1;
  const prevChecksum = building.revisionId?.split('-')[2] ?? '';

  // Avoid creating duplicate revisions when geometry/settings checksum hasn't changed
  if (prevChecksum === checksum.slice(0, 6) && building.revisionId) {
    return project;
  }

  const nextRev = building.revisionId ? prevRev + 1 : 1;
  const now = new Date().toISOString();
  const revisionId = `rev-${nextRev}-${checksum.slice(0, 6)}`;
  const validation = validateArchitecture(building);

  const record: BuildingRevisionRecord = {
    revision: nextRev,
    revisionId,
    createdAt: now,
    note,
    checksum,
    floorCount: building.floors.length,
    roomCount: building.floors.reduce((s, f) => s + f.rooms.length, 0),
    wallCount: building.floors.reduce((s, f) => s + f.walls.length, 0),
    furnitureCount: building.floors.reduce((s, f) => s + f.furniture.length, 0),
    validationErrors: validation.errorCount,
    validationWarnings: validation.warningCount,
  };

  const nextBuilding: CanonicalBuilding = {
    ...building,
    revision: nextRev,
    revisionId,
    revisionUpdatedAt: now,
    revisionNote: note,
    cameras: building.cameras && building.cameras.length > 0 ? building.cameras : getCanonicalCameras(building),
  };

  const nextRevisions = [record, ...(project.revisions ?? [])].slice(0, 24);
  return {
    ...project,
    building: nextBuilding,
    revisions: nextRevisions,
    lastModified: now,
  };
}

export interface RevisionedScenePayload {
  schemaVersion: '2.0';
  exportedAt: string;
  projectId: string;
  projectName: string;
  revision: number;
  revisionId: string;
  checksum: string;
  validation: ArchitecturalValidationReport;
  cameras: CameraPreset[];
  materials: MaterialSpec[];
  building: CanonicalBuilding;
}

/**
 * Single canonical payload consumed by BOTH the Three.js real-time renderer,
 * the Blender Cycles adapter, and every JSON/script export.
 */
export function createRevisionedScenePayload(project: Project): RevisionedScenePayload {
  const { revision, revisionId, checksum } = getActiveRevisionInfo(project.building);
  const materials =
    project.customMaterials.length > 0 ? project.customMaterials : DEFAULT_MATERIALS;
  const validation = validateArchitecture(project.building);
  const cameras = getCanonicalCameras(project.building);
  return {
    schemaVersion: '2.0',
    exportedAt: new Date().toISOString(),
    projectId: project.id,
    projectName: project.name,
    revision,
    revisionId,
    checksum,
    validation,
    cameras,
    materials,
    building: {
      ...project.building,
      revision,
      revisionId,
      cameras,
    },
  };
}
