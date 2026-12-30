import React, { useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  Grid,
  Layers,
  Move,
  RotateCw,
  Ruler,
  Scissors,
  SlidersHorizontal,
  Sofa,
  Tag,
  Trash2,
  Upload,
} from 'lucide-react';
import { DEFAULT_MATERIALS } from '../data/materials';
import { CameraMode, SelectionPayload, ViewportOptions } from '../engine/AlteriaViewport';
import { LightingMood, Project, RenderQualityPreset, SceneVerificationReport } from '../types/architecture';
import { uploadCustomGlbAsset } from '../utils/api';
import { validateArchitecture } from '../utils/architecturalValidator';
import { formatArea, formatLength } from '../utils/geometryMath';
import { ThreeCanvasHost, ThreeCanvasHostHandle } from './ThreeCanvasHost';

interface Studio3DViewProps {
  project: Project;
  onUpdateProject: (p: Project, persist?: boolean) => void;
  viewportRef?: React.RefObject<ThreeCanvasHostHandle | null>;
}

type InspectorTab = 'building' | 'room' | 'furniture' | 'materials' | 'lighting';

export const Studio3DView: React.FC<Studio3DViewProps> = ({
  project,
  onUpdateProject,
  viewportRef: externalRef,
}) => {
  const internalRef = useRef<ThreeCanvasHostHandle | null>(null);
  const hostRef = externalRef ?? internalRef;

  const [floorFilter, setFloorFilter] = useState<'all' | string>('all');
  const [cameraMode, setCameraMode] = useState<CameraMode>('orbit');
  const [showRoof, setShowRoof] = useState(true);
  const [showCeilings, setShowCeilings] = useState(false);
  const [showFurniture, setShowFurniture] = useState(true);
  const [showGrid, setShowGrid] = useState(true);
  const [showAxes, setShowAxes] = useState(false);
  const [showLabels, setShowLabels] = useState(false);
  const [showDimensions, setShowDimensions] = useState(false);
  const [cutaway, setCutaway] = useState(false);
  const [explodedAmount, setExplodedAmount] = useState(0);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('building');
  const [selected, setSelected] = useState<SelectionPayload | null>(null);
  const [showValidationPanel, setShowValidationPanel] = useState(false);
  const [sceneVerification, setSceneVerification] = useState<SceneVerificationReport | null>(null);
  const [hdriStatus, setHdriStatus] = useState('');
  const [glbStatus, setGlbStatus] = useState('');
  const hdriInputRef = useRef<HTMLInputElement | null>(null);
  const glbInputRef = useRef<HTMLInputElement | null>(null);

  const validationReport = useMemo(
    () => validateArchitecture(project.building),
    [project.building],
  );

  const visibleFloorIds = useMemo(
    () => (floorFilter === 'all' ? undefined : [floorFilter]),
    [floorFilter],
  );

  const options = useMemo<ViewportOptions>(
    () => ({
      visibleFloorIds,
      showRoof,
      showCeilings,
      showFurniture,
      showGrid,
      showAxes,
      showLabels,
      showDimensions,
      explodedAmount,
      cutaway,
      cameraMode,
      selectedId: selected?.furnitureId ?? selected?.roomId ?? selected?.wallId ?? null,
    }),
    [
      visibleFloorIds,
      showRoof,
      showCeilings,
      showFurniture,
      showGrid,
      showAxes,
      showLabels,
      showDimensions,
      explodedAmount,
      cutaway,
      cameraMode,
      selected,
    ],
  );

  const materials = project.customMaterials.length > 0 ? project.customMaterials : DEFAULT_MATERIALS;

  const activeRoom = useMemo(() => {
    for (const f of project.building.floors) {
      const r = f.rooms.find((room) => room.id === selected?.roomId);
      if (r) return { room: r, floor: f };
    }
    const f0 = project.building.floors[0];
    return f0?.rooms[0] ? { room: f0.rooms[0], floor: f0 } : null;
  }, [project.building.floors, selected]);

  const activeFurniture = useMemo(() => {
    if (!selected?.furnitureId) return null;
    for (const f of project.building.floors) {
      const item = f.furniture.find((it) => it.id === selected.furnitureId);
      if (item) return { item, floor: f };
    }
    return null;
  }, [project.building.floors, selected]);

  const handleSelect = (payload: SelectionPayload | null) => {
    setSelected(payload);
    if (!payload) return;
    if (payload.kind === 'furniture') setInspectorTab('furniture');
    else if (payload.kind === 'room') setInspectorTab('room');
    else if (payload.kind === 'wall') setInspectorTab('materials');
  };

  const patchRoomMaterial = (roomId: string, field: 'floorMaterialId' | 'wallMaterialId', matId: string) => {
    const floors = project.building.floors.map((f) => ({
      ...f,
      rooms: f.rooms.map((r) => (r.id === roomId ? { ...r, [field]: matId } : r)),
    }));
    onUpdateProject({ ...project, building: { ...project.building, floors } }, true);
  };

  const nudgeFurniture = (id: string, dx: number, dz: number, dRot = 0) => {
    const floors = project.building.floors.map((f) => ({
      ...f,
      furniture: f.furniture.map((it) =>
        it.id === id
          ? {
              ...it,
              position: { x: Number((it.position.x + dx).toFixed(2)), z: Number((it.position.z + dz).toFixed(2)) },
              rotation: Number((it.rotation + dRot).toFixed(4)),
            }
          : it,
      ),
    }));
    onUpdateProject({ ...project, building: { ...project.building, floors } }, true);
  };

  const deleteFurniture = (id: string) => {
    const floors = project.building.floors.map((f) => ({
      ...f,
      furniture: f.furniture.filter((it) => it.id !== id),
    }));
    setSelected(null);
    onUpdateProject({ ...project, building: { ...project.building, floors } }, true);
  };

  const updateLighting = (patch: Partial<Project['building']['lighting']>) => {
    onUpdateProject(
      {
        ...project,
        building: {
          ...project.building,
          lighting: { ...project.building.lighting, ...patch },
        },
      },
      true,
    );
  };

  const updateQuality = (quality: RenderQualityPreset) => {
    onUpdateProject({ ...project, building: { ...project.building, renderQuality: quality } }, true);
  };

  const handleHdriUpload = async (file: File | undefined) => {
    if (!file) return;
    setHdriStatus('Loading HDRI...');
    try {
      await hostRef.current?.loadCustomHdri(file);
      setHdriStatus(`Loaded ${file.name}`);
    } catch {
      setHdriStatus('Failed to load .hdr file');
    }
  };

  const handleReplaceGlb = async (furnitureId: string, file: File | undefined) => {
    if (!file) return;
    setGlbStatus('Uploading GLB...');
    try {
      const dataBase64: string = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const res = String(reader.result || '');
          resolve(res.includes(',') ? res.split(',')[1] : res);
        };
        reader.onerror = () => reject(new Error('File read error'));
        reader.readAsDataURL(file);
      });
      const uploaded = await uploadCustomGlbAsset(project.id, {
        fileName: file.name,
        dataBase64,
      });
      const floors = project.building.floors.map((f) => ({
        ...f,
        furniture: f.furniture.map((it) =>
          it.id === furnitureId
            ? { ...it, customGlbUrl: uploaded.url, customGlbName: uploaded.fileName }
            : it,
        ),
      }));
      onUpdateProject({ ...project, building: { ...project.building, floors } }, true);
      setGlbStatus(`Attached ${uploaded.fileName}`);
    } catch (err) {
      setGlbStatus(err instanceof Error ? err.message : 'GLB upload failed');
    }
  };

  const handleClearCustomGlb = (furnitureId: string) => {
    const floors = project.building.floors.map((f) => ({
      ...f,
      furniture: f.furniture.map((it) =>
        it.id === furnitureId
          ? { ...it, customGlbUrl: undefined, customGlbName: undefined }
          : it,
      ),
    }));
    onUpdateProject({ ...project, building: { ...project.building, floors } }, true);
    setGlbStatus('Reverted to sculpted model');
  };

  const handleCameraPreset = (preset: CameraMode | 'hero' | 'rear' | 'top' | 'side') => {
    if (
      preset === 'orbit' ||
      preset === 'aerial' ||
      preset === 'first_person' ||
      preset === 'third_person' ||
      preset === 'free'
    ) {
      setCameraMode(preset);
    }
    hostRef.current?.setCameraPreset(preset);
  };

  const totalArea = project.building.floors.reduce(
    (s, f) => s + f.rooms.reduce((rs, r) => rs + r.area, 0),
    0,
  );

  return (
    <div className="flex h-[calc(100vh-3.5rem)] w-full flex-col overflow-hidden bg-[#0b0c0f] lg:flex-row">
      {/* Main Interactive 3D Viewport Area */}
      <div className="relative flex min-h-[420px] flex-1 flex-col overflow-hidden">
        {/* Compact CAD Viewport Top Toolbar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#252934] bg-[#0f1116] px-4 py-2">
          {/* Floor Selector */}
          <div className="flex items-center gap-1 rounded border border-[#252934] bg-[#141720] p-0.5">
            <button
              type="button"
              onClick={() => setFloorFilter('all')}
              className={`rounded px-2.5 py-1 text-[11px] font-medium whitespace-nowrap ${
                floorFilter === 'all' ? 'bg-[#c9a25e] text-[#0b0c0f]' : 'text-[#969ba6] hover:text-[#eceae4]'
              }`}
            >
              All Floors
            </button>
            {project.building.floors.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => setFloorFilter(f.id)}
                className={`rounded px-2.5 py-1 text-[11px] font-medium whitespace-nowrap ${
                  floorFilter === f.id ? 'bg-[#c9a25e] text-[#0b0c0f]' : 'text-[#969ba6] hover:text-[#eceae4]'
                }`}
              >
                {f.name}
              </button>
            ))}
          </div>

          {/* Camera Modes */}
          <div className="flex flex-wrap items-center gap-1">
            {([
              { id: 'orbit', label: 'Orbit' },
              { id: 'aerial', label: 'Aerial' },
              { id: 'first_person', label: 'First Person' },
              { id: 'third_person', label: 'Third Person' },
              { id: 'free', label: 'Free' },
            ] as const).map((cm) => (
              <button
                key={cm.id}
                type="button"
                onClick={() => handleCameraPreset(cm.id)}
                className={`rounded px-2.5 py-1 text-[11px] font-medium transition-colors whitespace-nowrap ${
                  cameraMode === cm.id
                    ? 'bg-[#252a36] text-[#eceae4]'
                    : 'text-[#858b99] hover:bg-[#171a22] hover:text-[#eceae4]'
                }`}
              >
                {cm.label}
              </button>
            ))}
          </div>

          {/* Validation Indicator & Rendering Quality */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowValidationPanel((v) => !v)}
              className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-medium whitespace-nowrap ${
                validationReport.errorCount > 0
                  ? 'border-[#523030] bg-[#1e1313] text-[#e89898]'
                  : 'border-[#252934] bg-[#141720] text-[#8db89d]'
              }`}
            >
              {validationReport.errorCount > 0 || (sceneVerification && sceneVerification.errorCount > 0) ? (
                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
              )}
              {validationReport.errorCount > 0
                ? `${validationReport.errorCount} Err · ${validationReport.warningCount} Warn`
                : `Valid (${validationReport.warningCount} Warn)`}
              {sceneVerification && sceneVerification.errorCount > 0 ? ` · 3D:${sceneVerification.errorCount}` : ''}
            </button>
            <Camera className="h-3.5 w-3.5 text-[#c9a25e]" aria-hidden="true" />
            <select
              aria-label="Rendering quality preset"
              value={
                project.building.renderQuality === 'realtime'
                  ? 'draft'
                  : project.building.renderQuality === 'ultra'
                    ? 'preview'
                    : project.building.renderQuality
              }
              onChange={(e) => updateQuality(e.target.value as RenderQualityPreset)}
              className="rounded border border-[#2d323e] bg-[#141720] px-2 py-1 text-[11px] text-[#eceae4]"
            >
              <option value="draft">Draft (Performance)</option>
              <option value="high">High (Balanced)</option>
              <option value="preview">Preview (Max Real-Time)</option>
            </select>
          </div>
        </div>

        {/* Unobstructed 3D WebGL Canvas */}
        <div className="relative flex-1 overflow-hidden">
          <ThreeCanvasHost
            ref={hostRef}
            building={project.building}
            customMaterials={materials}
            options={options}
            onSelect={handleSelect}
            onSceneVerified={setSceneVerification}
          />

          {/* Quiet Walkthrough Hint */}
          {(cameraMode === 'first_person' || cameraMode === 'free') && (
            <div className="pointer-events-none absolute left-4 top-3 rounded border border-[#2a2f3c] bg-[#0e1015]/90 px-3 py-1.5 text-[11px] text-[#d5d8df]">
              Use W A S D / Arrow keys to walk · Drag to look {cameraMode === 'free' ? '· Q/E height' : ''}
            </div>
          )}

          {/* Toggleable Architectural Validation Overlay */}
          {showValidationPanel && (
            <div className="absolute right-3 top-3 z-20 max-h-[300px] w-80 overflow-y-auto rounded border border-[#2d323e] bg-[#0e1015]/95 p-3 text-[11px] shadow-lg">
              <div className="mb-2 flex items-center justify-between border-b border-[#252934] pb-1.5">
                <span className="font-semibold text-[#eceae4]">Validation Issues ({validationReport.issues.length})</span>
                <button
                  type="button"
                  onClick={() => setShowValidationPanel(false)}
                  className="text-[#8c92a0] hover:text-[#eceae4]"
                >
                  Close
                </button>
              </div>
              {validationReport.connectivity && (
                <div className="mb-2 flex flex-wrap gap-3 rounded bg-[#141720] px-2 py-1.5 font-mono text-[10px] text-[#b4b9c4] tabular-nums">
                  <span>Entrances: {validationReport.connectivity.entranceOpeningIds.length}</span>
                  <span>
                    Reachable: {validationReport.connectivity.reachableRoomIds.length}/
                    {validationReport.connectivity.reachableRoomIds.length +
                      validationReport.connectivity.unreachableRoomIds.length}
                  </span>
                  <span>Review: {validationReport.connectivity.reviewDoorIds.length}</span>
                </div>
              )}
              <div className="space-y-2">
                {validationReport.issues.slice(0, 14).map((iss) => (
                  <div key={iss.id} className="rounded border border-[#20242e] bg-[#13161e] p-2">
                    <p
                      className={
                        iss.severity === 'error'
                          ? 'font-medium text-[#e89898]'
                          : iss.severity === 'warning'
                            ? 'font-medium text-[#e0c078]'
                            : 'font-medium text-[#8db8e8]'
                      }
                    >
                      {iss.message}
                    </p>
                    <p className="mt-0.5 text-[10px] text-[#858b99]">{iss.suggestion}</p>
                  </div>
                ))}
              </div>
              {sceneVerification && (
                <div
                  data-testid="scene-verification-section"
                  className="mt-2.5 border-t border-[#252934] pt-2"
                >
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="font-semibold text-[#eceae4]">
                      3D Scene ({sceneVerification.durationMs}ms)
                    </span>
                    <span
                      className={`font-mono text-[10px] ${
                        sceneVerification.errorCount > 0 ? 'text-[#e89898]' : 'text-[#8db89d]'
                      }`}
                    >
                      {sceneVerification.errorCount} Err · {sceneVerification.warningCount} Warn
                    </span>
                  </div>
                  <div className="mb-1.5 flex flex-wrap gap-2 rounded bg-[#141720] px-2 py-1 font-mono text-[10px] text-[#b4b9c4] tabular-nums">
                    <span>R:{sceneVerification.metrics.builtRoomSlabs}/{sceneVerification.metrics.canonicalRooms}</span>
                    <span>
                      W:{sceneVerification.metrics.builtUniqueWalls}/{sceneVerification.metrics.canonicalWalls} ({sceneVerification.metrics.builtWallSegments} seg)
                    </span>
                    <span>O:{sceneVerification.metrics.builtOpenings}/{sceneVerification.metrics.canonicalOpenings}</span>
                    <span>F:{sceneVerification.metrics.builtFurniture}/{sceneVerification.metrics.canonicalFurniture}</span>
                  </div>
                  {sceneVerification.issues.length > 0 ? (
                    <div className="space-y-1">
                      {sceneVerification.issues.slice(0, 8).map((si) => (
                        <div key={si.id} className="rounded border border-[#20242e] bg-[#13161e] px-2 py-1 text-[10px]">
                          <span className={si.severity === 'error' ? 'text-[#e89898]' : 'text-[#e0c078]'}>
                            [{si.category}] {si.message}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-[10px] text-[#8db89d]">All post-build 3D checks passed.</p>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Collapsible Bottom Control Dock (solid rgba, zero backdrop-blur over WebGL) */}
          <div className="absolute bottom-3 left-1/2 z-10 flex w-[calc(100%-24px)] max-w-[780px] -translate-x-1/2 flex-col items-center">
            <button
              type="button"
              onClick={() => setDockCollapsed((v) => !v)}
              className="mb-1 inline-flex items-center gap-1 rounded border border-[#2d323e] bg-[#101218] px-2.5 py-0.5 text-[10px] font-medium text-[#b3b8c4] hover:text-[#eceae4]"
            >
              {dockCollapsed ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
              {dockCollapsed ? 'Show Controls' : 'Hide Controls'}
            </button>

            {!dockCollapsed && (
              <div className="flex w-full flex-wrap items-center justify-center gap-2 rounded-md border border-[#2d323e] bg-[#101218]/95 px-3 py-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => setShowGrid((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 ${showGrid ? 'bg-[#252a36] text-[#c9a25e]' : 'text-[#8c92a0] hover:text-[#eceae4]'}`}
                >
                  <Grid className="h-3.5 w-3.5" aria-hidden="true" />
                  Grid
                </button>
                <button
                  type="button"
                  onClick={() => setShowLabels((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 ${showLabels ? 'bg-[#252a36] text-[#c9a25e]' : 'text-[#8c92a0] hover:text-[#eceae4]'}`}
                >
                  <Tag className="h-3.5 w-3.5" aria-hidden="true" />
                  Labels
                </button>
                <button
                  type="button"
                  onClick={() => setShowDimensions((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 ${showDimensions ? 'bg-[#252a36] text-[#c9a25e]' : 'text-[#8c92a0] hover:text-[#eceae4]'}`}
                >
                  <Ruler className="h-3.5 w-3.5" aria-hidden="true" />
                  Dims
                </button>
                <button
                  type="button"
                  onClick={() => setShowFurniture((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 ${showFurniture ? 'bg-[#252a36] text-[#c9a25e]' : 'text-[#8c92a0] hover:text-[#eceae4]'}`}
                >
                  <Sofa className="h-3.5 w-3.5" aria-hidden="true" />
                  Furniture
                </button>
                <button
                  type="button"
                  onClick={() => setShowRoof((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 ${showRoof ? 'bg-[#252a36] text-[#c9a25e]' : 'text-[#8c92a0] hover:text-[#eceae4]'}`}
                >
                  <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                  Roof
                </button>
                <button
                  type="button"
                  onClick={() => setCutaway((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 ${cutaway ? 'bg-[#c9a25e] text-[#0b0c0f]' : 'text-[#8c92a0] hover:text-[#eceae4]'}`}
                >
                  <Scissors className="h-3.5 w-3.5" aria-hidden="true" />
                  Cutaway
                </button>
                <button
                  type="button"
                  onClick={() => setShowAxes((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded px-2 py-1 ${showAxes ? 'bg-[#252a36] text-[#c9a25e]' : 'text-[#8c92a0] hover:text-[#eceae4]'}`}
                >
                  <Move className="h-3.5 w-3.5" aria-hidden="true" />
                  Axes
                </button>

                <label className="ml-1 inline-flex items-center gap-2 border-l border-[#2a2f3c] pl-2 text-[#969ba6]">
                  <Layers className="h-3.5 w-3.5 text-[#c9a25e]" aria-hidden="true" />
                  Explode
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={explodedAmount}
                    onChange={(e) => setExplodedAmount(Number(e.target.value))}
                    aria-label="Exploded floor separation"
                    className="w-20 accent-[#c9a25e]"
                  />
                </label>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Right CAD Properties Inspector */}
      <aside
        aria-label="Building properties inspector"
        className="flex w-full shrink-0 flex-col border-t border-[#252934] bg-[#0e1015] lg:w-80 lg:border-l lg:border-t-0"
      >
        <div className="flex border-b border-[#252934] px-2 pt-2">
          {([
            { id: 'building', label: 'Build' },
            { id: 'room', label: 'Room' },
            { id: 'furniture', label: 'Furn' },
            { id: 'materials', label: 'Mat' },
            { id: 'lighting', label: 'Light' },
          ] as const).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setInspectorTab(tab.id)}
              className={`flex-1 border-b-2 px-1 pb-2.5 text-[11px] font-medium transition-colors ${
                inspectorTab === tab.id
                  ? 'border-[#c9a25e] text-[#eceae4]'
                  : 'border-transparent text-[#858b99] hover:text-[#eceae4]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto p-4 text-[12px]">
          {inspectorTab === 'building' && (
            <div className="space-y-4">
              <div>
                <h2 className="text-[13px] font-semibold text-[#eceae4]">{project.name}</h2>
                <p className="mt-0.5 text-[11px] text-[#8c92a0]">{project.building.buildingType}</p>
              </div>

              <div className="grid grid-cols-2 gap-3 border-y border-[#20242e] py-3">
                <div>
                  <p className="text-[11px] text-[#7e8594]">Footprint</p>
                  <p className="mt-0.5 font-mono text-[#eceae4] tabular-nums">
                    {formatLength(project.building.footprint.width, project.building.units)} ×{' '}
                    {formatLength(project.building.footprint.depth, project.building.units)}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] text-[#7e8594]">Total area</p>
                  <p className="mt-0.5 font-mono text-[#eceae4] tabular-nums">
                    {formatArea(totalArea, project.building.units)}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] text-[#7e8594]">Floors</p>
                  <p className="mt-0.5 font-mono text-[#eceae4] tabular-nums">
                    {project.building.floors.length}
                  </p>
                </div>
                <div>
                  <p className="text-[11px] text-[#7e8594]">Scale status</p>
                  <p className="mt-0.5 text-[#c9a25e]">
                    {project.building.calibration.isCalibrated ? 'Calibrated' : 'Proportional'}
                  </p>
                </div>
              </div>

              <div>
                <p className="mb-2 text-[11px] font-medium text-[#c5cad3]">Camera Viewpoints</p>
                <div className="grid grid-cols-2 gap-2">
                  {(['hero', 'rear', 'side', 'top'] as const).map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => handleCameraPreset(preset)}
                      className="rounded border border-[#2d323e] bg-[#141720] px-3 py-1.5 capitalize text-[#d5d8df] hover:border-[#c9a25e]"
                    >
                      {preset} View
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <p className="mb-2 text-[11px] font-medium text-[#c5cad3]">Floor Stack</p>
                <div className="space-y-1.5">
                  {project.building.floors.map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setFloorFilter(f.id)}
                      className="flex w-full items-center justify-between rounded border border-[#232732] bg-[#141720] px-3 py-2 text-left hover:border-[#c9a25e]"
                    >
                      <span className="text-[#eceae4]">{f.name}</span>
                      <span className="font-mono text-[11px] text-[#8c92a0] tabular-nums">
                        +{f.elevation.toFixed(2)}m · {f.rooms.length} rm
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex items-center justify-between border-t border-[#20242e] pt-3 text-[#c5cad3]">
                <span>Show ceiling soffits</span>
                <input
                  type="checkbox"
                  checked={showCeilings}
                  onChange={(e) => setShowCeilings(e.target.checked)}
                  className="accent-[#c9a25e]"
                />
              </label>
            </div>
          )}

          {inspectorTab === 'room' && (
            <div className="space-y-4">
              {activeRoom ? (
                <>
                  <div>
                    <p className="text-[11px] text-[#c9a25e]">{activeRoom.floor.name}</p>
                    <h3 className="text-[14px] font-semibold text-[#eceae4]">{activeRoom.room.name}</h3>
                    <p className="mt-1 font-mono text-[11px] text-[#8c92a0] tabular-nums">
                      {formatArea(activeRoom.room.area, project.building.units)} · Height {activeRoom.room.height.toFixed(2)} m
                    </p>
                  </div>

                  <div className="space-y-3 border-t border-[#20242e] pt-3">
                    <div>
                      <label htmlFor="room-floor-mat" className="block text-[11px] text-[#969ba6]">
                        Floor material
                      </label>
                      <select
                        id="room-floor-mat"
                        value={activeRoom.room.floorMaterialId}
                        onChange={(e) => patchRoomMaterial(activeRoom.room.id, 'floorMaterialId', e.target.value)}
                        className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5 text-[12px]"
                      >
                        {materials.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name} ({m.category})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label htmlFor="room-wall-mat" className="block text-[11px] text-[#969ba6]">
                        Wall finish
                      </label>
                      <select
                        id="room-wall-mat"
                        value={activeRoom.room.wallMaterialId}
                        onChange={(e) => patchRoomMaterial(activeRoom.room.id, 'wallMaterialId', e.target.value)}
                        className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5 text-[12px]"
                      >
                        {materials.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <p className="text-[11px] leading-relaxed text-[#8c92a0]">
                    {activeRoom.room.notes || 'Click any room slab directly in the 3D viewport to inspect or swap materials.'}
                  </p>
                </>
              ) : (
                <p className="text-[#8c92a0]">Click a room inside the 3D viewport to inspect its properties.</p>
              )}
            </div>
          )}

          {inspectorTab === 'furniture' && (
            <div className="space-y-4">
              {activeFurniture ? (
                <>
                  <div>
                    <p className="text-[11px] text-[#c9a25e]">{activeFurniture.floor.name}</p>
                    <h3 className="text-[14px] font-semibold text-[#eceae4]">{activeFurniture.item.name}</h3>
                    <p className="mt-0.5 font-mono text-[11px] text-[#8c92a0] tabular-nums">
                      X {activeFurniture.item.position.x.toFixed(2)}m · Z {activeFurniture.item.position.z.toFixed(2)}m
                    </p>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    <button
                      type="button"
                      onClick={() => nudgeFurniture(activeFurniture.item.id, 0, -0.2)}
                      className="rounded border border-[#2d323e] bg-[#141720] py-1.5 text-[11px] hover:border-[#c9a25e]"
                    >
                      North
                    </button>
                    <button
                      type="button"
                      onClick={() => nudgeFurniture(activeFurniture.item.id, 0, 0, Math.PI / 4)}
                      className="inline-flex items-center justify-center gap-1 rounded border border-[#2d323e] bg-[#141720] py-1.5 text-[11px] hover:border-[#c9a25e]"
                    >
                      <RotateCw className="h-3 w-3" />
                      45°
                    </button>
                    <button
                      type="button"
                      onClick={() => nudgeFurniture(activeFurniture.item.id, 0, 0.2)}
                      className="rounded border border-[#2d323e] bg-[#141720] py-1.5 text-[11px] hover:border-[#c9a25e]"
                    >
                      South
                    </button>
                    <button
                      type="button"
                      onClick={() => nudgeFurniture(activeFurniture.item.id, -0.2, 0)}
                      className="rounded border border-[#2d323e] bg-[#141720] py-1.5 text-[11px] hover:border-[#c9a25e]"
                    >
                      West
                    </button>
                    <button
                      type="button"
                      onClick={() => nudgeFurniture(activeFurniture.item.id, 0.2, 0)}
                      className="rounded border border-[#2d323e] bg-[#141720] py-1.5 text-[11px] hover:border-[#c9a25e]"
                    >
                      East
                    </button>
                    <button
                      type="button"
                      onClick={() => deleteFurniture(activeFurniture.item.id)}
                      className="inline-flex items-center justify-center gap-1 rounded border border-[#4a2b2b] bg-[#211515] py-1.5 text-[11px] text-[#e89898]"
                    >
                      <Trash2 className="h-3 w-3" />
                      Del
                    </button>
                  </div>

                  {/* Custom GLB/GLTF Model Replacement */}
                  <div className="space-y-2 border-t border-[#20242e] pt-3">
                    <p className="text-[11px] font-medium text-[#c5cad3]">3D Asset Source</p>
                    <p className="text-[11px] text-[#8c92a0]">
                      {activeFurniture.item.customGlbName
                        ? `Custom GLB: ${activeFurniture.item.customGlbName}`
                        : 'Built-in sculpted procedural asset'}
                    </p>
                    <input
                      ref={glbInputRef}
                      type="file"
                      accept=".glb,.gltf"
                      className="hidden"
                      onChange={(e) => {
                        handleReplaceGlb(activeFurniture.item.id, e.target.files?.[0]);
                        e.target.value = '';
                      }}
                    />
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => glbInputRef.current?.click()}
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded border border-[#3a3324] bg-[#181611] px-2.5 py-1.5 text-[11px] text-[#c9a25e] hover:bg-[#231f16]"
                      >
                        <Upload className="h-3 w-3" aria-hidden="true" />
                        Replace with GLB
                      </button>
                      {activeFurniture.item.customGlbUrl && (
                        <button
                          type="button"
                          onClick={() => handleClearCustomGlb(activeFurniture.item.id)}
                          className="rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5 text-[11px] text-[#969ba6] hover:text-[#eceae4]"
                        >
                          Reset
                        </button>
                      )}
                    </div>
                    {glbStatus && <p className="text-[10px] text-[#c9a25e]">{glbStatus}</p>}
                  </div>
                </>
              ) : (
                <p className="text-[#8c92a0]">
                  Click any furniture item inside the 3D scene to reposition, rotate, or remove it.
                </p>
              )}
            </div>
          )}

          {inspectorTab === 'materials' && (
            <div className="space-y-4">
              <p className="text-[11px] text-[#8c92a0]">
                Update exterior facade finishes globally across the canonical building shell.
              </p>
              <div>
                <label htmlFor="ext-fac-mat" className="block text-[11px] text-[#969ba6]">
                  Exterior wall material
                </label>
                <select
                  id="ext-fac-mat"
                  value={project.building.exterior.facadeMaterialId}
                  onChange={(e) =>
                    onUpdateProject(
                      {
                        ...project,
                        building: {
                          ...project.building,
                          exterior: { ...project.building.exterior, facadeMaterialId: e.target.value },
                        },
                      },
                      true,
                    )
                  }
                  className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5 text-[12px]"
                >
                  {materials.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="ext-acc-mat" className="block text-[11px] text-[#969ba6]">
                  Accent louvers &amp; soffit
                </label>
                <select
                  id="ext-acc-mat"
                  value={project.building.exterior.accentCladdingMaterialId}
                  onChange={(e) =>
                    onUpdateProject(
                      {
                        ...project,
                        building: {
                          ...project.building,
                          exterior: { ...project.building.exterior, accentCladdingMaterialId: e.target.value },
                        },
                      },
                      true,
                    )
                  }
                  className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5 text-[12px]"
                >
                  {materials.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}

          {inspectorTab === 'lighting' && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-[#c5cad3]">
                <SlidersHorizontal className="h-3.5 w-3.5 text-[#c9a25e]" aria-hidden="true" />
                <span className="font-medium">Lighting &amp; Atmosphere</span>
              </div>
              <div>
                <label htmlFor="light-mood" className="block text-[11px] text-[#969ba6]">
                  Atmosphere preset
                </label>
                <select
                  id="light-mood"
                  value={project.building.lighting.mood}
                  onChange={(e) => updateLighting({ mood: e.target.value as LightingMood })}
                  className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5 text-[12px]"
                >
                  <option value="daylight">Daylight</option>
                  <option value="golden_hour">Golden Hour</option>
                  <option value="twilight">Architectural Twilight</option>
                  <option value="night">Night Illumination</option>
                  <option value="studio">Neutral Studio</option>
                </select>
              </div>
              <label className="block">
                <div className="flex justify-between text-[11px] text-[#969ba6]">
                  <span>Sun azimuth</span>
                  <span className="font-mono tabular-nums">{project.building.lighting.sunAzimuth}°</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={360}
                  value={project.building.lighting.sunAzimuth}
                  onChange={(e) => updateLighting({ sunAzimuth: Number(e.target.value) })}
                  className="mt-1 w-full accent-[#c9a25e]"
                />
              </label>
              <label className="block">
                <div className="flex justify-between text-[11px] text-[#969ba6]">
                  <span>Sun elevation</span>
                  <span className="font-mono tabular-nums">{project.building.lighting.sunElevation}°</span>
                </div>
                <input
                  type="range"
                  min={8}
                  max={82}
                  value={project.building.lighting.sunElevation}
                  onChange={(e) => updateLighting({ sunElevation: Number(e.target.value) })}
                  className="mt-1 w-full accent-[#c9a25e]"
                />
              </label>
              <label className="block">
                <div className="flex justify-between text-[11px] text-[#969ba6]">
                  <span>Exposure</span>
                  <span className="font-mono tabular-nums">{project.building.lighting.exposure.toFixed(2)}</span>
                </div>
                <input
                  type="range"
                  min={0.7}
                  max={1.55}
                  step={0.02}
                  value={project.building.lighting.exposure}
                  onChange={(e) => updateLighting({ exposure: Number(e.target.value) })}
                  className="mt-1 w-full accent-[#c9a25e]"
                />
              </label>
              <label className="block">
                <div className="flex justify-between text-[11px] text-[#969ba6]">
                  <span>Interior warmth</span>
                  <span className="font-mono tabular-nums">{project.building.lighting.interiorWarmth.toFixed(2)}</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={2}
                  step={0.05}
                  value={project.building.lighting.interiorWarmth}
                  onChange={(e) => updateLighting({ interiorWarmth: Number(e.target.value) })}
                  className="mt-1 w-full accent-[#c9a25e]"
                />
              </label>

              {/* Optional Custom HDRI Environment Map (.hdr) */}
              <div className="space-y-2 border-t border-[#20242e] pt-3">
                <p className="text-[11px] font-medium text-[#c5cad3]">HDRI Environment Lighting</p>
                <input
                  ref={hdriInputRef}
                  type="file"
                  accept=".hdr"
                  className="hidden"
                  onChange={(e) => {
                    handleHdriUpload(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => hdriInputRef.current?.click()}
                    className="inline-flex flex-1 items-center justify-center gap-1.5 rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5 text-[11px] text-[#d5d8df] hover:border-[#c9a25e]"
                  >
                    <Upload className="h-3 w-3 text-[#c9a25e]" aria-hidden="true" />
                    Load .HDR Map
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      hostRef.current?.resetEnvironment();
                      setHdriStatus('Studio PMREM active');
                    }}
                    className="rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5 text-[11px] text-[#969ba6] hover:text-[#eceae4]"
                  >
                    Reset
                  </button>
                </div>
                {hdriStatus && <p className="text-[10px] text-[#8db89d]">{hdriStatus}</p>}
              </div>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
};
