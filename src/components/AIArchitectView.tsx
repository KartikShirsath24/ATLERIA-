import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  DoorOpen,
  FileText,
  Ruler,
  ScanSearch,
  Sparkles,
} from 'lucide-react';
import {
  AnalysisMode,
  Opening,
  Project,
  ProvenanceSource,
  Room,
  StudioRoute,
  Wall,
} from '../types/architecture';
import { analyzeFloorPlanWithStream, rebuildProjectGeometry } from '../utils/api';
import { enrichBuildingRelationships, validateArchitecture } from '../utils/architecturalValidator';
import { getRoomDoorClearanceOBBs, repairRoomLayout } from '../utils/autoFurnish';
import {
  applyScaleCalibration,
  computeRoomBounds,
  formatArea,
  obbOverlapSAT,
  pointToSegmentDistance,
  wallAngle,
  wallLength,
} from '../utils/geometryMath';
import { PROMPT_VERSION } from '../utils/validation';
import { FloorPlanMiniPreview } from './FloorPlanMiniPreview';

interface AIArchitectViewProps {
  project: Project;
  onUpdateProject: (p: Project, persist?: boolean) => void;
  onNavigate: (route: StudioRoute) => void;
}

const SOURCE_LABELS: Record<ProvenanceSource, string> = {
  detected: 'Directly detected',
  inferred: 'AI-inferred',
  confirmed: 'User-confirmed',
  unknown: 'Unknown',
};

function getPlanPreviewUrl(dataUrl?: string, uploadedAt?: string): string {
  if (!dataUrl) return '';
  if (dataUrl.startsWith('/api/uploads/')) {
    const stamp = encodeURIComponent(uploadedAt || 'latest');
    return `${dataUrl}${dataUrl.includes('?') ? '&' : '?'}v=${stamp}`;
  }
  return dataUrl;
}

export const AIArchitectView: React.FC<AIArchitectViewProps> = ({
  project,
  onUpdateProject,
  onNavigate,
}) => {
  const latestPlan = project.uploadedPlans[project.uploadedPlans.length - 1];
  const [selectedPlanId, setSelectedPlanId] = useState<string>(latestPlan?.id ?? '');
  const [floorIdx, setFloorIdx] = useState(0);
  const [provenanceFilter, setProvenanceFilter] = useState<ProvenanceSource | 'all'>('all');
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(
    project.building.floors[0]?.rooms[0]?.id ?? null,
  );
  const [refRoomId, setRefRoomId] = useState<string>(project.building.floors[0]?.rooms[0]?.id ?? '');
  const [targetLength, setTargetLength] = useState('4.0');
  const [refAxis, setRefAxis] = useState<'width' | 'depth'>('width');
  const [aiNotesPrompt, setAiNotesPrompt] = useState('');
  const [analysisMode, setAnalysisMode] = useState<AnalysisMode>('balanced');
  const [runningAi, setRunningAi] = useState(false);
  const [aiLiveStage, setAiLiveStage] = useState('');
  const [aiMessage, setAiMessage] = useState('');
  const [aiError, setAiError] = useState('');
  const [fallbackWarning, setFallbackWarning] = useState('');
  const [rebuildingGeo, setRebuildingGeo] = useState(false);
  const [showGateConfirm, setShowGateConfirm] = useState(false);
  const gateRef = useRef<HTMLDivElement | null>(null);
  const inFlightRef = useRef(false);

  useEffect(() => {
    const newest = project.uploadedPlans[project.uploadedPlans.length - 1];
    setSelectedPlanId(newest?.id ?? '');
    setFloorIdx(0);
    const firstRoomId = project.building.floors[0]?.rooms[0]?.id ?? null;
    setSelectedRoomId(firstRoomId);
    setRefRoomId(firstRoomId ?? '');
    setAiMessage('');
    setAiError('');
    setAiNotesPrompt('');
  }, [project.id, project.building.revisionId]);

  useEffect(() => {
    const exists = project.uploadedPlans.some((p) => p.id === selectedPlanId);
    if (!exists && project.uploadedPlans.length > 0) {
      setSelectedPlanId(project.uploadedPlans[project.uploadedPlans.length - 1].id);
    }
  }, [project.uploadedPlans, selectedPlanId]);

  const floor = project.building.floors[floorIdx] ?? project.building.floors[0];
  const activePlan =
    project.uploadedPlans.find((p) => p.id === selectedPlanId) ??
    project.uploadedPlans[project.uploadedPlans.length - 1];
  const allRooms = project.building.floors.flatMap((f) => f.rooms);

  const selectedRoom = floor?.rooms.find((r) => r.id === selectedRoomId) ?? null;

  const provenanceCounts = {
    detected: allRooms.filter((r) => r.source === 'detected').length,
    inferred: allRooms.filter((r) => r.source === 'inferred').length,
    confirmed: allRooms.filter((r) => r.source === 'confirmed').length,
    unknown: allRooms.filter((r) => r.source === 'unknown').length,
  };

  const validationReport = useMemo(
    () => validateArchitecture(project.building),
    [project.building],
  );

  const estimatedRoomsCount = useMemo(
    () =>
      allRooms.filter(
        (r) =>
          r.dimensionsEstimated ??
          !project.building.calibration.isCalibrated,
      ).length,
    [allRooms, project.building.calibration.isCalibrated],
  );

  const reviewDoors = useMemo(
    () =>
      project.building.floors.flatMap((f) =>
        f.openings
          .filter(
            (op) =>
              (op.type === 'door' || op.type === 'gate' || op.type === 'sliding_door') &&
              (op.reviewRequired || op.confidence < 0.65),
          )
          .map((op) => ({ floorId: f.id, floorName: f.name, opening: op })),
      ),
    [project.building.floors],
  );

  const wallTouchesRoom = (wall: Wall, room: Room): boolean => {
    const wLen = wallLength(wall);
    if (wLen < 0.05) return false;
    const wAng = wallAngle(wall);
    const wx = Math.cos(wAng);
    const wz = Math.sin(wAng);
    const b = room.boundary;
    for (let i = 0; i < b.length; i++) {
      const a = b[i];
      const c = b[(i + 1) % b.length];
      const eLen = Math.hypot(c.x - a.x, c.z - a.z);
      if (eLen < 0.05) continue;
      const ex = (c.x - a.x) / eLen;
      const ez = (c.z - a.z) / eLen;
      if (Math.abs(wx * ex + wz * ez) < 0.86) continue;
      // Check perpendicular distance of edge/wall overlap
      const d1 = pointToSegmentDistance(wall.start, a, c);
      const d2 = pointToSegmentDistance(wall.end, a, c);
      const d3 = pointToSegmentDistance(a, wall.start, wall.end);
      const d4 = pointToSegmentDistance(c, wall.start, wall.end);
      if (Math.min(d1, d2, d3, d4) > 0.32) continue;
      // Project both segments onto wall direction and require actual positive overlap >= 0.45m
      const proj = (p: { x: number; z: number }) => (p.x - wall.start.x) * wx + (p.z - wall.start.z) * wz;
      const pa = proj(a);
      const pc = proj(c);
      const lo = Math.max(0, Math.min(pa, pc));
      const hi = Math.min(wLen, Math.max(pa, pc));
      if (hi - lo >= 0.45) return true;
    }
    return false;
  };

  const quickFixOptions = useMemo(() => {
    if (!floor || !selectedRoom) {
      return { canAddEntrance: false, neighborDoors: [] as { room: Room; wall: Wall }[] };
    }
    const roomWalls = floor.walls.filter((w) => wallTouchesRoom(w, selectedRoom));
    const hasFreeExternalWall =
      floor.level === 0 &&
      roomWalls.some((w) => w.isExternal && wallLength(w) >= 1.15 && w.openingIds.length === 0);

    const neighborDoors: { room: Room; wall: Wall }[] = [];
    for (const w of roomWalls) {
      if (w.isExternal || wallLength(w) < 1.05 || w.openingIds.length > 0) continue;
      for (const other of floor.rooms) {
        if (other.id === selectedRoom.id) continue;
        if (!wallTouchesRoom(w, other)) continue;
        const alreadyConnected = floor.openings.some(
          (op) =>
            (op.type === 'door' || op.type === 'archway' || op.type === 'sliding_door') &&
            (op.connectsRooms?.includes(selectedRoom.id) && op.connectsRooms?.includes(other.id)),
        );
        if (!alreadyConnected && !neighborDoors.some((n) => n.room.id === other.id)) {
          neighborDoors.push({ room: other, wall: w });
        }
      }
    }
    return { canAddEntrance: hasFreeExternalWall, neighborDoors };
  }, [floor, selectedRoom]);

  const handleConfirmElement = (roomId: string) => {
    const nextFloors = project.building.floors.map((f) => ({
      ...f,
      rooms: f.rooms.map((r) =>
        r.id === roomId ? { ...r, source: 'confirmed' as ProvenanceSource, confidence: 1 } : r,
      ),
    }));
    onUpdateProject(
      {
        ...project,
        building: { ...project.building, floors: nextFloors },
      },
      true,
    );
  };

  const handleConfirmDoor = (targetFloorId: string, openingId: string) => {
    const nextFloors = project.building.floors.map((f) =>
      f.id !== targetFloorId
        ? f
        : {
            ...f,
            openings: f.openings.map((op) =>
              op.id === openingId
                ? {
                    ...op,
                    source: 'confirmed' as ProvenanceSource,
                    confidence: 1,
                    reviewRequired: false,
                    reviewReason: undefined,
                  }
                : op,
            ),
          },
    );
    setAiMessage('Confirmed door placement and cleared its review flag.');
    onUpdateProject(
      {
        ...project,
        building: { ...project.building, floors: nextFloors },
      },
      true,
    );
  };

  const handleAddDoorOnWall = (
    targetFloorId: string,
    wall: Wall,
    opts: { isEntrance: boolean; connectsRooms: string[]; label: string },
  ) => {
    const len = wallLength(wall);
    const width = opts.isEntrance ? Math.min(1.0, len - 0.16) : Math.min(0.9, len - 0.16);
    if (width < 0.72) {
      setAiError('Selected wall segment is too short for a standard door opening.');
      return;
    }
    const newOpening: Opening = {
      id: `op-fix-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      floorId: targetFloorId,
      wallId: wall.id,
      type: 'door',
      offsetAlongWall: Number((len * 0.5).toFixed(2)),
      width: Number(width.toFixed(2)),
      height: opts.isEntrance ? 2.15 : 2.1,
      sillHeight: 0,
      direction: 'inward_right',
      isEntrance: opts.isEntrance,
      connectsRooms: opts.connectsRooms,
      confidence: 1,
      source: 'confirmed',
      reviewRequired: false,
    };
    const nextFloors = project.building.floors.map((f) =>
      f.id !== targetFloorId
        ? f
        : {
            ...f,
            openings: [...f.openings, newOpening],
            walls: f.walls.map((w) =>
              w.id === wall.id ? { ...w, openingIds: [...w.openingIds, newOpening.id] } : w,
            ),
          },
    );
    let enrichedBuilding = enrichBuildingRelationships({
      ...project.building,
      validationConfirmedAt: undefined,
      floors: nextFloors,
    });

    // Targeted repair: only unlock/move furniture overlapping the newly added door's clearance zone
    let movedCount = 0;
    enrichedBuilding = {
      ...enrichedBuilding,
      floors: enrichedBuilding.floors.map((f) => {
        if (f.id !== targetFloorId) return f;
        let updatedFurniture = [...f.furniture];
        const affectedRooms = f.rooms.filter((r) => opts.connectsRooms.includes(r.id));
        for (const room of affectedRooms) {
          const singleOpFloor = { ...f, openings: [newOpening] };
          const doorZones = getRoomDoorClearanceOBBs(room, singleOpFloor);
          if (doorZones.length === 0) continue;
          const roomItems = updatedFurniture.filter((it) => it.roomId === room.id);
          const lockedIds = roomItems
            .filter((it) => {
              const itemObb = {
                center: { x: it.position.x, z: it.position.z },
                width: it.dimensions.width,
                depth: it.dimensions.depth,
                rotation: it.rotation,
              };
              return !doorZones.some((dz) => obbOverlapSAT(itemObb, dz, 0.02).overlapping);
            })
            .map((it) => it.id);
          if (lockedIds.length === roomItems.length) continue;
          const rep = repairRoomLayout(room, f, roomItems, { lockedItemIds: lockedIds, maxPasses: 2 });
          movedCount += rep.movedIds.length;
          const otherItems = updatedFurniture.filter((it) => it.roomId !== room.id);
          updatedFurniture = [...otherItems, ...rep.items];
        }
        return { ...f, furniture: updatedFurniture };
      }),
    };

    setAiError('');
    setAiMessage(
      `Added ${opts.label} (${newOpening.width.toFixed(2)}m × ${newOpening.height.toFixed(2)}m)${movedCount > 0 ? ` · Shifted ${movedCount} item(s) out of swing zone.` : '.'}`,
    );
    onUpdateProject(
      {
        ...project,
        building: enrichedBuilding,
      },
      true,
    );
  };

  const handleRebuildGeometry = async () => {
    if (rebuildingGeo || runningAi) return;
    setRebuildingGeo(true);
    setAiError('');
    setAiMessage('');
    try {
      const res = await rebuildProjectGeometry(project.id, { repairFurniture: true });
      onUpdateProject(res.project, false);
      setAiMessage(
        `Rebuilt atomic walls & openings (${res.reattachedOpenings} opening(s) re-attached, ${res.movedFurnitureCount} item(s) shifted)` +
          (res.unplacedOpenings.length > 0 ? ` · ${res.unplacedOpenings.length} opening(s) need review.` : '.'),
      );
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'Deterministic geometry rebuild failed.');
    } finally {
      setRebuildingGeo(false);
    }
  };

  const handleOpen3DStudio = () => {
    if (validationReport.errorCount > 0 && !project.building.validationConfirmedAt) {
      setShowGateConfirm(true);
      gateRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    onNavigate('studio_3d');
  };

  const handleConfirmAndEnter3D = () => {
    const stamped = new Date().toISOString();
    onUpdateProject(
      {
        ...project,
        building: {
          ...project.building,
          validationConfirmedAt: stamped,
        },
      },
      true,
    );
    setShowGateConfirm(false);
    onNavigate('studio_3d');
  };

  const currentRefSpan = useMemo(() => {
    if (refRoomId === '__building_footprint__') {
      return refAxis === 'width' ? project.building.footprint.width : project.building.footprint.depth;
    }
    const r = allRooms.find((rm) => rm.id === refRoomId) ?? allRooms[0];
    if (!r) return 0;
    const b = computeRoomBounds(r.boundary);
    return refAxis === 'width' ? b.width : b.depth;
  }, [refRoomId, refAxis, allRooms, project.building.footprint]);

  const prioritizedIssues = useMemo(() => {
    const rank = (iss: (typeof validationReport.issues)[number]) => {
      if (iss.severity === 'error' && iss.category === 'connectivity') return 0;
      if (iss.severity === 'error' && iss.category === 'door_alignment') return 1;
      if (iss.severity === 'error' && iss.category === 'circulation') return 2;
      if (iss.severity === 'error') return 3;
      if (iss.severity === 'warning') return 4;
      return 5;
    };
    return [...validationReport.issues].sort((a, b) => rank(a) - rank(b));
  }, [validationReport.issues]);

  const estimatedRoomNames = useMemo(
    () =>
      allRooms
        .filter((r) => r.dimensionsEstimated ?? !project.building.calibration.isCalibrated)
        .map((r) => r.name),
    [allRooms, project.building.calibration.isCalibrated],
  );

  const handleCalibrate = (e: React.FormEvent) => {
    e.preventDefault();
    const targetMeters = Number(targetLength);
    if (!Number.isFinite(targetMeters) || targetMeters <= 0.4 || targetMeters > 60) {
      setAiError('Enter a valid measurement between 0.5 m and 60 m.');
      return;
    }
    let current = 0;
    let label = '';
    if (refRoomId === '__building_footprint__') {
      current = refAxis === 'width' ? project.building.footprint.width : project.building.footprint.depth;
      label = `Overall Building (${refAxis})`;
    } else {
      const refRoom = allRooms.find((r) => r.id === refRoomId) ?? allRooms[0];
      if (!refRoom) return;
      const b = computeRoomBounds(refRoom.boundary);
      current = refAxis === 'width' ? b.width : b.depth;
      label = `${refRoom.name} (${refAxis})`;
    }
    const calibrated = applyScaleCalibration(
      project.building,
      current,
      targetMeters,
      label,
    );
    setAiError('');
    setAiMessage(calibrated.calibration.warningMessage);
    onUpdateProject(
      {
        ...project,
        status: 'reconstructed',
        building: calibrated,
      },
      true,
    );
  };

  const handleRunGeminiAnalysis = async (forceRefresh = false) => {
    if (!activePlan) {
      setAiError('Upload a PNG, JPG, WebP, or PDF floor plan sheet first.');
      return;
    }
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setRunningAi(true);
    setAiError('');
    setAiMessage('');
    setFallbackWarning('');
    setAiLiveStage('Connecting to analysis stream...');
    try {
      let imageBase64: string | undefined;
      let mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf' | undefined;

      if (
        activePlan.mimeType === 'image/png' ||
        activePlan.mimeType === 'image/jpeg' ||
        activePlan.mimeType === 'image/webp' ||
        activePlan.mimeType === 'application/pdf'
      ) {
        mimeType = activePlan.mimeType;
      }

      if (!activePlan.serverPath && activePlan.dataUrl) {
        const resp = await fetch(activePlan.dataUrl, { cache: 'no-store' });
        const blob = await resp.blob();
        const dataUrl: string = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error('Could not encode floor plan file.'));
          reader.readAsDataURL(blob);
        });
        imageBase64 = dataUrl.split(',')[1] || '';
        mimeType =
          blob.type === 'application/pdf'
            ? 'application/pdf'
            : blob.type === 'image/png' || blob.type === 'image/webp'
              ? blob.type
              : 'image/jpeg';
      }

      const modeTimeout = analysisMode === 'fast' ? 105_000 : analysisMode === 'detailed' ? 140_000 : 120_000;
      const result = await analyzeFloorPlanWithStream(
        {
          projectId: project.id,
          uploadId: activePlan.id,
          imageBase64,
          mimeType,
          floorHint: activePlan.floorRegionHint ?? 'full',
          pdfPage: activePlan.pdfPage,
          userInstructions: aiNotesPrompt.trim() || undefined,
          analysisMode,
          forceRefresh,
          timeoutMs: modeTimeout,
        },
        (ev) => {
          if (ev.type === 'progress' || ev.type === 'heartbeat') {
            setAiLiveStage(ev.message);
            if (ev.stage === 'fallback_gemini') {
              setFallbackWarning(ev.message);
            }
          }
        },
      );

      onUpdateProject(result.project, false);
      setFloorIdx(0);
      const nextRoomId = result.project.building.floors[0]?.rooms[0]?.id ?? null;
      setSelectedRoomId(nextRoomId);
      setRefRoomId(nextRoomId ?? '');
      const floorCount = result.project.building.floors.length;
      const roomCount = result.project.building.floors.reduce((sum, f) => sum + f.rooms.length, 0);
      const t = result.timings;
      const usedFallback = Boolean(result.fallbackUsed ?? t?.fallbackUsed);
      if (usedFallback) {
        setFallbackWarning(
          `Primary model was temporarily unavailable; fallback model ${t?.modelUsed ?? 'secondary'} completed this extraction.`,
        );
      }
      setAiMessage(
        `Reconstructed ${floorCount} floor(s), ${roomCount} room(s) from "${activePlan.fileName}" (${activePlan.id}) into ${result.project.building.id}` +
          (t
            ? ` in ${(t.totalMs / 1000).toFixed(2)}s (${t.modelUsed}${t.cacheHit ? ', cache hit' : ''}${usedFallback ? ', fallback used' : ''}).`
            : '.'),
      );
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI floor plan interpretation failed.');
    } finally {
      inFlightRef.current = false;
      setRunningAi(false);
      setAiLiveStage('');
    }
  };

  const isLegacyProject =
    project.building.promptVersion !== PROMPT_VERSION ||
    validationReport.issues.some((i) => /duplicate|overlap/i.test(i.message));

  return (
    <div className="mx-auto max-w-[1400px] px-6 py-8">
      <div className="flex flex-col gap-4 border-b border-[#252934] pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[24px] font-semibold tracking-tight text-[#eceae4]">AI Architect</h1>
          <p className="mt-1 text-[13px] text-[#969ba6]">
            Inspect detected vs. inferred geometry, confirm uncertain elements, and calibrate real-world scale before exporting schedules.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2.5 sm:flex-nowrap">
          <select
            aria-label="Analysis speed and depth"
            value={analysisMode}
            onChange={(e) => setAnalysisMode(e.target.value as AnalysisMode)}
            className="rounded border border-[#2d323e] bg-[#0e1015] px-2.5 py-2 text-[12px] text-[#eceae4]"
          >
            <option value="balanced">Balanced (Helium High)</option>
            <option value="fast">Fast Draft (Flash Lite)</option>
            <option value="detailed">Detailed (Helium High+)</option>
          </select>
          <button
            type="button"
            onClick={() => handleRunGeminiAnalysis(true)}
            disabled={runningAi || !activePlan}
            className="inline-flex items-center gap-2 rounded border border-[#3a4152] bg-[#181c26] px-4 py-2 text-[12px] font-medium text-[#eceae4] hover:border-[#c9a25e] disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Sparkles className="h-3.5 w-3.5 text-[#c9a25e]" aria-hidden="true" />
            {runningAi ? 'Analyzing...' : 'Re-Run Gemini Vision Analysis'}
          </button>
          <button
            type="button"
            onClick={handleOpen3DStudio}
            data-testid="open-3d-studio-btn"
            className="inline-flex items-center gap-2 rounded bg-[#c9a25e] px-4 py-2 text-[12px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577] whitespace-nowrap shrink-0"
          >
            {validationReport.errorCount > 0 && !project.building.validationConfirmedAt
              ? `Review & Open 3D (${validationReport.errorCount})`
              : 'Open in 3D Studio'}
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {showGateConfirm && validationReport.errorCount > 0 && (
        <div
          ref={gateRef}
          role="alertdialog"
          aria-label="Architectural validation warning before 3D"
          className="mt-4 rounded-md border border-[#7c4138] bg-[#1e1312] p-4 text-[12px]"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 font-semibold text-[#f0a599]">
                <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
                {validationReport.errorCount} blocking architectural issue(s) detected before 3D generation
              </div>
              <p className="text-[#d6c2bf]">
                Please correct missing doors, connectivity gaps, dimension issues, or blocked clearances before entering 3D Studio, or explicitly confirm to inspect anyway.
              </p>
              <ul className="list-disc space-y-0.5 pl-5 text-[11px] text-[#e8b9b2]">
                {validationReport.issues
                  .filter((i) => i.severity === 'error')
                  .slice(0, 5)
                  .map((iss) => (
                    <li key={iss.id}>{iss.message}</li>
                  ))}
              </ul>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => setShowGateConfirm(false)}
                className="rounded border border-[#4f3a36] bg-[#2a1d1b] px-3 py-1.5 text-[11px] font-medium text-[#eceae4] hover:border-[#c9a25e]"
              >
                Fix Issues First
              </button>
              <button
                type="button"
                onClick={handleConfirmAndEnter3D}
                data-testid="confirm-enter-3d-btn"
                className="rounded bg-[#c9a25e] px-3 py-1.5 text-[11px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577]"
              >
                Confirm &amp; Open 3D
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Provenance breakdown bar */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-4 border-b border-[#20242e] pb-4 text-[12px]">
        <div className="flex flex-wrap items-center gap-5 text-[#969ba6]">
          <span>
            Detected: <strong className="font-mono text-[#6ea88b] tabular-nums">{provenanceCounts.detected}</strong>
          </span>
          <span>
            AI-inferred: <strong className="font-mono text-[#c9a25e] tabular-nums">{provenanceCounts.inferred}</strong>
          </span>
          <span>
            Confirmed: <strong className="font-mono text-[#6da2c9] tabular-nums">{provenanceCounts.confirmed}</strong>
          </span>
          <span>
            Unknown: <strong className="font-mono text-[#c97666] tabular-nums">{provenanceCounts.unknown}</strong>
          </span>
        </div>

        <div className="flex items-center gap-1 rounded border border-[#252934] bg-[#111318] p-0.5">
          {(['all', 'detected', 'inferred', 'confirmed', 'unknown'] as const).map((src) => (
            <button
              key={src}
              type="button"
              onClick={() => setProvenanceFilter(src)}
              className={`rounded px-2.5 py-1 text-[11px] font-medium capitalize transition-colors ${
                provenanceFilter === src
                  ? 'bg-[#222631] text-[#eceae4]'
                  : 'text-[#8c92a0] hover:text-[#eceae4]'
              }`}
            >
              {src}
            </button>
          ))}
        </div>
      </div>

      {isLegacyProject && (
        <div
          data-testid="legacy-project-banner"
          className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-md border border-[#4f4228] bg-[#18140e] px-4 py-2.5 text-[12px]"
        >
          <span className="text-[#e0c080]">
            Saved revision uses {project.building.promptVersion ?? 'pre-v4'} geometry. Existing data is preserved untouched until you choose to rebuild.
          </span>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={rebuildingGeo || runningAi}
              onClick={handleRebuildGeometry}
              data-testid="rebuild-geometry-btn"
              className="rounded border border-[#4a4130] bg-[#241f15] px-3 py-1.5 text-[11px] font-medium text-[#eceae4] hover:border-[#c9a25e] disabled:opacity-50 whitespace-nowrap"
            >
              {rebuildingGeo ? 'Rebuilding...' : 'Rebuild Geometry'}
            </button>
            {activePlan && (
              <button
                type="button"
                disabled={runningAi || rebuildingGeo}
                onClick={() => handleRunGeminiAnalysis(true)}
                data-testid="reanalyze-helium-btn"
                className="rounded bg-[#c9a25e] px-3 py-1.5 text-[11px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577] disabled:opacity-50 whitespace-nowrap"
              >
                Re-Analyze with Helium
              </button>
            )}
          </div>
        </div>
      )}
      {aiLiveStage && (
        <div className="mt-4 rounded border border-[#333949] bg-[#141720] px-4 py-2.5 font-mono text-[12px] text-[#c9a25e]">
          {aiLiveStage}
        </div>
      )}
      {fallbackWarning && (
        <div
          data-testid="ai-fallback-banner"
          className="mt-4 rounded border border-[#5f4b2a] bg-[#1e1810] px-4 py-2.5 text-[12px] text-[#e6c585]"
        >
          {fallbackWarning}
        </div>
      )}
      {aiMessage && (
        <div className="mt-4 rounded border border-[#3a3324] bg-[#171510] px-4 py-2.5 text-[12px] text-[#e0c999]">
          {aiMessage}
        </div>
      )}
      {aiError && (
        <div className="mt-4 rounded border border-[#523030] bg-[#1c1313] px-4 py-2.5 text-[12px] text-[#e89d9d]">
          {aiError}
        </div>
      )}

      {/* Pre-3D Architectural Validation Gate Summary */}
      <div
        data-testid="validation-gate-panel"
        className={`mt-5 rounded-md border p-4 ${
          validationReport.errorCount > 0
            ? 'border-[#5a332d] bg-[#171212]'
            : validationReport.warningCount > 0
              ? 'border-[#4a3e28] bg-[#151410]'
              : 'border-[#294035] bg-[#101614]'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            {validationReport.errorCount > 0 ? (
              <AlertTriangle className="h-4 w-4 text-[#e89898]" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="h-4 w-4 text-[#6ea88b]" aria-hidden="true" />
            )}
            <h2 className="text-[13px] font-semibold text-[#eceae4]">
              Pre-3D Architectural Validation
            </h2>
            <span className="font-mono text-[11px] text-[#969ba6] tabular-nums">
              {validationReport.errorCount} error(s) · {validationReport.warningCount} warning(s)
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-4 font-mono text-[11px] text-[#b4b9c4] tabular-nums">
            <span>
              Entrances:{' '}
              <strong
                className={
                  (validationReport.connectivity?.entranceOpeningIds.length ?? 0) > 0
                    ? 'text-[#6ea88b]'
                    : 'text-[#e89898]'
                }
              >
                {validationReport.connectivity?.entranceOpeningIds.length ?? 0}
              </strong>
            </span>
            <span>
              Reachable:{' '}
              <strong
                className={
                  (validationReport.connectivity?.unreachableRoomIds.length ?? 0) === 0
                    ? 'text-[#6ea88b]'
                    : 'text-[#e89898]'
                }
              >
                {validationReport.connectivity?.reachableRoomIds.length ?? 0}/{allRooms.length}
              </strong>
            </span>
            <span>
              Review doors:{' '}
              <strong className={reviewDoors.length > 0 ? 'text-[#e0c078]' : 'text-[#6ea88b]'}>
                {reviewDoors.length}
              </strong>
            </span>
            <span>
              Estimated dims:{' '}
              <strong className={estimatedRoomsCount > 0 ? 'text-[#e0c078]' : 'text-[#6ea88b]'}>
                {estimatedRoomsCount}/{allRooms.length}
              </strong>
            </span>
          </div>
        </div>

        {(prioritizedIssues.length > 0 || reviewDoors.length > 0) && (
          <div className="mt-3 grid gap-2 md:grid-cols-2">
            {prioritizedIssues.slice(0, 6).map((iss) => {
              const fixFloor = iss.floorId
                ? project.building.floors.find((f) => f.id === iss.floorId)
                : undefined;
              const fixWall =
                fixFloor && iss.suggestedWallId
                  ? fixFloor.walls.find((w) => w.id === iss.suggestedWallId)
                  : undefined;
              const canQuickFixDoor = Boolean(
                fixFloor &&
                  fixWall &&
                  iss.roomId &&
                  iss.neighborRoomId &&
                  !fixWall.openingIds.some((oid) =>
                    fixFloor.openings.some(
                      (o) => o.id === oid && (o.type === 'door' || o.type === 'archway' || o.type === 'sliding_door'),
                    ),
                  ),
              );
              return (
                <div
                  key={iss.id}
                  className="flex items-start justify-between gap-2 rounded border border-[#252934] bg-[#0e1015]/80 px-3 py-2 text-[11px]"
                >
                  <div className="flex min-w-0 items-start gap-2">
                    <span
                      className={`mt-1 h-1.5 w-1.5 shrink-0 rounded-full ${
                        iss.severity === 'error'
                          ? 'bg-[#e87f73]'
                          : iss.severity === 'warning'
                            ? 'bg-[#e0b868]'
                            : 'bg-[#6da2c9]'
                      }`}
                    />
                    <div className="min-w-0">
                      <p className="font-medium text-[#eceae4]">
                        {iss.message}
                        {iss.openingSource && (
                          <span className="ml-1.5 font-mono text-[10px] text-[#c9a25e]">
                            [{iss.openingSource}]
                          </span>
                        )}
                        {iss.dimensionsEstimated && (
                          <span className="ml-1.5 font-mono text-[10px] text-[#e0b868]">
                            [estimated]
                          </span>
                        )}
                      </p>
                      <p className="mt-0.5 text-[#8c92a0]">{iss.suggestion}</p>
                    </div>
                  </div>
                  {canQuickFixDoor && fixFloor && fixWall && iss.roomId && iss.neighborRoomId && (
                    <button
                      type="button"
                      onClick={() =>
                        handleAddDoorOnWall(fixFloor.id, fixWall, {
                          isEntrance: false,
                          connectsRooms: [iss.roomId!, iss.neighborRoomId!],
                          label: `door between ${iss.entityLabel ?? 'room'} and ${iss.neighborRoomName ?? 'neighbor'}`,
                        })
                      }
                      className="shrink-0 rounded border border-[#4a3926] bg-[#1f1912] px-2.5 py-1 text-[10px] font-medium text-[#f0c98a] hover:border-[#c9a25e] whitespace-nowrap"
                    >
                      Add Door
                    </button>
                  )}
                </div>
              );
            })}
            {reviewDoors.slice(0, 4).map(({ floorId, floorName, opening }) => (
              <div
                key={opening.id}
                className="flex items-center justify-between gap-2 rounded border border-[#4a3926] bg-[#16130f] px-3 py-2 text-[11px]"
              >
                <div className="min-w-0">
                  <p className="font-medium text-[#f0c98a]">
                    <DoorOpen className="mr-1 inline h-3 w-3" aria-hidden="true" />
                    {floorName} door needs review ({opening.source}, {Math.round(opening.confidence * 100)}%)
                  </p>
                  <p className="truncate text-[#a79f8e]">
                    {opening.reviewReason || 'Low-confidence opening — confirm position and swing direction.'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => handleConfirmDoor(floorId, opening.id)}
                  className="shrink-0 rounded bg-[#2c2419] px-2.5 py-1 text-[10px] font-medium text-[#f0c98a] hover:bg-[#3f3322]"
                >
                  Confirm
                </button>
              </div>
            ))}
          </div>
        )}
        {(project.building.unplacedOpenings?.length ?? 0) > 0 && (
          <div className="mt-2.5 rounded border border-[#5f4030] bg-[#1c1410] px-3 py-2 text-[11px] text-[#e8b498]">
            <p className="font-semibold">
              {project.building.unplacedOpenings!.length} unplaced opening(s) reported during extraction:
            </p>
            <ul className="mt-1 list-disc space-y-0.5 pl-4">
              {project.building.unplacedOpenings!.slice(0, 6).map((uo, idx) => (
                <li key={`${uo.floorId}-${uo.roomName}-${idx}`}>
                  {uo.type} on {uo.roomName} ({uo.side}, {uo.width.toFixed(2)}m) — {uo.reason}
                </li>
              ))}
            </ul>
          </div>
        )}
        {estimatedRoomNames.length > 0 && (
          <p className="mt-2.5 text-[11px] text-[#a79f8e]">
            Estimated dimensions (pending scale calibration):{' '}
            <span className="text-[#e0c078]">
              {estimatedRoomNames.slice(0, 6).join(', ')}
              {estimatedRoomNames.length > 6 ? ` +${estimatedRoomNames.length - 6} more` : ''}
            </span>
          </p>
        )}
      </div>

      {/* Side-by-side: Original Sheet vs Reconstructed Canonical Floor */}
      <div className="mt-6 grid gap-6 lg:grid-cols-12">
        {/* Source Drawing */}
        <div className="flex flex-col rounded-md border border-[#252934] bg-[#12141a] lg:col-span-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#252934] px-4 py-3">
            <h2 className="text-[13px] font-medium text-[#eceae4]">Source Floor Plan Drawing</h2>
            {project.uploadedPlans.length > 1 ? (
              <select
                aria-label="Select source drawing"
                value={activePlan?.id ?? ''}
                onChange={(e) => setSelectedPlanId(e.target.value)}
                className="max-w-[210px] rounded border border-[#2d323e] bg-[#0e1015] px-2 py-1 text-[11px] text-[#eceae4]"
              >
                {project.uploadedPlans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.fileName} ({p.id})
                  </option>
                ))}
              </select>
            ) : (
              <span className="font-mono text-[11px] text-[#8c92a0]">
                {activePlan?.floorRegionHint === 'left_ground_right_first'
                  ? 'L: Ground · R: First'
                  : activePlan?.floorRegionHint === 'top_ground_bottom_first'
                    ? 'T: Ground · B: First'
                    : 'Single sheet'}
              </span>
            )}
          </div>
          <div className="flex min-h-[300px] items-center justify-center bg-[#0c0e13] p-4">
            {activePlan?.dataUrl && activePlan.mimeType.startsWith('image/') ? (
              <img
                key={`${activePlan.id}-${activePlan.uploadedAt}`}
                src={getPlanPreviewUrl(activePlan.dataUrl, activePlan.uploadedAt)}
                alt={activePlan.fileName}
                referrerPolicy="no-referrer"
                data-testid="ai-source-plan-preview"
                className="max-h-[340px] w-auto max-w-full rounded border border-[#252934] object-contain"
              />
            ) : activePlan?.dataUrl && activePlan.mimeType === 'application/pdf' ? (
              <div className="text-center text-[12px] text-[#969ba6]">
                <FileText className="mx-auto mb-2 h-7 w-7 text-[#c9a25e]" aria-hidden="true" />
                <p className="font-medium text-[#eceae4]">{activePlan.fileName}</p>
                <p className="mt-1 font-mono text-[11px] text-[#8c92a0]">
                  PDF · Page {activePlan.pdfPage ?? 1} · {activePlan.id}
                </p>
              </div>
            ) : (
              <div className="text-center text-[12px] text-[#7e8594]">
                <ScanSearch className="mx-auto mb-2 h-6 w-6" aria-hidden="true" />
                No source drawing attached.
              </div>
            )}
          </div>
          {activePlan && (
            <div className="border-t border-[#1e222b] px-4 py-2 font-mono text-[10px] text-[#8c92a0]">
              {activePlan.fileName} · ID: {activePlan.id} ·{' '}
              {activePlan.processingStatus ? `Status: ${activePlan.processingStatus} · ` : ''}
              {new Date(activePlan.uploadedAt).toLocaleString()}
            </div>
          )}
          <div className="border-t border-[#252934] p-4">
            <label htmlFor="ai-guidance" className="block text-[11px] text-[#8c92a0]">
              Optional analysis prompt guidance
            </label>
            <textarea
              id="ai-guidance"
              rows={2}
              value={aiNotesPrompt}
              onChange={(e) => setAiNotesPrompt(e.target.value)}
              placeholder={
                activePlan?.floorRegionHint === 'left_ground_right_first'
                  ? 'e.g. Left drawing is Ground Floor, Right drawing is First Floor.'
                  : 'Optional note about scale, floor count, or illegible room labels.'
              }
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#0e1015] px-3 py-1.5 text-[12px]"
            />
          </div>
        </div>

        {/* Canonical Vector Reconstruction */}
        <div className="flex flex-col rounded-md border border-[#252934] bg-[#12141a] lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#252934] px-4 py-3">
            <h2 className="text-[13px] font-medium text-[#eceae4]">
              Reconstructed Canonical Geometry
              <span className="ml-2 font-mono text-[10px] text-[#7e8594]">
                {project.building.id}
              </span>
            </h2>
            <div className="flex items-center gap-1 rounded border border-[#252934] bg-[#0e1015] p-0.5">
              {project.building.floors.map((f, idx) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => {
                    setFloorIdx(idx);
                    setSelectedRoomId(f.rooms[0]?.id ?? null);
                  }}
                  className={`rounded px-3 py-1 text-[11px] font-medium transition-colors whitespace-nowrap ${
                    floorIdx === idx ? 'bg-[#c9a25e] text-[#0b0c0f]' : 'text-[#969ba6] hover:text-[#eceae4]'
                  }`}
                >
                  {f.name}
                </button>
              ))}
            </div>
          </div>
          <div className="h-[360px] w-full">
            {floor && floor.rooms.length > 0 ? (
              <FloorPlanMiniPreview
                floor={floor}
                selectedRoomId={selectedRoomId}
                onSelectRoom={setSelectedRoomId}
                highlightProvenance={provenanceFilter}
              />
            ) : (
              <div className="flex h-full items-center justify-center p-6 text-center text-[12px] text-[#7e8594]">
                No reconstructed rooms yet. Run Gemini Vision Analysis to extract rooms from this uploaded drawing.
              </div>
            )}
          </div>
          {selectedRoom && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#252934] bg-[#151821] px-4 py-3 text-[12px]">
              <div className="flex flex-wrap items-center gap-y-1">
                <span className="font-semibold text-[#eceae4]">{selectedRoom.name}</span>
                <span className="mx-2 text-[#565d6e]">·</span>
                <span className="font-mono text-[#969ba6] tabular-nums">
                  {formatArea(selectedRoom.area, project.building.units)}
                </span>
                <span className="mx-2 text-[#565d6e]">·</span>
                <span
                  className={
                    (selectedRoom.dimensionsEstimated ?? !project.building.calibration.isCalibrated)
                      ? 'text-[#e0b868]'
                      : 'text-[#6ea88b]'
                  }
                >
                  {(selectedRoom.dimensionsEstimated ?? !project.building.calibration.isCalibrated)
                    ? 'Estimated dims'
                    : 'Calibrated dims'}
                </span>
                <span className="mx-2 text-[#565d6e]">·</span>
                <span className="text-[#c9a25e]">
                  {SOURCE_LABELS[selectedRoom.source]} ({Math.round(selectedRoom.confidence * 100)}%)
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {quickFixOptions.canAddEntrance && floor && (
                  <button
                    type="button"
                    onClick={() => {
                      const extWall = floor.walls.find(
                        (w) => w.isExternal && wallTouchesRoom(w, selectedRoom) && w.openingIds.length === 0 && wallLength(w) >= 1.15,
                      );
                      if (extWall) {
                        handleAddDoorOnWall(floor.id, extWall, {
                          isEntrance: true,
                          connectsRooms: [selectedRoom.id],
                          label: `entrance door on ${selectedRoom.name}`,
                        });
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded border border-[#4a3926] bg-[#1b1610] px-2.5 py-1 text-[11px] font-medium text-[#f0c98a] hover:border-[#c9a25e]"
                  >
                    <DoorOpen className="h-3 w-3" aria-hidden="true" />
                    Add Entrance Door
                  </button>
                )}
                {quickFixOptions.neighborDoors.slice(0, 2).map(({ room: neighbor, wall }) => (
                  <button
                    key={neighbor.id}
                    type="button"
                    onClick={() =>
                      floor &&
                      handleAddDoorOnWall(floor.id, wall, {
                        isEntrance: false,
                        connectsRooms: [selectedRoom.id, neighbor.id],
                        label: `door between ${selectedRoom.name} and ${neighbor.name}`,
                      })
                    }
                    className="inline-flex items-center gap-1 rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1 text-[11px] font-medium text-[#d5d8df] hover:border-[#c9a25e]"
                  >
                    <DoorOpen className="h-3 w-3 text-[#c9a25e]" aria-hidden="true" />
                    Door → {neighbor.name}
                  </button>
                ))}
                {selectedRoom.source !== 'confirmed' && (
                  <button
                    type="button"
                    onClick={() => handleConfirmElement(selectedRoom.id)}
                    className="inline-flex items-center gap-1 rounded bg-[#222b36] px-2.5 py-1 text-[11px] font-medium text-[#d7e6f5] hover:bg-[#314154]"
                  >
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    Confirm Detection
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Bottom row: Scale Calibration + AI Interpretation Notes */}
      <div className="mt-6 grid gap-6 lg:grid-cols-12">
        <form
          onSubmit={handleCalibrate}
          className="rounded-md border border-[#3a3324] bg-[#141310] p-5 lg:col-span-6"
        >
          <div className="flex items-center gap-2 text-[14px] font-semibold text-[#eceae4]">
            <Ruler className="h-4 w-4 text-[#c9a25e]" aria-hidden="true" />
            Scale Calibration (One Known Measurement)
          </div>
          <p className="mt-1.5 text-[12px] text-[#a79f8e]">
            {project.building.calibration.warningMessage}
          </p>

          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor="cal-room" className="block text-[11px] text-[#969ba6]">
                Reference space
              </label>
              <select
                id="cal-room"
                value={refRoomId}
                onChange={(e) => setRefRoomId(e.target.value)}
                className="mt-1 w-full rounded border border-[#333842] bg-[#0e1015] px-2.5 py-2 text-[12px]"
              >
                <option value="__building_footprint__">Overall Building Footprint</option>
                {allRooms.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="cal-axis" className="block text-[11px] text-[#969ba6]">
                Span axis
              </label>
              <select
                id="cal-axis"
                value={refAxis}
                onChange={(e) => setRefAxis(e.target.value as 'width' | 'depth')}
                className="mt-1 w-full rounded border border-[#333842] bg-[#0e1015] px-2.5 py-2 text-[12px]"
              >
                <option value="width">Width (East–West)</option>
                <option value="depth">Depth (North–South)</option>
              </select>
            </div>
            <div>
              <label htmlFor="cal-len" className="block text-[11px] text-[#969ba6]">
                Known length (m)
              </label>
              <input
                id="cal-len"
                type="number"
                step="0.05"
                min="0.5"
                max="60"
                value={targetLength}
                onChange={(e) => setTargetLength(e.target.value)}
                className="mt-1 w-full rounded border border-[#333842] bg-[#0e1015] px-2.5 py-2 font-mono text-[12px] tabular-nums"
              />
            </div>
          </div>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
            <span className="font-mono text-[11px] text-[#a79f8e] tabular-nums">
              {project.building.calibration.isCalibrated ? 'Calibrated' : 'Proportional estimate'} · Current span:{' '}
              <strong className="text-[#e0c999]">{currentRefSpan.toFixed(2)}m</strong> · Footprint:{' '}
              {project.building.footprint.width.toFixed(2)}m × {project.building.footprint.depth.toFixed(2)}m
            </span>
            <button
              type="submit"
              disabled={allRooms.length === 0}
              className="rounded bg-[#c9a25e] px-4 py-2 text-[12px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577] disabled:opacity-50 whitespace-nowrap"
            >
              Apply Scale
            </button>
          </div>
        </form>

        <div className="rounded-md border border-[#252934] bg-[#12141a] p-5 lg:col-span-6">
          <h3 className="text-[14px] font-semibold text-[#eceae4]">Detection &amp; Uncertainty Notes</h3>
          <ul className="mt-3 space-y-2 text-[12px] leading-relaxed text-[#969ba6]">
            {(project.aiNotes ?? []).map((note, idx) => (
              <li key={idx} className="flex gap-2.5">
                <span className="font-mono text-[#c9a25e] tabular-nums">0{idx + 1}.</span>
                <span>{note}</span>
              </li>
            ))}
            {(!project.aiNotes || project.aiNotes.length === 0) && (
              <li className="text-[#7e8594]">Run Gemini Vision analysis to log detection provenance notes.</li>
            )}
          </ul>
        </div>
      </div>
    </div>
  );
};
