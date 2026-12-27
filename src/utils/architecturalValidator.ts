import {
  ArchitecturalValidationReport,
  CanonicalBuilding,
  Floor,
  FurnitureItem,
  Point2D,
  Room,
  ValidationCategory,
  ValidationIssue,
  Wall,
} from '../types/architecture';
import {
  collinearOverlapLength,
  computePolygonArea,
  computeRoomBounds,
  computeRoomOverlapAreaApprox,
  distance2D,
  isPointInPolygon,
  pointToSegmentDistance,
  segmentsProperlyIntersect,
  wallLength,
} from './geometryMath';

function wallTouchesRoomBoundary(wall: Wall, room: Room, tol = 0.14): boolean {
  const b = room.boundary;
  if (b.length < 3) return false;
  const mid = {
    x: (wall.start.x + wall.end.x) * 0.5,
    z: (wall.start.z + wall.end.z) * 0.5,
  };
  for (let i = 0; i < b.length; i++) {
    const e1 = b[i];
    const e2 = b[(i + 1) % b.length];
    const overlap = collinearOverlapLength(wall.start, wall.end, e1, e2, tol);
    if (overlap >= 0.25) return true;
  }
  // Fallback check for short internal partition nibs touching polygon edges
  return (
    pointToSegmentDistance(wall.start, b[0], b[1]) <= tol &&
    isPointInPolygon(mid, b)
  );
}

/**
 * Deterministically enriches rooms with bounding dimensions, linked wall IDs,
 * opening IDs, connected room adjacency, and cross-floor staircase core links.
 */
export function enrichBuildingRelationships(building: CanonicalBuilding): CanonicalBuilding {
  const floors: Floor[] = building.floors.map((floor) => {
    const wallOpeningsMap = new Map<string, string[]>();
    for (const op of floor.openings) {
      const list = wallOpeningsMap.get(op.wallId) ?? [];
      list.push(op.id);
      wallOpeningsMap.set(op.wallId, list);
    }

    const updatedWalls = floor.walls.map((w) => ({
      ...w,
      openingIds: wallOpeningsMap.get(w.id) ?? [],
    }));

    const roomWallMap = new Map<string, string[]>();
    const roomOpeningMap = new Map<string, string[]>();

    const updatedRooms = floor.rooms.map((room) => {
      const bounds = computeRoomBounds(room.boundary);
      const area = Number(computePolygonArea(room.boundary).toFixed(2));
      const matchedWalls: string[] = [];
      const matchedOpenings = new Set<string>();

      for (const wall of updatedWalls) {
        if (wallTouchesRoomBoundary(wall, room)) {
          matchedWalls.push(wall.id);
          for (const opId of wall.openingIds) {
            matchedOpenings.add(opId);
          }
        }
      }

      roomWallMap.set(room.id, matchedWalls);
      roomOpeningMap.set(room.id, Array.from(matchedOpenings));

      return {
        ...room,
        area: area > 0 ? area : room.area,
        dimensions: {
          width: Number(bounds.width.toFixed(2)),
          depth: Number(bounds.depth.toFixed(2)),
        },
        wallIds: matchedWalls,
        openingIds: Array.from(matchedOpenings),
      };
    });

    // Derive connectedRooms whenever two rooms share a wall with a door/archway/sliding_door or open edge
    const roomsWithConnections = updatedRooms.map((room) => {
      const connected = new Set<string>();
      const myWalls = new Set(roomWallMap.get(room.id) ?? []);
      const myOpenings = new Set(roomOpeningMap.get(room.id) ?? []);

      for (const other of updatedRooms) {
        if (other.id === room.id) continue;
        const otherWalls = roomWallMap.get(other.id) ?? [];
        const sharesWall = otherWalls.some((wid) => myWalls.has(wid));
        if (sharesWall) {
          const otherOps = roomOpeningMap.get(other.id) ?? [];
          const hasPassage = otherOps.some((oid) => {
            if (!myOpenings.has(oid)) return false;
            const op = floor.openings.find((o) => o.id === oid);
            return op && (op.type === 'door' || op.type === 'sliding_door' || op.type === 'archway');
          });
          if (hasPassage) {
            connected.add(other.id);
          }
        } else {
          // Check directly abutting edges (open-plan boundary without dividing wall)
          for (let i = 0; i < room.boundary.length; i++) {
            const a1 = room.boundary[i];
            const a2 = room.boundary[(i + 1) % room.boundary.length];
            for (let j = 0; j < other.boundary.length; j++) {
              const b1 = other.boundary[j];
              const b2 = other.boundary[(j + 1) % other.boundary.length];
              if (collinearOverlapLength(a1, a2, b1, b2, 0.1) >= 0.75) {
                connected.add(other.id);
                break;
              }
            }
          }
        }
      }

      return {
        ...room,
        connectedRooms: Array.from(connected),
      };
    });

    return {
      ...floor,
      rooms: roomsWithConnections,
      walls: updatedWalls,
    };
  });

  // Link aligned staircase cores between consecutive floors
  const sortedByLevel = [...floors].sort((a, b) => a.level - b.level);
  for (let i = 0; i < sortedByLevel.length - 1; i++) {
    const lower = sortedByLevel[i];
    const upper = sortedByLevel[i + 1];
    for (const ls of lower.staircases) {
      const match = upper.staircases.find(
        (us) => distance2D(ls.position, us.position) <= 1.5,
      );
      if (match) {
        ls.alignedStairId = match.id;
        ls.targetFloorId = upper.id;
        match.alignedStairId = ls.id;
      }
    }
  }

  return {
    ...building,
    floors,
  };
}

function getFurnitureFootprintBox(item: FurnitureItem): { minX: number; maxX: number; minZ: number; maxZ: number } {
  const cos = Math.abs(Math.cos(item.rotation));
  const sin = Math.abs(Math.sin(item.rotation));
  const effW = item.dimensions.width * cos + item.dimensions.depth * sin;
  const effD = item.dimensions.width * sin + item.dimensions.depth * cos;
  return {
    minX: item.position.x - effW * 0.5,
    maxX: item.position.x + effW * 0.5,
    minZ: item.position.z - effD * 0.5,
    maxZ: item.position.z + effD * 0.5,
  };
}

function boxesOverlapArea(
  a: { minX: number; maxX: number; minZ: number; maxZ: number },
  b: { minX: number; maxX: number; minZ: number; maxZ: number },
): number {
  const ox = Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX));
  const oz = Math.max(0, Math.min(a.maxZ, b.maxZ) - Math.max(a.minZ, b.minZ));
  return ox * oz;
}

function floorFootprintBounds(floor: Floor): { minX: number; maxX: number; minZ: number; maxZ: number } | null {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const r of floor.rooms) {
    if (r.type === 'balcony' || r.type === 'utility' || r.type === 'verandah') continue;
    for (const p of r.boundary) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minZ = Math.min(minZ, p.z);
      maxZ = Math.max(maxZ, p.z);
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, maxX, minZ, maxZ };
}

/**
 * Runs deterministic architectural QA across all 10 validation categories without silently hiding defects.
 */
export function validateArchitecture(building: CanonicalBuilding): ArchitecturalValidationReport {
  const issues: ValidationIssue[] = [];
  let seq = 0;
  const push = (
    severity: ValidationIssue['severity'],
    category: ValidationCategory,
    message: string,
    suggestion: string,
    extra?: { floorId?: string; entityId?: string; entityLabel?: string },
  ) => {
    issues.push({
      id: `val-${++seq}`,
      severity,
      category,
      message,
      suggestion,
      ...extra,
    });
  };

  const sortedFloors = [...building.floors].sort((a, b) => a.level - b.level);

  for (const floor of sortedFloors) {
    // 1. Wall connectivity validation (check endpoints against other walls or columns)
    for (const wall of floor.walls) {
      const len = wallLength(wall);
      if (len < 0.08) {
        push(
          'warning',
          'connectivity',
          `${floor.name}: Wall ${wall.id} is unusually short (${len.toFixed(2)} m).`,
          'Merge or remove micro-segments created during plan tracing.',
          { floorId: floor.id, entityId: wall.id, entityLabel: wall.id },
        );
        continue;
      }

      const endpoints: Array<{ pt: Point2D; label: string }> = [
        { pt: wall.start, label: 'start' },
        { pt: wall.end, label: 'end' },
      ];
      for (const ep of endpoints) {
        const connectedToWall = floor.walls.some(
          (other) => other.id !== wall.id && pointToSegmentDistance(ep.pt, other.start, other.end) <= 0.14,
        );
        const connectedToCol = floor.columns.some((c) => distance2D(ep.pt, c.position) <= 0.25);
        if (!connectedToWall && !connectedToCol) {
          // Short intentional partition stubs near staircases/openings are warnings, not hard errors
          push(
            'warning',
            'connectivity',
            `${floor.name}: Wall ${wall.id} ${ep.label} (${ep.pt.x.toFixed(2)}, ${ep.pt.z.toFixed(2)}) is unconnected.`,
            'Verify whether this represents an intentional open doorway pier or needs snapping to an adjacent wall.',
            { floorId: floor.id, entityId: wall.id, entityLabel: wall.id },
          );
        }
      }
    }

    // 2. Duplicate wall detection & 3. Wall intersection detection
    for (let i = 0; i < floor.walls.length; i++) {
      for (let j = i + 1; j < floor.walls.length; j++) {
        const a = floor.walls[i];
        const b = floor.walls[j];
        const overlap = collinearOverlapLength(a.start, a.end, b.start, b.end, 0.09);
        if (overlap >= 0.35) {
          push(
            'error',
            'duplicate_wall',
            `${floor.name}: Walls ${a.id} and ${b.id} overlap collinearly by ${overlap.toFixed(2)} m.`,
            'Merge or delete the redundant wall segment so wall thickness and openings do not double-stack.',
            { floorId: floor.id, entityId: a.id, entityLabel: `${a.id} / ${b.id}` },
          );
        } else if (segmentsProperlyIntersect(a.start, a.end, b.start, b.end, 0.05)) {
          push(
            'warning',
            'intersection',
            `${floor.name}: Walls ${a.id} and ${b.id} cross through each other.`,
            'Split intersecting walls at their junction point to ensure clean corner topology and accurate room bounds.',
            { floorId: floor.id, entityId: a.id, entityLabel: `${a.id} × ${b.id}` },
          );
        }
      }
    }

    // 4. Room boundary validation & overlap detection
    for (const room of floor.rooms) {
      const area = computePolygonArea(room.boundary);
      if (room.boundary.length < 3 || area < 0.25) {
        push(
          'error',
          'room_boundary',
          `${floor.name}: Room "${room.name}" has an invalid or degenerate polygon (${area.toFixed(2)} m²).`,
          'Redefine at least 3 distinct perimeter vertices forming a closed area.',
          { floorId: floor.id, entityId: room.id, entityLabel: room.name },
        );
      }
      if (room.type === 'unclassified') {
        push(
          'info',
          'room_boundary',
          `${floor.name}: "${room.name}" is unclassified and needs manual room verification.`,
          'Open the room editor in AI Architect to assign its actual room type from the drawing.',
          { floorId: floor.id, entityId: room.id, entityLabel: room.name },
        );
      }
    }

    for (let i = 0; i < floor.rooms.length; i++) {
      for (let j = i + 1; j < floor.rooms.length; j++) {
        const rA = floor.rooms[i];
        const rB = floor.rooms[j];
        const ovArea = computeRoomOverlapAreaApprox(rA.boundary, rB.boundary);
        if (ovArea >= 0.45) {
          push(
            'error',
            'room_boundary',
            `${floor.name}: Rooms "${rA.name}" and "${rB.name}" overlap by ~${ovArea.toFixed(1)} m².`,
            'Trim the overlapping room polygon vertices so spaces share walls without overlapping slabs.',
            { floorId: floor.id, entityId: rA.id, entityLabel: `${rA.name} / ${rB.name}` },
          );
        }
      }
    }

    // 5. Door-to-wall alignment & 6. Window-to-wall alignment
    const opsByWall = new Map<string, typeof floor.openings>();
    for (const op of floor.openings) {
      const wall = floor.walls.find((w) => w.id === op.wallId);
      const isWindow = op.type === 'window' || op.type === 'vent';
      const category: ValidationCategory = isWindow ? 'window_alignment' : 'door_alignment';
      if (!wall) {
        push(
          'error',
          category,
          `${floor.name}: Opening "${op.label ?? op.id}" references missing wall "${op.wallId}".`,
          'Re-attach this opening to an existing host wall on the same floor.',
          { floorId: floor.id, entityId: op.id, entityLabel: op.label ?? op.id },
        );
        continue;
      }
      const list = opsByWall.get(wall.id) ?? [];
      list.push(op);
      opsByWall.set(wall.id, list);

      const len = wallLength(wall);
      if (op.offsetAlongWall - op.width * 0.5 < -0.02 || op.offsetAlongWall + op.width * 0.5 > len + 0.02) {
        push(
          'error',
          category,
          `${floor.name}: "${op.label ?? op.id}" extends beyond host wall ${wall.id} (${len.toFixed(2)} m).`,
          'Adjust opening offset or reduce width so jambs sit inside the host wall length.',
          { floorId: floor.id, entityId: op.id, entityLabel: op.label ?? op.id },
        );
      }
      if (op.sillHeight + op.height > wall.height + 0.02) {
        push(
          'error',
          category,
          `${floor.name}: "${op.label ?? op.id}" head height (${(op.sillHeight + op.height).toFixed(2)} m) exceeds wall height (${wall.height.toFixed(2)} m).`,
          'Reduce opening height/sill height or increase floor ceiling height.',
          { floorId: floor.id, entityId: op.id, entityLabel: op.label ?? op.id },
        );
      }
    }

    // Check overlapping openings hosted on the same wall
    opsByWall.forEach((list, wallId) => {
      const sorted = [...list].sort((a, b) => a.offsetAlongWall - b.offsetAlongWall);
      for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1];
        const curr = sorted[i];
        const prevEnd = prev.offsetAlongWall + prev.width * 0.5;
        const currStart = curr.offsetAlongWall - curr.width * 0.5;
        if (currStart < prevEnd - 0.02) {
          const category: ValidationCategory =
            curr.type === 'window' || curr.type === 'vent' ? 'window_alignment' : 'door_alignment';
          push(
            'error',
            category,
            `${floor.name}: Openings "${prev.label ?? prev.id}" and "${curr.label ?? curr.id}" overlap on wall ${wallId}.`,
            'Slide one opening along the wall to leave at least 0.10 m pier clearance.',
            { floorId: floor.id, entityId: curr.id, entityLabel: curr.label ?? curr.id },
          );
        }
      }
    });

    // 9. Structural column validation
    for (const col of floor.columns) {
      if (col.height < floor.height - 0.1 || col.width <= 0.08 || col.depth <= 0.08) {
        push(
          'warning',
          'structural',
          `${floor.name}: Column ${col.id} dimensions appear undersized (${col.width.toFixed(2)}×${col.depth.toFixed(2)}×${col.height.toFixed(2)} m).`,
          'Confirm structural column size and match floor clear height.',
          { floorId: floor.id, entityId: col.id, entityLabel: col.id },
        );
      }
    }

    // 10. Furniture collision, out-of-room, floating, & doorway clearance validation
    const solidFurniture = floor.furniture.filter(
      (it) => it.category !== 'rug' && it.category !== 'curtains',
    );
    for (const item of floor.furniture) {
      const room = floor.rooms.find((r) => r.id === item.roomId);
      if (!room) {
        push(
          'error',
          'furniture',
          `${floor.name}: "${item.name}" references missing room "${item.roomId}".`,
          'Assign this asset to a valid room or remove it.',
          { floorId: floor.id, entityId: item.id, entityLabel: item.name },
        );
        continue;
      }
      if ((item.elevationOffset ?? 0) < -0.02 || (item.elevationOffset ?? 0) > 1.8) {
        push(
          'warning',
          'furniture',
          `${floor.name}: "${item.name}" has unusual vertical offset (${(item.elevationOffset ?? 0).toFixed(2)} m).`,
          'Reset elevation offset to 0.00 m so floor-standing assets rest flush on the slab.',
          { floorId: floor.id, entityId: item.id, entityLabel: item.name },
        );
      }
      if (!isPointInPolygon(item.position, room.boundary)) {
        push(
          'warning',
          'furniture',
          `${floor.name}: "${item.name}" center sits outside room "${room.name}" polygon.`,
          'Nudge the item back inside the room boundary in 3D Studio or re-run Auto-Furnish.',
          { floorId: floor.id, entityId: item.id, entityLabel: item.name },
        );
      }
    }

    for (let i = 0; i < solidFurniture.length; i++) {
      for (let j = i + 1; j < solidFurniture.length; j++) {
        const a = solidFurniture[i];
        const b = solidFurniture[j];
        if (a.roomId !== b.roomId) continue;
        // Skip intentional nightstand-to-bed or desk/chair pairings that sit flush
        const area = boxesOverlapArea(getFurnitureFootprintBox(a), getFurnitureFootprintBox(b));
        if (area >= 0.08) {
          push(
            'error',
            'furniture',
            `${floor.name}: Furniture collision between "${a.name}" and "${b.name}" (~${area.toFixed(2)} m² overlap).`,
            'Reposition one of the items in 3D Studio or re-run Auto-Furnish for this room.',
            { floorId: floor.id, entityId: a.id, entityLabel: `${a.name} / ${b.name}` },
          );
        }
      }
    }
  }

  // 7. Staircase alignment between consecutive floors
  for (let i = 0; i < sortedFloors.length - 1; i++) {
    const lower = sortedFloors[i];
    const upper = sortedFloors[i + 1];
    if (lower.staircases.length === 0 && upper.staircases.length === 0) continue;
    if (lower.staircases.length === 0 || upper.staircases.length === 0) {
      push(
        'warning',
        'staircase_alignment',
        `Staircase core present on only one level between ${lower.name} and ${upper.name}.`,
        'Add or link a matching vertical stairwell opening on the adjacent floor.',
        { floorId: upper.id },
      );
      continue;
    }
    for (const ls of lower.staircases) {
      const closest = upper.staircases.reduce((best, curr) =>
        distance2D(ls.position, curr.position) < distance2D(ls.position, best.position) ? curr : best,
      );
      const delta = distance2D(ls.position, closest.position);
      const sizeDelta = Math.max(Math.abs(ls.width - closest.width), Math.abs(ls.length - closest.length));
      if (delta > 0.25) {
        push(
          'error',
          'staircase_alignment',
          `Staircase core misaligned by ${delta.toFixed(2)} m between ${lower.name} and ${upper.name}.`,
          'Align the X/Z anchor coordinates of both staircase cores so the stairwell rises cleanly.',
          { floorId: upper.id, entityId: closest.id, entityLabel: closest.id },
        );
      } else if (sizeDelta > 0.25) {
        push(
          'warning',
          'staircase_alignment',
          `Staircase footprint differs by ${sizeDelta.toFixed(2)} m between ${lower.name} and ${upper.name}.`,
          'Match width and length across floors to maintain uniform stairwell headroom.',
          { floorId: upper.id, entityId: closest.id, entityLabel: closest.id },
        );
      }
    }
  }

  // 8. Floor footprint consistency across levels
  for (let i = 0; i < sortedFloors.length - 1; i++) {
    const fA = floorFootprintBounds(sortedFloors[i]);
    const fB = floorFootprintBounds(sortedFloors[i + 1]);
    if (!fA || !fB) continue;
    const widthDiff = Math.abs((fB.maxX - fB.minX) - (fA.maxX - fA.minX));
    const depthDiff = Math.abs((fB.maxZ - fB.minZ) - (fA.maxZ - fA.minZ));
    if (widthDiff > 1.2 || depthDiff > 1.2) {
      push(
        'warning',
        'footprint',
        `${sortedFloors[i + 1].name} enclosed footprint differs from ${sortedFloors[i].name} (ΔW ${widthDiff.toFixed(2)} m, ΔD ${depthDiff.toFixed(2)} m).`,
        'Confirm whether upper-floor cantilevers or setbacks match the architectural drawing.',
        { floorId: sortedFloors[i + 1].id },
      );
    } else if (widthDiff > 0.25 || depthDiff > 0.25) {
      push(
        'info',
        'footprint',
        `${sortedFloors[i + 1].name} projects slightly beyond ${sortedFloors[i].name} (ΔW ${widthDiff.toFixed(2)} m, ΔD ${depthDiff.toFixed(2)} m).`,
        'Acceptable for architectural overhangs above verandahs or porticos; verify against structural beams.',
        { floorId: sortedFloors[i + 1].id },
      );
    }
  }

  if (!building.calibration.isCalibrated) {
    push(
      'info',
      'footprint',
      'Scale calibration not yet confirmed — dimensions shown are proportional estimates.',
      'Enter one known real-world measurement in AI Architect Scale Calibration to lock exact metric spans.',
    );
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const infoCount = issues.filter((i) => i.severity === 'info').length;

  return {
    timestamp: new Date().toISOString(),
    issues,
    errorCount,
    warningCount,
    infoCount,
    isValid: errorCount === 0,
  };
}
