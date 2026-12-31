import * as THREE from 'three';
import { findMaterial } from '../data/materials';
import {
  CanonicalBuilding,
  Column,
  Floor,
  MaterialSpec,
  Opening,
  Point2D,
  Room,
  Staircase,
  Wall,
} from '../types/architecture';
import {
  clampOpeningOffset,
  computeRoomBounds,
  computeWallSegments,
  isPointInPolygon,
  pointToSegmentDistance,
  wallAngle,
  wallLength,
} from '../utils/geometryMath';
import { buildArchitecturalTree, buildFurnitureGroup, doesKitchenCounterOverlapWindow } from './furnitureFactory';
import {
  applyWorldBoxUVs,
  createLabelSprite,
  createLawnTexture,
  getGroundContactAoTexture,
  getMaterialTileMeters,
  getSharedMaterial,
  getThreeMaterial,
} from './proceduralTextures';

export interface BuildSceneOptions {
  visibleFloorIds?: string[];
  showRoof: boolean;
  showCeilings: boolean;
  showFurniture: boolean;
  showLabels: boolean;
  showDimensions: boolean;
  explodedAmount: number;
  selectedId?: string | null;
  maxAnisotropy: number;
  isSoftwareGl: boolean;
  onAsyncAssetReady?: () => void;
  onAssetError?: (url: string, err: unknown) => void;
}

export interface BuiltBuildingResult {
  root: THREE.Group;
  floorGroups: Map<string, THREE.Group>;
  roofGroup: THREE.Group;
  interactables: THREE.Object3D[];
  center: THREE.Vector3;
  size: THREE.Vector3;
}

export function disposeBuildingGroup(root: THREE.Group): void {
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.LineSegments) {
      obj.geometry?.dispose();
      const mat = obj.material;
      if (Array.isArray(mat)) {
        mat.forEach((m) => {
          if (!m.userData?.cachedShared) m.dispose();
        });
      } else if (mat && !mat.userData?.cachedShared) {
        mat.dispose();
      }
    } else if (obj instanceof THREE.Sprite) {
      if (!obj.material.userData?.cachedShared) {
        obj.material.dispose();
      }
    }
  });
}

function makeWorldBox(w: number, h: number, d: number, metersPerTile = 2.2): THREE.BufferGeometry {
  return applyWorldBoxUVs(new THREE.BoxGeometry(w, h, d), metersPerTile);
}

/**
 * Computes world-space axis-aligned bounding box of a staircase (accounting for rotation).
 */
export function getStairWorldBounds(st: Staircase): { minX: number; maxX: number; minZ: number; maxZ: number } {
  // Matches Three.js Object3D.rotation.y = st.rotation:
  // worldX = x + lx * cos(theta) + lz * sin(theta), worldZ = z - lx * sin(theta) + lz * cos(theta)
  const cos = Math.cos(st.rotation);
  const sin = Math.sin(st.rotation);
  const corners = [
    { lx: 0, lz: 0 },
    { lx: st.width, lz: 0 },
    { lx: st.width, lz: st.length },
    { lx: 0, lz: st.length },
  ].map((c) => ({
    x: st.position.x + c.lx * cos + c.lz * sin,
    z: st.position.z - c.lx * sin + c.lz * cos,
  }));
  return {
    minX: Math.min(...corners.map((c) => c.x)),
    maxX: Math.max(...corners.map((c) => c.x)),
    minZ: Math.min(...corners.map((c) => c.z)),
    maxZ: Math.max(...corners.map((c) => c.z)),
  };
}

/**
 * Clips a rectangular lower-floor staircase cutout against a room's polygon bounding box.
 * Returns null if no meaningful overlap exists.
 */
export function clipStairHoleToPolygon(
  st: Staircase,
  roomBoundary: Point2D[],
): Point2D[] | null {
  if (roomBoundary.length < 3) return null;
  const sb = getStairWorldBounds(st);
  const rb = computeRoomBounds(roomBoundary);
  const minX = Math.max(sb.minX, rb.minX + 0.08);
  const maxX = Math.min(sb.maxX, rb.maxX - 0.08);
  const minZ = Math.max(sb.minZ, rb.minZ + 0.08);
  const maxZ = Math.min(sb.maxZ, rb.maxZ - 0.08);
  if (maxX - minX < 0.45 || maxZ - minZ < 0.45) return null;

  const corners: Point2D[] = [
    { x: minX, z: minZ },
    { x: maxX, z: minZ },
    { x: maxX, z: maxZ },
    { x: minX, z: maxZ },
  ];
  const center = { x: (minX + maxX) * 0.5, z: (minZ + maxZ) * 0.5 };
  if (!isPointInPolygon(center, roomBoundary) && !corners.every((c) => isPointInPolygon(c, roomBoundary))) {
    return null;
  }
  return corners;
}

/**
 * Resolves the local Z normal sign (+1 or -1) pointing strictly outdoors for an opening.
 */
export function resolveExteriorNormalSign(
  wall: Wall,
  op: Pick<Opening, 'offsetAlongWall' | 'width'>,
  floorRooms?: Room[],
): 1 | -1 {
  const ang = wallAngle(wall);
  const nx = -Math.sin(ang);
  const nz = Math.cos(ang);
  const len = wallLength(wall);
  const clamped = clampOpeningOffset(len, op.width, op.offsetAlongWall);
  const midX = wall.start.x + Math.cos(ang) * clamped;
  const midZ = wall.start.z + Math.sin(ang) * clamped;
  const probePlus = { x: midX + nx * 0.55, z: midZ + nz * 0.55 };
  const probeMinus = { x: midX - nx * 0.55, z: midZ - nz * 0.55 };
  const plusInside = Boolean(floorRooms?.some((r) => isPointInPolygon(probePlus, r.boundary)));
  const minusInside = Boolean(floorRooms?.some((r) => isPointInPolygon(probeMinus, r.boundary)));
  if (plusInside && !minusInside) return -1;
  if (!plusInside && minusInside) return 1;
  // Fallback: prefer outward from overall floor centroid
  if (floorRooms && floorRooms.length > 0) {
    let cx = 0;
    let cz = 0;
    let n = 0;
    for (const r of floorRooms) {
      for (const p of r.boundary) {
        cx += p.x;
        cz += p.z;
        n++;
      }
    }
    if (n > 0) {
      cx /= n;
      cz /= n;
      const dot = (midX - cx) * nx + (midZ - cz) * nz;
      return dot >= 0 ? 1 : -1;
    }
  }
  return 1;
}

/**
 * Computes endpoint miter/lap extensions (in meters) so L-corners and T-junctions seal cleanly.
 */
export function computeWallEndpointExtensions(
  wall: Wall,
  allWalls: Wall[],
): { startExt: number; endExt: number } {
  const len = wallLength(wall);
  if (len < 0.05) return { startExt: 0, endExt: 0 };
  const ang = wallAngle(wall);
  const ux = Math.cos(ang);
  const uz = Math.sin(ang);

  const myHoriz = Math.abs(ux) >= Math.abs(uz);
  const probeEnd = (pt: Point2D): number => {
    let best = 0;
    for (const other of allWalls) {
      if (other.id === wall.id) continue;
      if (pointToSegmentDistance(pt, other.start, other.end) > 0.14) continue;
      const oAng = wallAngle(other);
      const oUx = Math.cos(oAng);
      const oUz = Math.sin(oAng);
      const parallel = Math.abs(ux * oUx + uz * oUz);
      if (parallel > 0.85) continue;
      // Only extend the owning wall at an L-corner to eliminate double-drawn coplanar corner Z-fighting:
      // prefer more horizontal wall, then longer wall, then lexicographically smaller ID.
      const otherHoriz = Math.abs(oUx) >= Math.abs(oUz);
      const otherMeetsEndpoint =
        Math.hypot(pt.x - other.start.x, pt.z - other.start.z) <= 0.14 ||
        Math.hypot(pt.x - other.end.x, pt.z - other.end.z) <= 0.14;
      if (otherMeetsEndpoint) {
        const otherLen = wallLength(other);
        const wallOwnsCorner =
          myHoriz !== otherHoriz
            ? myHoriz
            : Math.abs(len - otherLen) > 0.05
              ? len > otherLen
              : wall.id < other.id;
        if (!wallOwnsCorner) continue;
      }
      best = Math.max(best, Math.min(0.18, other.thickness * 0.5));
    }
    return best;
  };

  return {
    startExt: probeEnd(wall.start),
    endExt: probeEnd(wall.end),
  };
}

/**
 * Returns only exterior polygon edges of a balcony that do not border an enclosed room
 * (prevents placing railings across internal balcony doors or adjoining walls).
 */
export function getOpenBalconyEdges(
  balcony: Room,
  floorRooms: Room[],
): Array<{ start: Point2D; end: Point2D }> {
  const b = balcony.boundary;
  const open: Array<{ start: Point2D; end: Point2D }> = [];
  const otherRooms = floorRooms.filter((r) => r.id !== balcony.id && r.type !== 'balcony');
  for (let i = 0; i < b.length; i++) {
    const start = b[i];
    const end = b[(i + 1) % b.length];
    const len = Math.hypot(end.x - start.x, end.z - start.z);
    if (len < 0.25) continue;
    const mid = { x: (start.x + end.x) * 0.5, z: (start.z + end.z) * 0.5 };
    const nx = -(end.z - start.z) / len;
    const nz = (end.x - start.x) / len;
    const p1 = { x: mid.x + nx * 0.35, z: mid.z + nz * 0.35 };
    const p2 = { x: mid.x - nx * 0.35, z: mid.z - nz * 0.35 };
    const touchesOther = otherRooms.some(
      (r) =>
        isPointInPolygon(p1, r.boundary) ||
        isPointInPolygon(p2, r.boundary) ||
        r.boundary.some((pt, k) => pointToSegmentDistance(mid, pt, r.boundary[(k + 1) % r.boundary.length]) < 0.2),
    );
    if (!touchesOther) {
      open.push({ start, end });
    }
  }
  return open;
}

export interface PrimaryEntranceInfo {
  x: number;
  z: number;
  dirX: number;
  dirZ: number;
  foundExplicit: boolean;
}

/**
 * Resolves the ground-floor primary entrance position and outward unit normal.
 * Shared by site walkway/gate generation and hero camera framing so both agree.
 */
export function resolvePrimaryEntranceInfo(building: CanonicalBuilding): PrimaryEntranceInfo {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  building.floors.forEach((f) => {
    f.rooms.forEach((r) => {
      r.boundary.forEach((p) => {
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minZ = Math.min(minZ, p.z);
        maxZ = Math.max(maxZ, p.z);
      });
    });
  });
  const centerX = Number.isFinite(minX) ? (minX + maxX) * 0.5 : building.footprint.width * 0.5;
  const fallbackZ = Number.isFinite(maxZ) ? maxZ : building.footprint.depth;

  const groundFloor = building.floors.find((f) => f.level === 0) ?? building.floors[0];
  if (!groundFloor) {
    return { x: centerX, z: fallbackZ, dirX: 0, dirZ: 1, foundExplicit: false };
  }

  const extDoors = groundFloor.openings
    .filter((op) => op.type === 'door' || op.type === 'gate' || op.type === 'sliding_door' || op.type === 'archway')
    .map((op) => ({ op, wall: groundFloor.walls.find((w) => w.id === op.wallId) }))
    .filter((x): x is { op: Opening; wall: Wall } => Boolean(x.wall && x.wall.isExternal));

  const doorOnly = extDoors.filter((x) => x.op.type !== 'archway');
  const chosen =
    doorOnly.find((x) => x.op.isEntrance) ??
    extDoors.find((x) => x.op.isEntrance) ??
    doorOnly.find((x) => /\b(main|entry|entrance|front)\b/i.test(x.op.label ?? '')) ??
    extDoors.find((x) => /\b(main|entry|entrance|front|porch)\b/i.test(x.op.label ?? '')) ??
    doorOnly[0];

  if (!chosen) {
    return { x: centerX, z: fallbackZ, dirX: 0, dirZ: 1, foundExplicit: false };
  }

  const ang = wallAngle(chosen.wall);
  const len = wallLength(chosen.wall);
  const off = clampOpeningOffset(len, chosen.op.width, chosen.op.offsetAlongWall);
  const x = chosen.wall.start.x + Math.cos(ang) * off;
  const z = chosen.wall.start.z + Math.sin(ang) * off;
  const sign = resolveExteriorNormalSign(chosen.wall, chosen.op, groundFloor.rooms);
  const nx = -Math.sin(ang) * sign;
  const nz = Math.cos(ang) * sign;
  const nLen = Math.hypot(nx, nz) || 1;
  return { x, z, dirX: nx / nLen, dirZ: nz / nLen, foundExplicit: true };
}

export interface ColumnRenderSpec {
  render: boolean;
  width: number;
  depth: number;
  useFacadeMaterial: boolean;
}

/**
 * Integrates inferred columns cleanly into walls without deleting explicit structural columns.
 * - Explicit columns (`detected` / `manual`) render verbatim.
 * - Inferred columns strictly inside interior wall intersections covered by >=2 walls are skipped
 *   to avoid protruding concrete stubs duplicating mitered wall junctions.
 * - Inferred columns on exterior corners are clamped flush to the local wall thickness and tinted
 *   with the facade material so they read as integrated pilasters instead of protruding raw blocks.
 */
export function resolveColumnRenderSpec(col: Column, floor: Floor): ColumnRenderSpec {
  if (col.source === 'detected' || col.source === 'confirmed') {
    return {
      render: true,
      width: col.width,
      depth: col.depth,
      useFacadeMaterial: false,
    };
  }
  const touchingWalls = floor.walls.filter(
    (w) => pointToSegmentDistance(col.position, w.start, w.end) <= Math.max(0.18, w.thickness * 0.9),
  );
  if (touchingWalls.length === 0) {
    return {
      render: true,
      width: col.width,
      depth: col.depth,
      useFacadeMaterial: false,
    };
  }
  const touchesExternal = touchingWalls.some((w) => w.isExternal);
  if (!touchesExternal) {
    // Already represented by intersecting interior walls — skip duplicate protruding concrete block.
    if (touchingWalls.length >= 2) {
      return { render: false, width: 0, depth: 0, useFacadeMaterial: false };
    }
    const t = Math.max(0.1, touchingWalls[0].thickness);
    return {
      render: true,
      width: Math.min(col.width, t),
      depth: Math.min(col.depth, t),
      useFacadeMaterial: false,
    };
  }
  const maxExtT = Math.max(
    0.16,
    ...touchingWalls.filter((w) => w.isExternal).map((w) => w.thickness),
  );
  return {
    render: true,
    width: Math.min(col.width, maxExtT),
    depth: Math.min(col.depth, maxExtT),
    useFacadeMaterial: true,
  };
}

/**
 * Only render a roof terrace deck when explicitly supported by architectural data
 * (a top-floor staircase providing roof access or an explicit terrace room).
 */
export function shouldRenderRoofTerraceDeck(
  building: CanonicalBuilding,
  topFloor?: Floor,
): boolean {
  if (!topFloor) return false;
  if (topFloor.staircases.length > 0) return true;
  return building.floors.some((fl) =>
    fl.rooms.some((r) => /\b(roof\s*terrace|terrace|deck)\b/i.test(r.name)),
  );
}

function clusterSortedCoords(vals: number[], tol = 0.03): number[] {
  const sorted = [...vals].sort((a, b) => a - b);
  const out: number[] = [];
  for (const v of sorted) {
    if (out.length === 0 || v - out[out.length - 1] > tol) {
      out.push(v);
    } else {
      out[out.length - 1] = (out[out.length - 1] + v) * 0.5;
    }
  }
  return out;
}

function loopSignedAreaXZ(pts: Point2D[]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area += a.x * b.z - b.x * a.z;
  }
  return area * 0.5;
}

function mergeCollinearLoop(pts: Point2D[]): Point2D[] {
  if (pts.length < 3) return pts;
  const cleaned: Point2D[] = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[(i - 1 + pts.length) % pts.length];
    const curr = pts[i];
    const next = pts[(i + 1) % pts.length];
    const d1x = curr.x - prev.x;
    const d1z = curr.z - prev.z;
    const d2x = next.x - curr.x;
    const d2z = next.z - curr.z;
    const l1 = Math.hypot(d1x, d1z);
    const l2 = Math.hypot(d2x, d2z);
    if (l1 < 1e-4 || l2 < 1e-4) continue;
    const cross = Math.abs(d1x * d2z - d1z * d2x) / (l1 * l2);
    if (cross > 1e-3) cleaned.push(curr);
  }
  return cleaned.length >= 3 ? cleaned : pts;
}

function offsetOrthogonalLoop(loop: Point2D[], margin: number): Point2D[] {
  if (Math.abs(margin) < 1e-4 || loop.length < 3) return loop;
  const n = loop.length;
  const normals: Point2D[] = [];
  let minLen = Infinity;
  for (let i = 0; i < n; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % n];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const len = Math.hypot(dx, dz) || 1;
    minLen = Math.min(minLen, len);
    // For CW outer loops in (x, +z) coords, right-hand interior gives outward normal (dz, -dx)
    normals.push({ x: dz / len, z: -dx / len });
  }
  const tryMargin = (m: number): Point2D[] | null => {
    const shifted = loop.map((p, i) => {
      const nPrev = normals[(i - 1 + n) % n];
      const nCurr = normals[i];
      return {
        x: p.x + (nPrev.x + nCurr.x) * m,
        z: p.z + (nPrev.z + nCurr.z) * m,
      };
    });
    // Ensure no edge flipped direction due to narrow notch crossing itself
    for (let i = 0; i < n; i++) {
      const a0 = loop[i];
      const b0 = loop[(i + 1) % n];
      const a1 = shifted[i];
      const b1 = shifted[(i + 1) % n];
      const dot = (b0.x - a0.x) * (b1.x - a1.x) + (b0.z - a0.z) * (b1.z - a1.z);
      if (dot <= 0.01 * Math.max(0.01, minLen)) return null;
    }
    return shifted;
  };
  let cur = margin;
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = tryMargin(cur);
    if (res) return res;
    cur *= 0.5;
  }
  return loop;
}

export interface FootprintPolygonLoops {
  outers: Point2D[][];
  holes: Point2D[][];
  isOrthogonal: boolean;
}

/**
 * Computes exact exterior perimeter polygon(s) (and optional interior courtyard holes)
 * from a floor's union of room polygons — preserving concave notches, projecting bays,
 * and recessed corners instead of collapsing to an axis-aligned bounding box.
 */
export function computeFloorFootprintLoops(
  floor?: Floor,
  margin = 0,
): FootprintPolygonLoops {
  if (!floor || floor.rooms.length === 0) {
    return { outers: [], holes: [], isOrthogonal: true };
  }

  // Detect diagonal (non-axis-aligned) edges; fall back cleanly to actual room polygons (never AABB).
  let hasDiagonal = false;
  const allX: number[] = [];
  const allZ: number[] = [];
  for (const r of floor.rooms) {
    if (r.boundary.length < 3) continue;
    for (let i = 0; i < r.boundary.length; i++) {
      const a = r.boundary[i];
      const b = r.boundary[(i + 1) % r.boundary.length];
      allX.push(a.x);
      allZ.push(a.z);
      const dx = Math.abs(b.x - a.x);
      const dz = Math.abs(b.z - a.z);
      if (dx > 0.05 && dz > 0.05) hasDiagonal = true;
    }
  }
  if (hasDiagonal) {
    return {
      outers: floor.rooms.filter((r) => r.boundary.length >= 3).map((r) => r.boundary),
      holes: [],
      isOrthogonal: false,
    };
  }

  const xs = clusterSortedCoords(allX, 0.03);
  const zs = clusterSortedCoords(allZ, 0.03);
  const nx = xs.length - 1;
  const nz = zs.length - 1;
  if (nx <= 0 || nz <= 0) {
    return { outers: [], holes: [], isOrthogonal: true };
  }

  const occ: boolean[][] = Array.from({ length: nx }, () => Array<boolean>(nz).fill(false));
  for (let i = 0; i < nx; i++) {
    const mx = (xs[i] + xs[i + 1]) * 0.5;
    for (let j = 0; j < nz; j++) {
      const mz = (zs[j] + zs[j + 1]) * 0.5;
      const pt = { x: mx, z: mz };
      occ[i][j] = floor.rooms.some((r) => isPointInPolygon(pt, r.boundary));
    }
  }

  interface DirEdge {
    sx: number;
    sz: number;
    ex: number;
    ez: number;
    dx: number;
    dz: number;
    used: boolean;
  }
  const key = (x: number, z: number) => `${x.toFixed(3)},${z.toFixed(3)}`;
  const byStart = new Map<string, DirEdge[]>();
  const addEdge = (sx: number, sz: number, ex: number, ez: number) => {
    const e: DirEdge = { sx, sz, ex, ez, dx: Math.sign(ex - sx), dz: Math.sign(ez - sz), used: false };
    const k = key(sx, sz);
    const arr = byStart.get(k) ?? [];
    arr.push(e);
    byStart.set(k, arr);
  };

  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < nz; j++) {
      if (!occ[i][j]) continue;
      if (j === 0 || !occ[i][j - 1]) addEdge(xs[i], zs[j], xs[i + 1], zs[j]);
      if (i === nx - 1 || !occ[i + 1][j]) addEdge(xs[i + 1], zs[j], xs[i + 1], zs[j + 1]);
      if (j === nz - 1 || !occ[i][j + 1]) addEdge(xs[i + 1], zs[j + 1], xs[i], zs[j + 1]);
      if (i === 0 || !occ[i - 1][j]) addEdge(xs[i], zs[j + 1], xs[i], zs[j]);
    }
  }

  const loops: Point2D[][] = [];
  const allEdges = Array.from(byStart.values()).flat();
  for (const startEdge of allEdges) {
    if (startEdge.used) continue;
    const pts: Point2D[] = [];
    let curr: DirEdge | undefined = startEdge;
    let guard = 0;
    while (curr && !curr.used && guard++ < 2000) {
      curr.used = true;
      pts.push({ x: curr.sx, z: curr.sz });
      const candidates: DirEdge[] = (byStart.get(key(curr.ex, curr.ez)) ?? []).filter((e) => !e.used);
      if (candidates.length === 0) break;
      if (candidates.length === 1) {
        curr = candidates[0];
      } else {
        // Choose sharpest right-hand turn in (x, +z) so pinch vertices split cleanly
        const cDx = curr.dx;
        const cDz = curr.dz;
        const turnScore = (e: DirEdge) => {
          const cross = cDx * e.dz - cDz * e.dx; // +1 right turn, 0 straight, -1 left turn
          if (cross > 0) return 3;
          if (cross === 0) return 2;
          return 1;
        };
        candidates.sort((a, b) => turnScore(b) - turnScore(a));
        curr = candidates[0];
      }
    }
    if (pts.length >= 3) {
      loops.push(mergeCollinearLoop(pts));
    }
  }

  const outers: Point2D[][] = [];
  const holes: Point2D[][] = [];
  for (const raw of loops) {
    const area = loopSignedAreaXZ(raw);
    if (Math.abs(area) < 0.05) continue;
    const offset = margin !== 0 ? offsetOrthogonalLoop(raw, margin) : raw;
    if (area > 0) outers.push(offset);
    else holes.push(offset);
  }
  return { outers, holes, isOrthogonal: true };
}


/**
 * Builds an exact extruded horizontal slab directly from arbitrary room polygon vertices
 * with optional interior cutout holes (used for multi-floor stairwell voids).
 */
function buildPolygonSlabGeometry(
  boundary: Point2D[],
  thickness: number,
  metersPerTile: number,
  holes?: Point2D[][],
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  // Map world (x, z) onto shape (x, -z) so rotating -PI/2 around X yields exact world (x, y, z)
  shape.moveTo(boundary[0].x, -boundary[0].z);
  for (let i = 1; i < boundary.length; i++) {
    shape.lineTo(boundary[i].x, -boundary[i].z);
  }
  shape.closePath();

  if (holes && holes.length > 0) {
    for (const hPts of holes) {
      if (hPts.length < 3) continue;
      const hole = new THREE.Path();
      hole.moveTo(hPts[0].x, -hPts[0].z);
      for (let i = 1; i < hPts.length; i++) {
        hole.lineTo(hPts[i].x, -hPts[i].z);
      }
      hole.closePath();
      shape.holes.push(hole);
    }
  }

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: thickness,
    bevelEnabled: false,
  });
  geo.rotateX(-Math.PI / 2);
  // Shift top face precisely to y = +0.004 and bottom to -thickness + 0.004
  geo.translate(0, -thickness + 0.004, 0);
  return applyWorldBoxUVs(geo, metersPerTile);
}

function buildPolygonOutline(boundary: Point2D[], y: number, color: string): THREE.Line {
  const pts = boundary.map((p) => new THREE.Vector3(p.x, y, p.z));
  pts.push(new THREE.Vector3(boundary[0].x, y, boundary[0].z));
  return new THREE.Line(
    new THREE.BufferGeometry().setFromPoints(pts),
    new THREE.LineBasicMaterial({ color }),
  );
}

function buildOpeningAssembly(
  op: Opening,
  wall: Wall,
  customMaterials: MaterialSpec[],
  exteriorWindowStyle: CanonicalBuilding['exterior']['windowStyle'],
  maxAnisotropy: number,
  isSoftwareGl: boolean,
  floorRooms?: Room[],
  isCoveredOutside = false,
): THREE.Group {
  const g = new THREE.Group();
  g.userData = {
    kind: 'opening',
    openingId: op.id,
    wallId: wall.id,
    floorId: wall.floorId,
    label: op.label ?? op.type,
  };

  const frameMat = getThreeMaterial(
    findMaterial(
      exteriorWindowStyle === 'teak_framed' ? 'mat-wood-teak' : op.frameMaterialId ?? 'mat-metal-bronze',
      customMaterials,
    ),
    maxAnisotropy,
    isSoftwareGl,
  );
  const doorWoodMat = getThreeMaterial(findMaterial('mat-wood-teak', customMaterials), maxAnisotropy, isSoftwareGl);
  const brassMat = getThreeMaterial(findMaterial('mat-metal-brass', customMaterials), maxAnisotropy, isSoftwareGl);
  const glassMat = getThreeMaterial(findMaterial('mat-glass-clear', customMaterials), maxAnisotropy, isSoftwareGl);
  const concreteMat = getThreeMaterial(findMaterial('mat-concrete-arch', customMaterials), maxAnisotropy, isSoftwareGl);

  const w = op.width;
  const h = op.height;
  const t = wall.thickness + 0.04;
  const frameBar = 0.055;

  const leftJamb = new THREE.Mesh(makeWorldBox(frameBar, h, t, 1.5), frameMat);
  leftJamb.position.set(-w * 0.5 + frameBar * 0.5, h * 0.5, 0);
  g.add(leftJamb);

  const rightJamb = new THREE.Mesh(makeWorldBox(frameBar, h, t, 1.5), frameMat);
  rightJamb.position.set(w * 0.5 - frameBar * 0.5, h * 0.5, 0);
  g.add(rightJamb);

  const head = new THREE.Mesh(makeWorldBox(w, frameBar, t, 1.5), frameMat);
  head.position.set(0, h - frameBar * 0.5, 0);
  g.add(head);

  if (op.type === 'sliding_door') {
    // Dual track sill & twin offset glass panes with slim metal stiles + pull handles
    const track = new THREE.Mesh(makeWorldBox(w + 0.06, 0.04, t + 0.06, 1.5), frameMat);
    track.position.set(0, 0.02, 0);
    track.receiveShadow = true;
    g.add(track);

    const innerW = Math.max(0.5, w - frameBar * 2);
    const paneW = innerW * 0.54;
    const paneH = Math.max(1.5, h - frameBar - 0.04);
    const addSlidingLeaf = (cx: number, cz: number, pullDir: number) => {
      const leaf = new THREE.Group();
      leaf.position.set(cx, 0.04 + paneH * 0.5, cz);
      const glass = new THREE.Mesh(new THREE.BoxGeometry(paneW - 0.06, paneH - 0.08, 0.018), glassMat);
      leaf.add(glass);
      const stileL = new THREE.Mesh(makeWorldBox(0.038, paneH, 0.042, 1.5), frameMat);
      stileL.position.x = -paneW * 0.5 + 0.019;
      const stileR = stileL.clone();
      stileR.position.x = paneW * 0.5 - 0.019;
      const railT = new THREE.Mesh(makeWorldBox(paneW, 0.04, 0.042, 1.5), frameMat);
      railT.position.y = paneH * 0.5 - 0.02;
      const railB = railT.clone();
      railB.position.y = -paneH * 0.5 + 0.02;
      const pull = new THREE.Mesh(new THREE.BoxGeometry(0.024, 0.24, 0.055), brassMat);
      pull.position.set(pullDir * (paneW * 0.5 - 0.08), 0, 0.025);
      leaf.add(stileL, stileR, railT, railB, pull);
      g.add(leaf);
    };
    addSlidingLeaf(-innerW * 0.24, -0.028, 1);
    addSlidingLeaf(innerW * 0.24, 0.028, -1);
  } else if (op.type === 'window' || op.type === 'vent') {
    const sill = new THREE.Mesh(
      makeWorldBox(w + 0.08, 0.065, t + 0.08, 1.5),
      op.type === 'window' && wall.isExternal ? concreteMat : frameMat,
    );
    sill.position.set(0, 0.02, 0);
    sill.castShadow = wall.isExternal;
    sill.receiveShadow = true;
    g.add(sill);

    const glass = new THREE.Mesh(
      new THREE.BoxGeometry(w - frameBar * 2, h - frameBar * 2, 0.02),
      glassMat,
    );
    glass.position.set(0, h * 0.5, 0);
    g.add(glass);

    // Exterior chajja / sunshade hood projected strictly outdoors via outward normal probe
    if (op.type === 'window' && wall.isExternal) {
      const dirSign = resolveExteriorNormalSign(wall, op, floorRooms);
      const chajjaDepth = 0.36;
      const chajja = new THREE.Mesh(
        makeWorldBox(w + 0.24, 0.075, chajjaDepth, 2.0),
        concreteMat,
      );
      chajja.position.set(0, h + 0.04, dirSign * (wall.thickness * 0.5 + chajjaDepth * 0.5 - 0.02));
      chajja.castShadow = true;
      chajja.receiveShadow = true;
      g.add(chajja);
    }

    if (w >= 1.15) {
      const mullion = new THREE.Mesh(makeWorldBox(0.042, h - frameBar, 0.065, 1.5), frameMat);
      mullion.position.set(0, h * 0.5, 0);
      g.add(mullion);
    }
    if (op.type === 'vent') {
      const louver = new THREE.Mesh(makeWorldBox(w - frameBar * 2, 0.035, 0.08, 1.5), frameMat);
      louver.position.set(0, h * 0.5, 0);
      g.add(louver);
    }
  } else if (op.type === 'door' || op.type === 'gate') {
    const threshold = new THREE.Mesh(
      makeWorldBox(w + 0.04, 0.025, t + 0.02, 1.5),
      concreteMat,
    );
    threshold.position.set(0, 0.012, 0);
    threshold.receiveShadow = true;
    g.add(threshold);

    const leafW = Math.max(0.4, w - frameBar * 2);
    const leafH = Math.max(1.6, h - frameBar - 0.02);
    const leaf = new THREE.Mesh(makeWorldBox(leafW, leafH, 0.055, 1.6), doorWoodMat);
    leaf.castShadow = true;
    leaf.receiveShadow = true;

    const hingeLeft = !op.direction.endsWith('right');
    const swingOut = op.direction.startsWith('outward');
    const hingeGroup = new THREE.Group();
    hingeGroup.position.set(hingeLeft ? -leafW * 0.5 : leafW * 0.5, 0.02, 0);
    const leafOffsetX = hingeLeft ? leafW * 0.5 : -leafW * 0.5;
    leaf.position.set(leafOffsetX, leafH * 0.5, 0);

    // Subtle inset panel molding for crisp interior read
    const panel = new THREE.Mesh(
      makeWorldBox(leafW * 0.72, leafH * 0.36, 0.068, 1.2),
      frameMat,
    );
    panel.position.set(leafOffsetX, leafH * 0.68, 0);
    const panelLow = new THREE.Mesh(
      makeWorldBox(leafW * 0.72, leafH * 0.28, 0.068, 1.2),
      frameMat,
    );
    panelLow.position.set(leafOffsetX, leafH * 0.24, 0);

    const handleX = hingeLeft ? leafW - 0.1 : -(leafW - 0.1);
    const handleOut = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.032, 0.06), brassMat);
    handleOut.position.set(handleX, 1.0, 0.055);
    const handleIn = new THREE.Mesh(new THREE.BoxGeometry(0.11, 0.032, 0.06), brassMat);
    handleIn.position.set(handleX, 1.0, -0.055);
    hingeGroup.add(leaf, panel, panelLow, handleOut, handleIn);
    // Right-hand rule around +Y: R_y(theta) * (x, 0, 0) = (x*cos, 0, -x*sin)
    // Align swing direction with the wall's actual outward normal (extSign)
    const extSign = resolveExteriorNormalSign(wall, op, floorRooms);
    hingeGroup.rotation.y = (hingeLeft ? 1 : -1) * extSign * (swingOut ? -0.28 : 0.26);
    g.add(hingeGroup);

    const isMainEntry =
      wall.isExternal &&
      Boolean(op.isEntrance || op.type === 'gate' || /\b(main|entry|entrance|front)\b/i.test(op.label ?? ''));
    if (isMainEntry && !isCoveredOutside) {
      // Probe local +Z vs -Z normal in world space so canopy ALWAYS projects outdoors
      const dirSign = resolveExteriorNormalSign(wall, op, floorRooms);

      const canopy = new THREE.Mesh(makeWorldBox(w + 0.9, 0.1, 0.95, 2.0), concreteMat);
      canopy.position.set(0, h + 0.12, dirSign * 0.42);
      canopy.castShadow = true;
      g.add(canopy);
      const downGlow = getSharedMaterial(
        'entry-canopy-glow',
        () => new THREE.MeshStandardMaterial({ color: '#ffeaC2', emissive: '#f5be60', emissiveIntensity: 1.6 }),
      );
      const disc = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.08, 0.02, 12), downGlow);
      disc.position.set(0, h + 0.06, dirSign * 0.42);
      g.add(disc);
    }
  }

  const len = wallLength(wall);
  const clampedOffset = clampOpeningOffset(len, op.width, op.offsetAlongWall);
  const ang = wallAngle(wall);
  const ux = Math.cos(ang);
  const uz = Math.sin(ang);
  g.position.set(
    wall.start.x + ux * clampedOffset,
    op.sillHeight,
    wall.start.z + uz * clampedOffset,
  );
  g.rotation.y = -ang;
  return g;
}

function buildStaircaseAssembly(
  st: Staircase,
  floorHeight: number,
  slabThickness: number,
  customMaterials: MaterialSpec[],
  maxAnisotropy: number,
  isSoftwareGl: boolean,
): THREE.Group {
  const g = new THREE.Group();
  const styleLabel =
    st.style === 'straight'
      ? 'Straight Staircase'
      : st.style === 'l_shaped'
        ? 'L-Shaped Staircase'
        : st.style === 'u_shaped'
          ? 'U-Shaped Staircase'
          : 'Dog-Leg Staircase';
  g.userData = {
    kind: 'staircase',
    floorId: st.floorId,
    label: styleLabel,
  };

  const stepSpec = findMaterial(st.materialId, customMaterials);
  const stepMat = getThreeMaterial(stepSpec, maxAnisotropy, isSoftwareGl);
  const railMat = getThreeMaterial(findMaterial(st.railingMaterialId, customMaterials), maxAnisotropy, isSoftwareGl);
  const glassMat = getThreeMaterial(findMaterial('mat-glass-clear', customMaterials), maxAnisotropy, isSoftwareGl);
  const tileM = getMaterialTileMeters(stepSpec);

  const totalRise = floorHeight + slabThickness;
  const riser = totalRise / Math.max(1, st.stepsCount);
  const railHeight = 0.86;

  if (st.style === 'straight') {
    const tread = Math.max(0.2, Math.min(st.treadDepth, st.length / Math.max(1, st.stepsCount)));
    for (let i = 0; i < st.stepsCount; i++) {
      const h = (i + 1) * riser;
      const step = new THREE.Mesh(makeWorldBox(st.width, riser, tread + 0.025, tileM), stepMat);
      step.position.set(st.width * 0.5, h - riser * 0.5, tread * 0.5 + i * tread);
      step.castShadow = true;
      step.receiveShadow = true;
      g.add(step);
    }
    const spanLen = Math.max(0.2, st.stepsCount * tread);
    const pitch = Math.atan2(totalRise, spanLen);
    for (const rx of [0.04, st.width - 0.04]) {
      const rail = new THREE.Mesh(makeWorldBox(0.05, 0.05, Math.hypot(spanLen, totalRise), 1.5), railMat);
      rail.position.set(rx, totalRise * 0.5 + railHeight, spanLen * 0.5);
      rail.rotation.x = -pitch;
      g.add(rail);
      const glass = new THREE.Mesh(new THREE.BoxGeometry(0.022, railHeight * 0.78, spanLen), glassMat);
      glass.position.set(rx, totalRise * 0.5 + railHeight * 0.42, spanLen * 0.5);
      glass.rotation.x = -pitch;
      g.add(glass);
    }
  } else if (st.style === 'l_shaped') {
    const firstSteps = Math.floor(st.stepsCount * 0.5);
    const remSteps = st.stepsCount - firstSteps;
    const flightW = Math.max(0.75, Math.min(st.width * 0.48, st.length * 0.42));
    const landingSize = flightW;
    const tread1 = Math.max(0.2, (st.length - landingSize) / Math.max(1, firstSteps));
    const tread2 = Math.max(0.2, (st.width - landingSize) / Math.max(1, remSteps));

    for (let i = 0; i < firstSteps; i++) {
      const h = (i + 1) * riser;
      const step = new THREE.Mesh(makeWorldBox(flightW, riser, tread1 + 0.02, tileM), stepMat);
      step.position.set(flightW * 0.5, h - riser * 0.5, tread1 * 0.5 + i * tread1);
      step.castShadow = true;
      step.receiveShadow = true;
      g.add(step);
    }
    const midY = firstSteps * riser;
    const landing = new THREE.Mesh(makeWorldBox(landingSize, 0.16, landingSize, tileM), stepMat);
    landing.position.set(flightW * 0.5, midY - 0.08, st.length - landingSize * 0.5);
    landing.castShadow = true;
    landing.receiveShadow = true;
    g.add(landing);

    for (let i = 0; i < remSteps; i++) {
      const h = midY + (i + 1) * riser;
      const step = new THREE.Mesh(makeWorldBox(tread2 + 0.02, riser, flightW, tileM), stepMat);
      step.position.set(flightW + tread2 * 0.5 + i * tread2, h - riser * 0.5, st.length - flightW * 0.5);
      step.castShadow = true;
      step.receiveShadow = true;
      g.add(step);
    }
    const span1 = Math.max(0.2, firstSteps * tread1);
    const rail1 = new THREE.Mesh(makeWorldBox(0.05, 0.05, Math.hypot(span1, midY), 1.5), railMat);
    rail1.position.set(flightW - 0.04, midY * 0.5 + railHeight, span1 * 0.5);
    rail1.rotation.x = -Math.atan2(midY, span1);
    g.add(rail1);

    const span2 = Math.max(0.2, remSteps * tread2);
    const rise2 = totalRise - midY;
    const rail2 = new THREE.Mesh(makeWorldBox(Math.hypot(span2, rise2), 0.05, 0.05, 1.5), railMat);
    rail2.position.set(flightW + span2 * 0.5, midY + rise2 * 0.5 + railHeight, st.length - flightW + 0.04);
    rail2.rotation.z = Math.atan2(rise2, span2);
    g.add(rail2);
  } else {
    // dog_leg or u_shaped (u_shaped uses wider open central well)
    const halfSteps = Math.max(1, Math.floor(st.stepsCount / 2));
    const remSteps = Math.max(1, st.stepsCount - halfSteps);
    const flightW = st.style === 'u_shaped' ? st.width * 0.36 : st.width * 0.44;
    const landingD = Math.min(0.9, Math.max(0.72, st.length * 0.3));
    const availRun = Math.max(0.4, st.length - landingD);
    const maxFlightSteps = Math.max(halfSteps, remSteps);
    const tread = Math.max(0.18, Math.min(st.treadDepth, availRun / maxFlightSteps));
    const span1 = halfSteps * tread;
    const span2 = remSteps * tread;
    // Anchor both flights directly against the front edge of the landing (st.length - landingD)
    const flight1StartZ = Math.max(0, availRun - span1);
    const landingFrontZ = st.length - landingD;

    for (let i = 0; i < halfSteps; i++) {
      const h = (i + 1) * riser;
      const step = new THREE.Mesh(makeWorldBox(flightW, riser, tread + 0.02, tileM), stepMat);
      step.position.set(flightW * 0.5, h - riser * 0.5, flight1StartZ + tread * 0.5 + i * tread);
      step.castShadow = true;
      step.receiveShadow = true;
      g.add(step);
    }

    const midY = halfSteps * riser;
    const landing = new THREE.Mesh(makeWorldBox(st.width, 0.16, landingD, tileM), stepMat);
    landing.position.set(st.width * 0.5, midY - 0.08, landingFrontZ + landingD * 0.5);
    landing.castShadow = true;
    landing.receiveShadow = true;
    g.add(landing);

    for (let i = 0; i < remSteps; i++) {
      const h = midY + (i + 1) * riser;
      const step = new THREE.Mesh(makeWorldBox(flightW, riser, tread + 0.02, tileM), stepMat);
      step.position.set(st.width - flightW * 0.5, h - riser * 0.5, landingFrontZ - tread * 0.5 - i * tread);
      step.castShadow = true;
      step.receiveShadow = true;
      g.add(step);
    }

    const rise2 = Math.max(0.1, totalRise - midY);
    const pitch1 = Math.atan2(midY, Math.max(0.2, span1));
    const pitch2 = Math.atan2(rise2, Math.max(0.2, span2));

    const handrail1 = new THREE.Mesh(makeWorldBox(0.055, 0.055, Math.hypot(span1, midY), 1.5), railMat);
    handrail1.position.set(flightW + 0.04, midY * 0.5 + railHeight, flight1StartZ + span1 * 0.5);
    handrail1.rotation.x = -pitch1;
    g.add(handrail1);

    const balustrade1 = new THREE.Mesh(new THREE.BoxGeometry(0.024, railHeight * 0.8, Math.max(0.2, span1)), glassMat);
    balustrade1.position.set(flightW + 0.04, midY * 0.5 + railHeight * 0.42, flight1StartZ + span1 * 0.5);
    balustrade1.rotation.x = -pitch1;
    g.add(balustrade1);

    const handrail2 = new THREE.Mesh(makeWorldBox(0.055, 0.055, Math.hypot(span2, rise2), 1.5), railMat);
    handrail2.position.set(st.width - flightW - 0.04, midY + rise2 * 0.5 + railHeight, landingFrontZ - span2 * 0.5);
    handrail2.rotation.x = pitch2;
    g.add(handrail2);

    const balustrade2 = new THREE.Mesh(new THREE.BoxGeometry(0.024, railHeight * 0.8, Math.max(0.2, span2)), glassMat);
    balustrade2.position.set(st.width - flightW - 0.04, midY + rise2 * 0.5 + railHeight * 0.42, landingFrontZ - span2 * 0.5);
    balustrade2.rotation.x = pitch2;
    g.add(balustrade2);
  }

  g.position.set(st.position.x, 0, st.position.z);
  g.rotation.y = st.rotation;
  return g;
}

function buildBalconyRailing(
  room: Room,
  floorRooms: Room[],
  building: CanonicalBuilding,
  customMaterials: MaterialSpec[],
  maxAnisotropy: number,
  isSoftwareGl: boolean,
): THREE.Group {
  const g = new THREE.Group();
  const railH = 1.05;
  const style = building.exterior.railingStyle;
  const metalMat = getThreeMaterial(findMaterial('mat-metal-bronze', customMaterials), maxAnisotropy, isSoftwareGl);
  const glassMat = getThreeMaterial(findMaterial('mat-glass-clear', customMaterials), maxAnisotropy, isSoftwareGl);
  const wallMat = getThreeMaterial(findMaterial(building.exterior.facadeMaterialId, customMaterials), maxAnisotropy, isSoftwareGl);

  const addSpan = (sx: number, sz: number, ex: number, ez: number) => {
    const len = Math.hypot(ex - sx, ez - sz);
    if (len < 0.2) return;
    const ang = Math.atan2(ez - sz, ex - sx);
    const span = new THREE.Group();
    span.position.set((sx + ex) * 0.5, 0, (sz + ez) * 0.5);
    span.rotation.y = -ang;

    if (style === 'solid_parapet') {
      const p = new THREE.Mesh(makeWorldBox(len, railH, 0.14, 2.2), wallMat);
      p.position.y = railH * 0.5;
      p.castShadow = true;
      span.add(p);
      const cap = new THREE.Mesh(makeWorldBox(len + 0.02, 0.055, 0.19, 1.5), metalMat);
      cap.position.y = railH + 0.02;
      span.add(cap);
    } else if (style === 'frameless_glass') {
      const pane = new THREE.Mesh(new THREE.BoxGeometry(len, railH - 0.08, 0.024), glassMat);
      pane.position.y = railH * 0.5;
      span.add(pane);
      const rail = new THREE.Mesh(makeWorldBox(len, 0.048, 0.062, 1.5), metalMat);
      rail.position.y = railH;
      span.add(rail);
      const posts = Math.max(2, Math.round(len / 1.8) + 1);
      for (let i = 0; i < posts; i++) {
        const px = -len * 0.5 + (i / (posts - 1)) * len;
        const post = new THREE.Mesh(makeWorldBox(0.045, railH, 0.045, 1.5), metalMat);
        post.position.set(px, railH * 0.5, 0);
        span.add(post);
      }
    } else {
      const railTop = new THREE.Mesh(makeWorldBox(len, 0.05, 0.06, 1.5), metalMat);
      railTop.position.y = railH;
      span.add(railTop);
      const railBot = new THREE.Mesh(makeWorldBox(len, 0.04, 0.05, 1.5), metalMat);
      railBot.position.y = 0.08;
      span.add(railBot);
      if (style === 'horizontal_louver') {
        for (let h = 0.25; h < railH - 0.08; h += 0.2) {
          const bar = new THREE.Mesh(makeWorldBox(len, 0.03, 0.04, 1.5), metalMat);
          bar.position.y = h;
          span.add(bar);
        }
      } else {
        const count = Math.max(3, Math.floor(len / 0.16));
        for (let i = 0; i <= count; i++) {
          const px = -len * 0.5 + (i / count) * len;
          const bar = new THREE.Mesh(makeWorldBox(0.025, railH - 0.08, 0.025, 1.5), metalMat);
          bar.position.set(px, railH * 0.5, 0);
          span.add(bar);
        }
      }
    }
    g.add(span);
  };

  // Only add railings on open exterior balcony edges (never blocking adjacent rooms or doors)
  const openEdges = getOpenBalconyEdges(room, floorRooms);
  openEdges.forEach((edge) => {
    addSpan(edge.start.x, edge.start.z, edge.end.x, edge.end.z);
  });
  return g;
}

export function buildCanonicalBuildingScene(
  building: CanonicalBuilding,
  customMaterials: MaterialSpec[],
  options: BuildSceneOptions,
): BuiltBuildingResult {
  const root = new THREE.Group();
  root.name = `building-${building.id}`;
  const floorGroups = new Map<string, THREE.Group>();
  const interactables: THREE.Object3D[] = [];

  const extFacadeSpec = findMaterial(building.exterior.facadeMaterialId, customMaterials);
  const accentCladSpec = findMaterial(building.exterior.accentCladdingMaterialId, customMaterials);
  const plinthSpec = findMaterial(building.exterior.plinthMaterialId, customMaterials);
  const concreteSpec = findMaterial('mat-concrete-arch', customMaterials);

  const extFacadeMat = getThreeMaterial(extFacadeSpec, options.maxAnisotropy, options.isSoftwareGl);
  const accentCladMat = getThreeMaterial(accentCladSpec, options.maxAnisotropy, options.isSoftwareGl);
  const plinthMat = getThreeMaterial(plinthSpec, options.maxAnisotropy, options.isSoftwareGl);
  const concreteMat = getThreeMaterial(concreteSpec, options.maxAnisotropy, options.isSoftwareGl);
  const bronzeMat = getThreeMaterial(
    findMaterial('mat-metal-bronze', customMaterials),
    options.maxAnisotropy,
    options.isSoftwareGl,
  );

  const extTileM = getMaterialTileMeters(extFacadeSpec);
  const accentTileM = getMaterialTileMeters(accentCladSpec);
  const plinthTileM = getMaterialTileMeters(plinthSpec);
  const concreteTileM = getMaterialTileMeters(concreteSpec);

  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  building.floors.forEach((f) => {
    f.rooms.forEach((r) =>
      r.boundary.forEach((p) => {
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minZ = Math.min(minZ, p.z);
        maxZ = Math.max(maxZ, p.z);
      }),
    );
  });
  if (!Number.isFinite(minX)) {
    minX = 0;
    maxX = 10;
    minZ = 0;
    maxZ = 10;
  }
  const centerX = (minX + maxX) * 0.5;
  const centerZ = (minZ + maxZ) * 0.5;
  const fpW = maxX - minX;
  const fpD = maxZ - minZ;

  // ---------------- SITE, LAWN, DRIVEWAY, BOUNDARY WALL, TREES (NO UNRELATED TOWERS) ----------------
  const siteGroup = new THREE.Group();
  siteGroup.name = 'site-context';

  const plotW = Math.max(fpW + 8, building.plotDimensions.width + 2);
  const plotD = Math.max(fpD + 10, building.plotDimensions.depth + 2);

  const outerGroundMat = getSharedMaterial(
    'site-outer-ground',
    () => new THREE.MeshStandardMaterial({ color: '#1b1f26', roughness: 0.96, metalness: 0 }),
  );
  const outerGround = new THREE.Mesh(new THREE.PlaneGeometry(160, 160), outerGroundMat);
  outerGround.rotation.x = -Math.PI / 2;
  outerGround.position.set(centerX, -0.26, centerZ);
  outerGround.receiveShadow = true;
  siteGroup.add(outerGround);

  const lawnMat = getSharedMaterial(
    'site-lawn',
    () =>
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        map: createLawnTexture(options.maxAnisotropy),
        roughness: 0.94,
        metalness: 0,
      }),
  );
  const plotPad = new THREE.Mesh(new THREE.BoxGeometry(plotW, 0.14, plotD), lawnMat);
  plotPad.position.set(centerX, -0.19, centerZ + 1.1);
  plotPad.receiveShadow = true;
  siteGroup.add(plotPad);

  // Soft radial contact shadow decal grounding the entire building plinth on the lawn
  const siteAoMat = getSharedMaterial(
    'site-building-contact-ao',
    () =>
      new THREE.MeshBasicMaterial({
        map: getGroundContactAoTexture(),
        transparent: true,
        depthWrite: false,
        opacity: 0.65,
      }),
  );
  const siteAo = new THREE.Mesh(new THREE.PlaneGeometry(fpW + 3.2, fpD + 3.2), siteAoMat);
  siteAo.rotation.x = -Math.PI / 2;
  siteAo.position.set(centerX, -0.115, centerZ);
  siteGroup.add(siteAo);

  // Derive ground-floor stepped/concave exterior footprint loops (never blindly rectangular AABB)
  const groundFloor = building.floors.find((f) => f.level === 0) ?? building.floors[0];
  const plinthLoops = computeFloorFootprintLoops(groundFloor, 0.27);
  const revealLoops = computeFloorFootprintLoops(groundFloor, 0.21);

  if (plinthLoops.outers.length > 0) {
    for (const outer of plinthLoops.outers) {
      const pGeo = buildPolygonSlabGeometry(
        outer,
        0.2,
        plinthTileM,
        plinthLoops.isOrthogonal ? plinthLoops.holes : undefined,
      );
      const pMesh = new THREE.Mesh(pGeo, plinthMat);
      pMesh.name = 'building-plinth';
      pMesh.position.y = -0.008;
      pMesh.receiveShadow = true;
      pMesh.castShadow = true;
      siteGroup.add(pMesh);
    }
    for (const outer of revealLoops.outers) {
      const rGeo = buildPolygonSlabGeometry(
        outer,
        0.06,
        1.5,
        revealLoops.isOrthogonal ? revealLoops.holes : undefined,
      );
      const rMesh = new THREE.Mesh(rGeo, bronzeMat);
      rMesh.name = 'building-plinth-reveal';
      rMesh.position.y = -0.205;
      siteGroup.add(rMesh);
    }
  } else {
    // Empty-room fallback only
    const plinth = new THREE.Mesh(makeWorldBox(fpW + 0.54, 0.2, fpD + 0.54, plinthTileM), plinthMat);
    plinth.name = 'building-plinth';
    plinth.position.set(centerX, -0.1, centerZ);
    plinth.receiveShadow = true;
    plinth.castShadow = true;
    siteGroup.add(plinth);
  }

  // Resolve actual ground-floor main entrance position & outward direction (shared with hero camera)
  const entInfo = resolvePrimaryEntranceInfo(building);
  const entryX = entInfo.x;
  const entryZ = entInfo.z;
  const entryDirX = entInfo.dirX;
  const entryDirZ = entInfo.dirZ;
  const entryAngle = Math.atan2(entryDirX, entryDirZ);
  const entryGroup = new THREE.Group();
  entryGroup.position.set(entryX, 0, entryZ);
  entryGroup.rotation.y = entryAngle;

  // Entry steps anchored directly to the real main door
  for (let s = 0; s < 2; s++) {
    const step = new THREE.Mesh(makeWorldBox(2.4, 0.1, 0.34, plinthTileM), plinthMat);
    step.position.set(0, -0.05 - s * 0.08, 0.38 + s * 0.32);
    step.receiveShadow = true;
    step.castShadow = true;
    entryGroup.add(step);
  }

  // Stone paved entry walkway aligned strictly to the real entrance door
  const entrySide: 'north' | 'south' | 'east' | 'west' =
    Math.abs(entryDirZ) >= Math.abs(entryDirX)
      ? entryDirZ >= 0 ? 'south' : 'north'
      : entryDirX >= 0 ? 'east' : 'west';

  const wallMinX = centerX - plotW * 0.5 + 0.1;
  const wallMaxX = centerX + plotW * 0.5 - 0.1;
  const wallMinZ = centerZ + 1.1 - plotD * 0.5 + 0.1;
  const wallMaxZ = centerZ + 1.1 + plotD * 0.5 - 0.1;

  // Distance from entrance outward to compound wall on its facing side
  const walkEndDist =
    entrySide === 'south'
      ? Math.max(2.2, wallMaxZ - entryZ)
      : entrySide === 'north'
        ? Math.max(2.2, entryZ - wallMinZ)
        : entrySide === 'east'
          ? Math.max(2.2, wallMaxX - entryX)
          : Math.max(2.2, entryX - wallMinX);

  const gateGaps: Record<'north' | 'south' | 'east' | 'west', Array<[number, number]>> = {
    north: [],
    south: [],
    east: [],
    west: [],
  };
  const walkwayRects: Array<{ minX: number; maxX: number; minZ: number; maxZ: number }> = [];

  if (building.exterior.showDriveway) {
    const walkLen = Math.max(1.8, walkEndDist - 0.6);
    const walk = new THREE.Mesh(makeWorldBox(2.2, 0.06, walkLen, plinthTileM), plinthMat);
    walk.position.set(0, -0.09, 0.5 + walkLen * 0.5);
    walk.receiveShadow = true;
    entryGroup.add(walk);

    // Reserve pedestrian gate gap aligned with the real entrance door
    if (entrySide === 'south' || entrySide === 'north') {
      gateGaps[entrySide].push([entryX - 1.25, entryX + 1.25]);
      walkwayRects.push({
        minX: entryX - 1.5,
        maxX: entryX + 1.5,
        minZ: entrySide === 'south' ? entryZ : entryZ - walkLen,
        maxZ: entrySide === 'south' ? entryZ + walkLen : entryZ,
      });
    } else {
      gateGaps[entrySide].push([entryZ - 1.25, entryZ + 1.25]);
      walkwayRects.push({
        minX: entrySide === 'east' ? entryX : entryX - walkLen,
        maxX: entrySide === 'east' ? entryX + walkLen : entryX,
        minZ: entryZ - 1.5,
        maxZ: entryZ + 1.5,
      });
    }

    // Anchor driveway strictly to an actual ground-floor parking/garage room (never against blank walls)
    const parkingRoom = groundFloor?.rooms.find((r) => r.type === 'parking');
    if (parkingRoom && parkingRoom.boundary.length >= 3) {
      const pb = computeRoomBounds(parkingRoom.boundary);
      // Determine parking bay's outward edge (farthest side from building center)
      const dSouth = maxZ - pb.maxZ;
      const dNorth = pb.minZ - minZ;
      const dEast = maxX - pb.maxX;
      const dWest = pb.minX - minX;
      const minDist = Math.min(dSouth, dNorth, dEast, dWest);
      const parkSide: 'north' | 'south' | 'east' | 'west' =
        minDist === dSouth ? 'south' : minDist === dNorth ? 'north' : minDist === dEast ? 'east' : 'west';

      if (parkSide === 'south' || parkSide === 'north') {
        const driveW = Math.min(4.0, Math.max(2.6, pb.width - 0.1));
        const edgeZ = parkSide === 'south' ? pb.maxZ : pb.minZ;
        const targetZ = parkSide === 'south' ? wallMaxZ : wallMinZ;
        const driveD = Math.max(2.0, Math.abs(targetZ - edgeZ));
        const driveCZ = (edgeZ + targetZ) * 0.5;
        const drive = new THREE.Mesh(makeWorldBox(driveW, 0.06, driveD, plinthTileM), plinthMat);
        drive.position.set(pb.centerX, -0.09, driveCZ);
        drive.receiveShadow = true;
        siteGroup.add(drive);
        gateGaps[parkSide].push([pb.centerX - driveW * 0.52, pb.centerX + driveW * 0.52]);
        walkwayRects.push({
          minX: pb.centerX - driveW * 0.55,
          maxX: pb.centerX + driveW * 0.55,
          minZ: Math.min(edgeZ, targetZ),
          maxZ: Math.max(edgeZ, targetZ),
        });
      } else {
        const driveD = Math.min(4.0, Math.max(2.6, pb.depth - 0.1));
        const edgeX = parkSide === 'east' ? pb.maxX : pb.minX;
        const targetX = parkSide === 'east' ? wallMaxX : wallMinX;
        const driveW = Math.max(2.0, Math.abs(targetX - edgeX));
        const driveCX = (edgeX + targetX) * 0.5;
        const drive = new THREE.Mesh(makeWorldBox(driveW, 0.06, driveD, plinthTileM), plinthMat);
        drive.position.set(driveCX, -0.09, pb.centerZ);
        drive.receiveShadow = true;
        siteGroup.add(drive);
        gateGaps[parkSide].push([pb.centerZ - driveD * 0.52, pb.centerZ + driveD * 0.52]);
        walkwayRects.push({
          minX: Math.min(edgeX, targetX),
          maxX: Math.max(edgeX, targetX),
          minZ: pb.centerZ - driveD * 0.55,
          maxZ: pb.centerZ + driveD * 0.55,
        });
      }
    }
  } else {
    // Even without driveway, ensure gate opening matches main entrance walkway
    if (entrySide === 'south' || entrySide === 'north') {
      gateGaps[entrySide].push([entryX - 1.25, entryX + 1.25]);
    } else {
      gateGaps[entrySide].push([entryZ - 1.25, entryZ + 1.25]);
    }
  }
  siteGroup.add(entryGroup);

  // Boundary compound wall with bronze coping trim & gate openings aligned strictly to real entrance/parking
  if (building.exterior.showBoundaryWall) {
    const bwH = 1.45;
    const bwT = 0.2;

    const addBw = (cx: number, cz: number, w: number, d: number, mat = extFacadeMat, tileM = extTileM) => {
      if (w < 0.15 || d < 0.15) return;
      const m = new THREE.Mesh(makeWorldBox(w, bwH, d, tileM), mat);
      m.position.set(cx, bwH * 0.5 - 0.16, cz);
      m.castShadow = true;
      m.receiveShadow = true;
      siteGroup.add(m);
      const cap = new THREE.Mesh(makeWorldBox(w + 0.04, 0.045, d + 0.04, 1.5), bronzeMat);
      cap.position.set(cx, bwH - 0.14, cz);
      siteGroup.add(cap);
    };

    const splitAxis = (minCoord: number, maxCoord: number, rawGaps: Array<[number, number]>): Array<[number, number]> => {
      const merged: Array<[number, number]> = [];
      const sorted = rawGaps
        .map(([a, b]) => [Math.max(minCoord, Math.min(a, b)), Math.min(maxCoord, Math.max(a, b))] as [number, number])
        .filter(([a, b]) => b - a > 0.2)
        .sort((p, q) => p[0] - q[0]);
      for (const g of sorted) {
        if (merged.length === 0 || g[0] > merged[merged.length - 1][1] + 0.25) {
          merged.push([...g]);
        } else {
          merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], g[1]);
        }
      }
      const segs: Array<[number, number]> = [];
      let cur = minCoord;
      for (const [g0, g1] of merged) {
        if (g0 - cur > 0.25) segs.push([cur, g0]);
        cur = g1;
      }
      if (maxCoord - cur > 0.25) segs.push([cur, maxCoord]);
      return segs;
    };

    const renderHorizontalBw = (side: 'north' | 'south', z: number) => {
      const segs = splitAxis(wallMinX, wallMaxX, gateGaps[side]);
      segs.forEach(([s0, s1]) => addBw((s0 + s1) * 0.5, z, s1 - s0, bwT));
      if (gateGaps[side].length > 0) {
        const pillars = new Set<number>();
        segs.forEach(([s0, s1]) => {
          if (s0 > wallMinX + 0.25) pillars.add(Number(s0.toFixed(2)));
          if (s1 < wallMaxX - 0.25) pillars.add(Number(s1.toFixed(2)));
        });
        pillars.forEach((px) => addBw(px, z, 0.44, 0.44, plinthMat, plinthTileM));
      }
    };

    const renderVerticalBw = (side: 'west' | 'east', x: number) => {
      const segs = splitAxis(wallMinZ, wallMaxZ, gateGaps[side]);
      segs.forEach(([s0, s1]) => addBw(x, (s0 + s1) * 0.5, bwT, s1 - s0));
      if (gateGaps[side].length > 0) {
        const pillars = new Set<number>();
        segs.forEach(([s0, s1]) => {
          if (s0 > wallMinZ + 0.25) pillars.add(Number(s0.toFixed(2)));
          if (s1 < wallMaxZ - 0.25) pillars.add(Number(s1.toFixed(2)));
        });
        pillars.forEach((pz) => addBw(x, pz, 0.44, 0.44, plinthMat, plinthTileM));
      }
    };

    renderHorizontalBw('north', wallMinZ);
    renderHorizontalBw('south', wallMaxZ);
    renderVerticalBw('west', wallMinX);
    renderVerticalBw('east', wallMaxX);
  }

  // Landscaping trees placed strictly outside roof/parapet overhangs and clear of walkways/driveways
  if (building.exterior.showLandscaping && building.exterior.treeDensity !== 'none') {
    const roofStylePre = building.exterior.roofStyle;
    const roofOverhangPre = roofStylePre === 'cantilever_overhang' || roofStylePre === 'pergola_terrace' ? 1.05 : 0.45;
    const clearMinX = minX - roofOverhangPre;
    const clearMaxX = maxX + roofOverhangPre;
    const clearMinZ = minZ - roofOverhangPre * 0.6;
    const clearMaxZ = maxZ + roofOverhangPre * 0.6;

    const candidates = [
      { x: wallMinX + 1.5, z: wallMinZ + 1.5, h: 4.8 },
      { x: wallMaxX - 1.5, z: wallMinZ + 1.5, h: 5.4 },
      { x: wallMinX + 1.5, z: wallMaxZ - 1.8, h: 4.6 },
      { x: wallMaxX - 1.5, z: wallMaxZ - 1.8, h: 4.4 },
      { x: wallMinX + 1.4, z: centerZ, h: 4.2 },
      { x: wallMaxX - 1.4, z: centerZ, h: 4.2 },
    ];
    const desiredCount =
      building.exterior.treeDensity === 'minimal'
        ? 2
        : building.exterior.treeDensity === 'moderate'
          ? 4
          : candidates.length;

    let placedTrees = 0;
    for (let idx = 0; idx < candidates.length && placedTrees < desiredCount; idx++) {
      const t = candidates[idx];
      const maxTreeH = t.h;
      const estCanopyR = Math.max(0.85, maxTreeH * 0.25);
      // Distance from tree trunk to building/roof overhang rectangle
      const dxRect = Math.max(clearMinX - t.x, 0, t.x - clearMaxX);
      const dzRect = Math.max(clearMinZ - t.z, 0, t.z - clearMaxZ);
      const distToRoof = Math.hypot(dxRect, dzRect);
      if (distToRoof < estCanopyR + 0.35) {
        // Scale down modestly if side yard fits a smaller ornamental tree; skip if still colliding
        const fitR = distToRoof - 0.35;
        if (fitR < 0.85) continue;
        const scaledH = Math.min(maxTreeH, fitR / 0.25);
        const hitsPath = walkwayRects.some(
          (wr) => t.x > wr.minX - fitR && t.x < wr.maxX + fitR && t.z > wr.minZ - fitR && t.z < wr.maxZ + fitR,
        );
        if (hitsPath) continue;
        const tree = buildArchitecturalTree(scaledH, idx + 1, options.maxAnisotropy, options.isSoftwareGl);
        tree.position.set(t.x, -0.12, t.z);
        tree.userData = { kind: 'tree', canopyRadius: fitR, height: scaledH };
        siteGroup.add(tree);
        placedTrees++;
        continue;
      }
      const hitsPath = walkwayRects.some(
        (wr) => t.x > wr.minX - estCanopyR && t.x < wr.maxX + estCanopyR && t.z > wr.minZ - estCanopyR && t.z < wr.maxZ + estCanopyR,
      );
      if (hitsPath) continue;
      const tree = buildArchitecturalTree(maxTreeH, idx + 1, options.maxAnisotropy, options.isSoftwareGl);
      tree.position.set(t.x, -0.12, t.z);
      tree.userData = { kind: 'tree', canopyRadius: estCanopyR, height: maxTreeH };
      siteGroup.add(tree);
      placedTrees++;
    }
  }

  // Outdoor warm bollard lights along walkway
  if (building.exterior.showOutdoorLighting) {
    const bollardGlow = getSharedMaterial(
      'site-bollard-glow',
      () =>
        new THREE.MeshStandardMaterial({
          color: '#ffdf9e',
          emissive: '#f5b855',
          emissiveIntensity: 1.5,
          roughness: 0.3,
        }),
    );
    const bollardOffsets = [
      { lx: -1.35, lz: 1.5 },
      { lx: 1.35, lz: 1.5 },
      { lx: -1.35, lz: 3.8 },
      { lx: 1.35, lz: 3.8 },
    ];
    bollardOffsets.forEach((p) => {
      const post = new THREE.Mesh(makeWorldBox(0.11, 0.58, 0.11, 1.2), bronzeMat);
      post.position.set(p.lx, 0.2, p.lz);
      entryGroup.add(post);
      const lens = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.12, 0.09), bollardGlow);
      lens.position.set(p.lx, 0.44, p.lz);
      entryGroup.add(lens);
    });
  }

  root.add(siteGroup);

  // ---------------- FLOORS ----------------
  const totalFloors = building.floors.length;

  building.floors.forEach((floor: Floor, floorIdx: number) => {
    const isVisible = !options.visibleFloorIds || options.visibleFloorIds.includes(floor.id);
    const fGroup = new THREE.Group();
    fGroup.name = `floor-${floor.id}`;
    fGroup.visible = isVisible;
    fGroup.userData = { floorId: floor.id, floorIdx, baseElevation: floor.elevation };
    const explodeOffset = floorIdx * options.explodedAmount * 2.8;
    fGroup.position.y = floor.elevation + explodeOffset;

    const lowerFloorStairs = floorIdx > 0 ? building.floors[floorIdx - 1].staircases : [];
    const lowerFloorHasStair = lowerFloorStairs.length > 0;

    // Exact polygon room floor slabs with automatic stairwell void cutouts from lower floor
    floor.rooms.forEach((room) => {
      if (room.boundary.length < 3) return;
      const b = computeRoomBounds(room.boundary);
      if (b.width <= 0.1 || b.depth <= 0.1) return;

      const matSpec = findMaterial(room.floorMaterialId, customMaterials);
      const mat = getThreeMaterial(matSpec, options.maxAnisotropy, options.isSoftwareGl);
      const tileM = getMaterialTileMeters(matSpec);

      if (room.type === 'staircase' && lowerFloorHasStair) {
        // Leave upper-floor stairwell bay physically open so lower stairs rise visibly through the cutout
        const stairBayGroup = new THREE.Group();
        stairBayGroup.name = `StairVoid_${room.name.replace(/[^a-zA-Z0-9]+/g, '_')}_${room.id}`;
        stairBayGroup.userData = {
          kind: 'room',
          roomId: room.id,
          floorId: floor.id,
          label: room.name,
          isStairVoid: true,
        };
        const edgeRim = new THREE.Mesh(makeWorldBox(b.width, 0.08, 0.24, tileM), concreteMat);
        edgeRim.position.set(b.centerX, -0.04, b.minZ + 0.12);
        edgeRim.receiveShadow = true;
        edgeRim.userData = { kind: 'stair_rim', roomId: room.id };
        stairBayGroup.add(edgeRim);

        // Glass safety guard along open walkable side derived from room bounds
        const glassMat = getThreeMaterial(findMaterial('mat-glass-clear', customMaterials), options.maxAnisotropy, options.isSoftwareGl);
        const guard = new THREE.Mesh(new THREE.BoxGeometry(0.025, 0.92, Math.max(0.6, b.depth * 0.48)), glassMat);
        guard.position.set(b.minX + 0.06, 0.46, b.maxZ - b.depth * 0.26);
        guard.userData = { kind: 'stair_guard', roomId: room.id };
        stairBayGroup.add(guard);
        fGroup.add(stairBayGroup);
      } else {
        // Automatically cut out any lower-floor staircase footprint overlapping this upper-floor slab
        const stairHoles: Point2D[][] = [];
        if (lowerFloorHasStair) {
          for (const lst of lowerFloorStairs) {
            const hole = clipStairHoleToPolygon(lst, room.boundary);
            if (hole) stairHoles.push(hole);
          }
        }
        const slabGeo = buildPolygonSlabGeometry(room.boundary, floor.slabThickness, tileM, stairHoles);
        const slab = new THREE.Mesh(slabGeo, mat);
        slab.name = `RoomSlab_${room.name.replace(/[^a-zA-Z0-9]+/g, '_')}_${room.id}`;
        slab.receiveShadow = true;
        slab.castShadow = floorIdx > 0;
        slab.userData = {
          kind: 'room',
          roomId: room.id,
          floorId: floor.id,
          label: room.name,
        };
        fGroup.add(slab);
        interactables.push(slab);
      }

      // Selection highlight rim tracing exact polygon perimeter
      if (options.selectedId && options.selectedId === room.id) {
        fGroup.add(buildPolygonOutline(room.boundary, 0.05, '#c9a25e'));
      }

      if (room.type === 'balcony') {
        fGroup.add(
          buildBalconyRailing(
            room,
            floor.rooms,
            building,
            customMaterials,
            options.maxAnisotropy,
            options.isSoftwareGl,
          ),
        );
      }

      if (
        options.showCeilings &&
        options.explodedAmount < 0.05 &&
        room.type !== 'balcony' &&
        room.type !== 'utility' &&
        room.type !== 'staircase'
      ) {
        const ceilSpec =
          room.type === 'verandah' || room.type === 'parking'
            ? accentCladSpec
            : findMaterial('mat-paint-warm-white', customMaterials);
        const ceilMat = getThreeMaterial(ceilSpec, options.maxAnisotropy, options.isSoftwareGl);
        const ceilHoles: Point2D[][] = [];
        if (lowerFloorHasStair) {
          for (const lst of lowerFloorStairs) {
            const hole = clipStairHoleToPolygon(lst, room.boundary);
            if (hole) ceilHoles.push(hole);
          }
        }
        const ceilGeo = buildPolygonSlabGeometry(room.boundary, 0.04, getMaterialTileMeters(ceilSpec), ceilHoles);
        const ceil = new THREE.Mesh(ceilGeo, ceilMat);
        ceil.name = `Ceiling_${room.name.replace(/[^a-zA-Z0-9]+/g, '_')}_${room.id}`;
        ceil.position.y = floor.height;
        fGroup.add(ceil);
      }

      if (options.showLabels) {
        const label = createLabelSprite(room.name, `${room.area.toFixed(1)} m²`);
        label.position.set(b.centerX, floor.height * 0.62, b.centerZ);
        fGroup.add(label);
      }
    });

    // Walls split cleanly around every opening with world-space UV tiling
    floor.walls.forEach((wall) => {
      const len = wallLength(wall);
      if (len < 0.05) return;
      const ang = wallAngle(wall);
      const ux = Math.cos(ang);
      const uz = Math.sin(ang);

      const wallSpec = wall.isExternal
        ? extFacadeSpec
        : findMaterial(wall.materialId, customMaterials);
      const wallMat = wall.isExternal
        ? extFacadeMat
        : getThreeMaterial(wallSpec, options.maxAnisotropy, options.isSoftwareGl);
      const wallTileM = getMaterialTileMeters(wallSpec);

      const { startExt, endExt } = computeWallEndpointExtensions(wall, floor.walls);
      const segments = computeWallSegments(wall, floor.openings);
      segments.forEach((seg) => {
        const extraStart = seg.startOffset <= 0.02 ? startExt : 0;
        const extraEnd = seg.endOffset >= len - 0.02 ? endExt : 0;
        const sOff = seg.startOffset - extraStart;
        const eOff = seg.endOffset + extraEnd;
        const segLen = eOff - sOff;
        const segH = seg.topY - seg.bottomY;
        if (segLen <= 0.01 || segH <= 0.01) return;
        const mid = (sOff + eOff) * 0.5;
        const mesh = new THREE.Mesh(
          makeWorldBox(segLen, segH, wall.thickness, wallTileM),
          wallMat,
        );
        mesh.name = `Wall_${wall.id}_${seg.startOffset.toFixed(1)}`;
        mesh.position.set(
          wall.start.x + ux * mid,
          seg.bottomY + segH * 0.5,
          wall.start.z + uz * mid,
        );
        mesh.rotation.y = -ang;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData = {
          kind: 'wall',
          wallId: wall.id,
          floorId: floor.id,
          label: wall.isExternal ? 'Exterior Wall' : 'Interior Partition',
        };
        fGroup.add(mesh);
        interactables.push(mesh);

        // Architectural cutaway section cap (toggled visible in AlteriaViewport only when
        // cutaway is active and localCutY strictly straddles [seg.bottomY, seg.topY]).
        // Ensures solid clean plan-cut tops on sliced walls with ZERO caps over doors/windows.
        const capMat = getSharedMaterial(
          'cutaway-wall-cap',
          () =>
            new THREE.MeshBasicMaterial({
              color: 0x262c36,
              polygonOffset: true,
              polygonOffsetFactor: -1,
              polygonOffsetUnits: -1,
            }),
        );
        const cap = new THREE.Mesh(new THREE.PlaneGeometry(segLen, wall.thickness + 0.004), capMat);
        cap.rotation.order = 'YXZ';
        cap.rotation.y = -ang;
        cap.rotation.x = -Math.PI / 2;
        cap.position.set(wall.start.x + ux * mid, seg.topY, wall.start.z + uz * mid);
        cap.visible = false;
        cap.name = `CutawayCap_${wall.id}_${seg.startOffset.toFixed(1)}`;
        cap.userData = {
          kind: 'cutaway_cap',
          wallId: wall.id,
          floorId: floor.id,
          bottomY: seg.bottomY,
          topY: seg.topY,
        };
        fGroup.add(cap);
      });

      if (options.selectedId && options.selectedId === wall.id) {
        const edge = new THREE.LineSegments(
          new THREE.EdgesGeometry(new THREE.BoxGeometry(len, wall.height, wall.thickness + 0.04)),
          new THREE.LineBasicMaterial({ color: '#c9a25e' }),
        );
        edge.position.set((wall.start.x + wall.end.x) * 0.5, wall.height * 0.5, (wall.start.z + wall.end.z) * 0.5);
        edge.rotation.y = -ang;
        fGroup.add(edge);
      }
    });

    // Openings with chajja sunshades, sills, frames & entry canopy (suppressed if already under a slab/verandah)
    const upperFloor = building.floors[floorIdx + 1];
    floor.openings.forEach((op) => {
      const parentWall = floor.walls.find((w) => w.id === op.wallId);
      if (!parentWall) return;
      let isCoveredOutside = false;
      if (parentWall.isExternal && (op.type === 'door' || op.type === 'gate')) {
        const ang = wallAngle(parentWall);
        const wLen = wallLength(parentWall);
        const clampedOff = clampOpeningOffset(wLen, op.width, op.offsetAlongWall);
        const sign = resolveExteriorNormalSign(parentWall, op, floor.rooms);
        const outPt = {
          x: parentWall.start.x + Math.cos(ang) * clampedOff - Math.sin(ang) * sign * 0.55,
          z: parentWall.start.z + Math.sin(ang) * clampedOff + Math.cos(ang) * sign * 0.55,
        };
        const underUpperSlab = Boolean(upperFloor?.rooms.some((r) => isPointInPolygon(outPt, r.boundary)));
        const intoCoveredRoom = floor.rooms.some(
          (r) => (r.type === 'verandah' || r.type === 'parking') && isPointInPolygon(outPt, r.boundary),
        );
        isCoveredOutside = underUpperSlab || intoCoveredRoom;
      }
      const opGroup = buildOpeningAssembly(
        op,
        parentWall,
        customMaterials,
        building.exterior.windowStyle,
        options.maxAnisotropy,
        options.isSoftwareGl,
        floor.rooms,
        isCoveredOutside,
      );
      opGroup.name = `Opening_${op.type}_${op.id}`;
      fGroup.add(opGroup);
      interactables.push(opGroup);
    });

    // Structural RCC columns (preserve explicit columns; integrate inferred columns flush into walls)
    floor.columns.forEach((col) => {
      const spec = resolveColumnRenderSpec(col, floor);
      if (!spec.render) return;
      const isSlate = col.materialId === 'mat-stone-slate';
      const colMat = spec.useFacadeMaterial ? extFacadeMat : isSlate ? plinthMat : concreteMat;
      const colTileM = spec.useFacadeMaterial ? extTileM : isSlate ? plinthTileM : concreteTileM;
      const mesh = new THREE.Mesh(
        makeWorldBox(spec.width, col.height, spec.depth, colTileM),
        colMat,
      );
      mesh.name = `Column_${col.id}`;
      mesh.position.set(col.position.x, col.height * 0.5, col.position.z);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData = {
        kind: 'column',
        columnId: col.id,
        floorId: floor.id,
        source: col.source,
      };
      fGroup.add(mesh);

      const capMat = getSharedMaterial(
        'cutaway-wall-cap',
        () =>
          new THREE.MeshBasicMaterial({
            color: 0x262c36,
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -1,
          }),
      );
      const colCap = new THREE.Mesh(new THREE.PlaneGeometry(spec.width + 0.004, spec.depth + 0.004), capMat);
      colCap.rotation.x = -Math.PI / 2;
      colCap.position.set(col.position.x, col.height, col.position.z);
      colCap.visible = false;
      colCap.name = `CutawayCap_${col.id}`;
      colCap.userData = {
        kind: 'cutaway_cap',
        columnId: col.id,
        floorId: floor.id,
        bottomY: 0,
        topY: col.height,
      };
      fGroup.add(colCap);
    });

    // Helper to avoid placing decorative louvers or sconces over doors/windows
    const frontWallBlocks = (x: number, z: number): boolean =>
      floor.openings.some((op) => {
        const w = floor.walls.find((wl) => wl.id === op.wallId);
        if (!w || !w.isExternal) return false;
        const ang = wallAngle(w);
        const cx = w.start.x + Math.cos(ang) * op.offsetAlongWall;
        const cz = w.start.z + Math.sin(ang) * op.offsetAlongWall;
        return Math.abs(x - cx) < op.width * 0.65 + 0.12 && Math.abs(z - cz) < 0.85;
      });

    // Architectural teak louver accent screens anchored to the frontmost enclosed exterior wall (never balconies)
    if (building.exterior.showLouvers && floorIdx === 1) {
      const frontEnclosedWalls = floor.walls.filter((w) => {
        if (!w.isExternal || wallLength(w) < 1.0) return false;
        const ang = wallAngle(w);
        if (Math.abs(Math.sin(ang)) > 0.35) return false; // horizontal facade wall only
        const mx = (w.start.x + w.end.x) * 0.5;
        const mz = (w.start.z + w.end.z) * 0.5;
        // Must touch an enclosed room on its interior side (not just open balcony/verandah)
        const probeN = { x: mx, z: mz - 0.45 };
        return floor.rooms.some((r) => r.type !== 'balcony' && r.type !== 'verandah' && isPointInPolygon(probeN, r.boundary));
      });
      const targetZ = frontEnclosedWalls.length > 0
        ? Math.max(...frontEnclosedWalls.map((w) => (w.start.z + w.end.z) * 0.5))
        : null;
      if (targetZ !== null) {
        const louverWalls = frontEnclosedWalls.filter((w) => Math.abs((w.start.z + w.end.z) * 0.5 - targetZ) < 0.25);
        for (const lw of louverWalls) {
          const wMinX = Math.min(lw.start.x, lw.end.x);
          const wMaxX = Math.max(lw.start.x, lw.end.x);
          const candidates = [wMinX + 0.22, wMinX + 0.38, wMaxX - 0.38, wMaxX - 0.22];
          for (const lx of candidates) {
            if (lx <= wMinX + 0.1 || lx >= wMaxX - 0.1) continue;
            if (frontWallBlocks(lx, targetZ)) continue;
            const fin = new THREE.Mesh(makeWorldBox(0.06, floor.height, 0.18, accentTileM), accentCladMat);
            fin.position.set(lx, floor.height * 0.5, targetZ + lw.thickness * 0.5 + 0.05);
            fin.castShadow = true;
            fGroup.add(fin);
          }
        }
      }
    }

    // Snap exterior wall sconces directly onto actual solid ground-floor exterior wall segments
    if (building.exterior.showOutdoorLighting && floorIdx === 0) {
      const sconceGlow = getSharedMaterial(
        'facade-sconce-glow',
        () => new THREE.MeshStandardMaterial({ color: '#ffe8bf', emissive: '#f5b855', emissiveIntensity: 1.5 }),
      );
      const placedSconces: Point2D[] = [];
      for (const w of floor.walls) {
        if (!w.isExternal) continue;
        const wLen = wallLength(w);
        if (wLen < 2.2) continue;
        const ang = wallAngle(w);
        const ux = Math.cos(ang);
        const uz = Math.sin(ang);
        const sign = resolveExteriorNormalSign(w, { offsetAlongWall: wLen * 0.5, width: 0.2 }, floor.rooms);
        const nx = -uz * sign;
        const nz = ux * sign;
        const wallOps = floor.openings.filter((o) => o.wallId === w.id);
        for (const frac of [0.22, 0.78]) {
          const dist = wLen * frac;
          if (wallOps.some((o) => Math.abs(dist - o.offsetAlongWall) < o.width * 0.5 + 0.45)) continue;
          const sx = w.start.x + ux * dist + nx * (w.thickness * 0.5 + 0.06);
          const sz = w.start.z + uz * dist + nz * (w.thickness * 0.5 + 0.06);
          if (placedSconces.some((p) => Math.hypot(p.x - sx, p.z - sz) < 2.4)) continue;
          // Skip sconces inside an enclosed/covered room pocket
          if (floor.rooms.some((r) => isPointInPolygon({ x: sx + nx * 0.15, z: sz + nz * 0.15 }, r.boundary))) continue;
          const body = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.26, 0.1), bronzeMat);
          body.position.set(sx, 2.05, sz);
          body.rotation.y = -ang;
          fGroup.add(body);
          const cap = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.04, 0.08), sconceGlow);
          cap.position.set(sx, 1.9, sz);
          cap.rotation.y = -ang;
          fGroup.add(cap);
          placedSconces.push({ x: sx, z: sz });
          if (placedSconces.length >= 6) break;
        }
        if (placedSconces.length >= 6) break;
      }
    }

    // Dog-leg staircase core
    floor.staircases.forEach((st) => {
      if (floorIdx < totalFloors - 1 || totalFloors === 1) {
        const stairNode = buildStaircaseAssembly(
          st,
          floor.height,
          floor.slabThickness,
          customMaterials,
          options.maxAnisotropy,
          options.isSoftwareGl,
        );
        stairNode.name = `Staircase_${st.id}`;
        fGroup.add(stairNode);
      }
    });

    // Hollow perimeter cornice & slab fascia beams around upper-floor union bounds (keeps stairwell voids physically open!)
    if (floorIdx > 0 && floor.rooms.length > 0) {
      let uMinX = Infinity;
      let uMaxX = -Infinity;
      let uMinZ = Infinity;
      let uMaxZ = -Infinity;
      floor.rooms.forEach((r) =>
        r.boundary.forEach((p) => {
          uMinX = Math.min(uMinX, p.x);
          uMaxX = Math.max(uMaxX, p.x);
          uMinZ = Math.min(uMinZ, p.z);
          uMaxZ = Math.max(uMaxZ, p.z);
        }),
      );
      if (Number.isFinite(uMinX)) {
        const uw = uMaxX - uMinX + 0.34;
        const ud = uMaxZ - uMinZ + 0.34;
        const ucx = (uMinX + uMaxX) * 0.5;
        const ucz = (uMinZ + uMaxZ) * 0.5;
        const beamW = 0.24;
        const addFasciaRing = (w: number, d: number, h: number, y: number, trimMat: THREE.Material, tileM: number, tag: string) => {
          const zBand = makeWorldBox(w, h, beamW, tileM);
          const north = new THREE.Mesh(zBand, trimMat);
          north.position.set(ucx, y, ucz - d * 0.5 + beamW * 0.5);
          north.castShadow = true;
          north.receiveShadow = true;
          north.userData = { kind: tag, floorId: floor.id };
          const south = new THREE.Mesh(makeWorldBox(w, h, beamW, tileM), trimMat);
          south.position.set(ucx, y, ucz + d * 0.5 - beamW * 0.5);
          south.castShadow = true;
          south.receiveShadow = true;
          south.userData = { kind: tag, floorId: floor.id };
          const sideLen = Math.max(0.1, d - beamW * 2);
          const west = new THREE.Mesh(makeWorldBox(beamW, h, sideLen, tileM), trimMat);
          west.position.set(ucx - w * 0.5 + beamW * 0.5, y, ucz);
          west.castShadow = true;
          west.receiveShadow = true;
          west.userData = { kind: tag, floorId: floor.id };
          const east = new THREE.Mesh(makeWorldBox(beamW, h, sideLen, tileM), trimMat);
          east.position.set(ucx + w * 0.5 - beamW * 0.5, y, ucz);
          east.castShadow = true;
          east.receiveShadow = true;
          east.userData = { kind: tag, floorId: floor.id };
          fGroup.add(north, south, west, east);
        };
        addFasciaRing(uw, ud, 0.22, -0.11, concreteMat, concreteTileM, 'fascia');
        addFasciaRing(uw + 0.04, ud + 0.04, 0.04, -0.22, bronzeMat, 1.5, 'fascia_trim');
      }
    }

    // Furniture (sculpted built-in + custom GLB/GLTF swap support)
    if (options.showFurniture) {
      floor.furniture.forEach((item) => {
        const hideOverheadCabinets =
          Boolean(item.hideOverheadCabinets) ||
          (item.category === 'kitchen_counter' && doesKitchenCounterOverlapWindow(item, floor));
        const fMesh = buildFurnitureGroup(
          item,
          customMaterials,
          options.maxAnisotropy,
          options.isSoftwareGl,
          options.onAsyncAssetReady,
          options.onAssetError,
          hideOverheadCabinets ? { hideOverheadCabinets: true } : undefined,
        );
        fGroup.add(fMesh);
        interactables.push(fMesh);
        if (options.selectedId && options.selectedId === item.id) {
          const box = new THREE.LineSegments(
            new THREE.EdgesGeometry(
              new THREE.BoxGeometry(item.dimensions.width + 0.08, item.dimensions.height + 0.08, item.dimensions.depth + 0.08),
            ),
            new THREE.LineBasicMaterial({ color: '#c9a25e' }),
          );
          box.position.set(0, item.dimensions.height * 0.5, 0);
          fMesh.add(box);
        }
      });
    }

    root.add(fGroup);
    floorGroups.set(floor.id, fGroup);
  });

  // ---------------- ROOF & FACADE CROWN ----------------
  const roofGroup = new THREE.Group();
  roofGroup.name = 'roof-assembly';
  const topFloor = building.floors[building.floors.length - 1];
  const roofBaseY = topFloor ? topFloor.elevation + topFloor.height : 3.2;
  roofGroup.userData = { baseElevation: roofBaseY, floorIdx: building.floors.length };
  roofGroup.position.y = roofBaseY + building.floors.length * options.explodedAmount * 2.8;
  roofGroup.visible =
    options.showRoof && (!options.visibleFloorIds || options.visibleFloorIds.length === building.floors.length);

  // Derive roof footprint from the top floor's actual room union bounds (never oversized all-floor AABB)
  let rMinX = Infinity;
  let rMaxX = -Infinity;
  let rMinZ = Infinity;
  let rMaxZ = -Infinity;
  topFloor?.rooms.forEach((r) => {
    r.boundary.forEach((p) => {
      rMinX = Math.min(rMinX, p.x);
      rMaxX = Math.max(rMaxX, p.x);
      rMinZ = Math.min(rMinZ, p.z);
      rMaxZ = Math.max(rMaxZ, p.z);
    });
  });
  if (!Number.isFinite(rMinX)) {
    rMinX = minX;
    rMaxX = maxX;
    rMinZ = minZ;
    rMaxZ = maxZ;
  }
  const rW = Math.max(1, rMaxX - rMinX);
  const rD = Math.max(1, rMaxZ - rMinZ);
  const rCenterX = (rMinX + rMaxX) * 0.5;
  const rCenterZ = (rMinZ + rMaxZ) * 0.5;

  const roofStyle = building.exterior.roofStyle;
  // Compact architectural overhang preserves stepped bays/recesses instead of bridging across notches
  const overhang = roofStyle === 'cantilever_overhang' || roofStyle === 'pergola_terrace' ? 0.42 : 0.32;
  const roofLoops = computeFloorFootprintLoops(topFloor, overhang);

  if (roofLoops.outers.length > 0) {
    roofLoops.outers.forEach((outer, idx) => {
      const slabGeo = buildPolygonSlabGeometry(
        outer,
        0.28,
        concreteTileM,
        roofLoops.isOrthogonal ? roofLoops.holes : undefined,
      );
      const slab = new THREE.Mesh(slabGeo, concreteMat);
      slab.name = `roof-slab-${idx}`;
      slab.position.y = 0.276;
      slab.castShadow = true;
      slab.receiveShadow = true;
      roofGroup.add(slab);
    });
  } else {
    const roofSlab = new THREE.Mesh(
      makeWorldBox(rW + overhang * 2, 0.28, rD + overhang * 2, concreteTileM),
      concreteMat,
    );
    roofSlab.position.set(rCenterX, 0.14, rCenterZ);
    roofSlab.castShadow = true;
    roofSlab.receiveShadow = true;
    roofGroup.add(roofSlab);
  }

  if (roofStyle === 'flat_parapet' || roofStyle === 'cantilever_overhang') {
    const pH = 0.72;
    const pT = 0.18;
    const addPerimeterParapet = (loop: Point2D[], isHole: boolean) => {
      const n = loop.length;
      if (n < 3) return;
      for (let i = 0; i < n; i++) {
        const a = loop[i];
        const b = loop[(i + 1) % n];
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const segLen = Math.hypot(dx, dz);
        if (segLen < 0.08) continue;
        const ang = Math.atan2(dz, dx);
        // Outward normal for CW outer loop is (dz, -dx); invert for CCW hole loop
        const sign = isHole ? -1 : 1;
        const nx = (dz / segLen) * sign;
        const nz = (-dx / segLen) * sign;
        const inset = isHole ? -pT * 0.5 : pT * 0.5;
        const prevA = loop[(i - 1 + n) % n];
        const nextB = loop[(i + 2) % n];
        const pDx = a.x - prevA.x;
        const pDz = a.z - prevA.z;
        const nDx = nextB.x - b.x;
        const nDz = nextB.z - b.z;
        // For CW outer loops in (x, +z), cross > 0 is convex corner (extend by pT/2); cross < 0 is concave (trim by pT/2)
        const startCross = (pDx * dz - pDz * dx) * sign;
        const endCross = (dx * nDz - dz * nDx) * sign;
        const startExt = startCross > 0.01 ? pT * 0.5 : startCross < -0.01 ? -pT * 0.5 : 0;
        const endExt = endCross > 0.01 ? pT * 0.5 : endCross < -0.01 ? -pT * 0.5 : 0;
        const ux = dx / segLen;
        const uz = dz / segLen;
        const extLen = Math.max(0.05, segLen + startExt + endExt);
        const shift = (endExt - startExt) * 0.5;
        const midX = (a.x + b.x) * 0.5 - nx * inset + ux * shift;
        const midZ = (a.z + b.z) * 0.5 - nz * inset + uz * shift;

        const parapet = new THREE.Mesh(makeWorldBox(extLen, pH, pT, extTileM), extFacadeMat);
        parapet.position.set(midX, 0.28 + pH * 0.5, midZ);
        parapet.rotation.y = -ang;
        parapet.castShadow = true;
        parapet.receiveShadow = true;
        roofGroup.add(parapet);

        const coping = new THREE.Mesh(makeWorldBox(extLen + 0.04, 0.065, pT + 0.06, 1.5), bronzeMat);
        coping.position.set(midX, 0.28 + pH + 0.03, midZ);
        coping.rotation.y = -ang;
        roofGroup.add(coping);
      }
    };

    if (roofLoops.isOrthogonal && roofLoops.outers.length > 0) {
      roofLoops.outers.forEach((loop) => addPerimeterParapet(loop, false));
      roofLoops.holes.forEach((hole) => addPerimeterParapet(hole, true));
    } else if (roofLoops.outers.length > 0) {
      // Non-orthogonal fallback follows exact room loops
      roofLoops.outers.forEach((loop) => addPerimeterParapet(loop, false));
    }

    const stairCore = topFloor?.staircases[0];

    // Only render a roof terrace deck when explicitly supported by architectural data
    // (top-floor roof-access stair or explicit terrace room) AND strictly inside roof footprint.
    if (shouldRenderRoofTerraceDeck(building, topFloor) && stairCore) {
      const sb = getStairWorldBounds(stairCore);
      const pad = 0.85;
      const deckW = Math.min(4.2, Math.max(2.0, sb.maxX - sb.minX + pad * 2));
      const deckD = Math.min(3.6, Math.max(2.0, sb.maxZ - sb.minZ + pad * 2));
      const deckX = (sb.minX + sb.maxX) * 0.5;
      const deckZ = sb.maxZ + deckD * 0.5 + 0.15;
      const deckInside =
        roofLoops.outers.length === 0 ||
        [
          { x: deckX - deckW * 0.5, z: deckZ - deckD * 0.5 },
          { x: deckX + deckW * 0.5, z: deckZ - deckD * 0.5 },
          { x: deckX + deckW * 0.5, z: deckZ + deckD * 0.5 },
          { x: deckX - deckW * 0.5, z: deckZ + deckD * 0.5 },
        ].every((pt) => roofLoops.outers.some((ol) => isPointInPolygon(pt, ol)));
      if (deckInside) {
        const deck = new THREE.Mesh(makeWorldBox(deckW, 0.04, deckD, accentTileM), accentCladMat);
        deck.position.set(deckX, 0.3, deckZ);
        deck.receiveShadow = true;
        deck.name = 'roof-terrace-deck';
        roofGroup.add(deck);
      }
    }

    if (stairCore) {
      const sb = getStairWorldBounds(stairCore);
      const mx = (sb.minX + sb.maxX) * 0.5;
      const mz = (sb.minZ + sb.maxZ) * 0.5;
      const mw = stairCore.width + 0.28;
      const md = stairCore.length + 0.28;
      const mh = 2.35;
      const mumtyGroup = new THREE.Group();
      mumtyGroup.name = 'roof-stair-mumty';
      mumtyGroup.position.set(mx, 0.28, mz);
      mumtyGroup.rotation.y = stairCore.rotation;

      const mumtyBody = new THREE.Mesh(makeWorldBox(mw, mh, md, extTileM), extFacadeMat);
      mumtyBody.position.set(0, mh * 0.5, 0);
      mumtyBody.castShadow = true;
      mumtyBody.receiveShadow = true;
      mumtyGroup.add(mumtyBody);

      const mumtyCap = new THREE.Mesh(makeWorldBox(mw + 0.55, 0.16, md + 0.55, concreteTileM), concreteMat);
      mumtyCap.position.set(0, mh + 0.08, 0);
      mumtyCap.castShadow = true;
      mumtyGroup.add(mumtyCap);

      const mumtyBand = new THREE.Mesh(makeWorldBox(mw + 0.04, 0.32, md + 0.04, accentTileM), accentCladMat);
      mumtyBand.position.set(0, mh - 0.16, 0);
      mumtyGroup.add(mumtyBand);

      const glassSlot = getThreeMaterial(
        findMaterial('mat-glass-clear', customMaterials),
        options.maxAnisotropy,
        options.isSoftwareGl,
      );
      const stairWinFrame = new THREE.Mesh(makeWorldBox(0.92, 1.5, 0.1, 1.5), bronzeMat);
      stairWinFrame.position.set(0, 1.15, md * 0.5 + 0.02);
      const stairWinGlass = new THREE.Mesh(new THREE.BoxGeometry(0.78, 1.36, 0.036), glassSlot);
      stairWinGlass.position.set(0, 1.15, md * 0.5 + 0.04);
      mumtyGroup.add(stairWinFrame, stairWinGlass);
      roofGroup.add(mumtyGroup);
    }
  } else if (roofStyle === 'pergola_terrace') {
    const beamCount = 9;
    const spanW = rW + 0.6;
    for (let i = 0; i < beamCount; i++) {
      const bx = rCenterX - spanW * 0.46 + (i / (beamCount - 1)) * (spanW * 0.92);
      const bz = rMaxZ - 1.1;
      if (
        roofLoops.outers.length > 0 &&
        !roofLoops.outers.some((ol) => isPointInPolygon({ x: bx, z: bz }, ol))
      ) {
        continue;
      }
      const beam = new THREE.Mesh(makeWorldBox(0.14, 0.26, rD * 0.42, accentTileM), accentCladMat);
      beam.position.set(bx, 0.42, bz);
      beam.castShadow = true;
      roofGroup.add(beam);
    }
  } else if (roofStyle === 'sloped_hip') {
    const cone = new THREE.Mesh(new THREE.ConeGeometry(Math.max(rW, rD) * 0.78, 2.6, 4), accentCladMat);
    cone.rotation.y = Math.PI / 4;
    cone.position.set(rCenterX, 1.55, rCenterZ);
    cone.castShadow = true;
    roofGroup.add(cone);
  }

  root.add(roofGroup);

  if (options.showDimensions) {
    const dimMat = getSharedMaterial('dim-line-gold', () => new THREE.LineBasicMaterial({ color: '#c9a25e' }));
    const ptsX = [new THREE.Vector3(minX, 0.12, maxZ + 0.8), new THREE.Vector3(maxX, 0.12, maxZ + 0.8)];
    root.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(ptsX), dimMat));
    const widthSprite = createLabelSprite(`${fpW.toFixed(2)} m`, 'Footprint Width');
    widthSprite.position.set(centerX, 0.45, maxZ + 0.9);
    widthSprite.scale.set(2.1, 0.52, 1);
    root.add(widthSprite);

    const ptsZ = [new THREE.Vector3(maxX + 0.8, 0.12, minZ), new THREE.Vector3(maxX + 0.8, 0.12, maxZ)];
    root.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(ptsZ), dimMat));
    const depthSprite = createLabelSprite(`${fpD.toFixed(2)} m`, 'Footprint Depth');
    depthSprite.position.set(maxX + 1.1, 0.45, centerZ);
    depthSprite.scale.set(2.1, 0.52, 1);
    root.add(depthSprite);
  }

  const totalHeight = roofBaseY + (options.showRoof ? 1.4 : 0.3);
  return {
    root,
    floorGroups,
    roofGroup,
    interactables,
    center: new THREE.Vector3(centerX, totalHeight * 0.42, centerZ),
    size: new THREE.Vector3(fpW, totalHeight, fpD),
  };
}
