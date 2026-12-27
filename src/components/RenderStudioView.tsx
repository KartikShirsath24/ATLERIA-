import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  Cpu,
  Download,
  Film,
  Layers,
  Plus,
  ServerOff,
  Trash2,
} from 'lucide-react';
import { getCyclesPresetParams } from '../adapters/blenderAdapter';
import { DEFAULT_MATERIALS } from '../data/materials';
import { ViewportOptions } from '../engine/AlteriaViewport';
import {
  CanonicalQualityTier,
  LightingMood,
  Project,
  ProjectSummary,
  RenderCapture,
  RendererHardwareProfile,
  RenderingEngineType,
  RenderJobRecord,
  RenderOutputPurpose,
} from '../types/architecture';
import {
  createRenderJob,
  deleteRenderJob,
  fetchBlenderBundle,
  fetchIntegrationsStatus,
  fetchRenderJobs,
  IntegrationStatus,
  triggerDownload,
} from '../utils/api';
import { validateArchitecture } from '../utils/architecturalValidator';
import { computeRoomBounds } from '../utils/geometryMath';
import {
  buildRoomCameraPreset,
  fovToFocalLengthMm,
  getActiveRevisionInfo,
  getCanonicalCameras,
  normalizeQualityTier,
} from '../utils/sceneRevision';
import { ThreeCanvasHost, ThreeCanvasHostHandle } from './ThreeCanvasHost';

interface RenderStudioViewProps {
  project: Project;
  projects?: ProjectSummary[];
  onSwitchProject?: (id: string) => void;
  onUpdateProject: (p: Project, persist?: boolean) => void;
}

const PURPOSE_LABELS: Record<RenderOutputPurpose, string> = {
  exterior_arch: 'Exterior Architectural',
  interior_luxury: 'Luxury Interior',
  aerial: 'Aerial Site View',
  room_specific: 'Room-Specific',
  presentation: 'Property Presentation',
};

const QUALITY_DESCRIPTIONS: Record<CanonicalQualityTier, { three: string; cycles: string }> = {
  draft: {
    three: 'DPR 1.0 · 512px PCF shadows · Fast editing',
    cycles: '1280×720 · 64 samples · Denoised draft',
  },
  high: {
    three: 'DPR ≤1.5 · 1024px Soft shadows · Balanced PBR',
    cycles: '1920×1080 · 256 samples · Production HD',
  },
  preview: {
    three: 'DPR ≤2.0 · 2048px Soft shadows · Max WebGL',
    cycles: '3840×2160 · 512 samples · 4K ArchViz',
  },
};

export const RenderStudioView: React.FC<RenderStudioViewProps> = ({
  project,
  projects = [],
  onSwitchProject,
  onUpdateProject,
}) => {
  const hostRef = useRef<ThreeCanvasHostHandle | null>(null);

  const [floorId, setFloorId] = useState<string>('all');
  const [roomId, setRoomId] = useState<string>('none');
  const [engine, setEngine] = useState<RenderingEngineType>('threejs');
  const [purpose, setPurpose] = useState<RenderOutputPurpose>('exterior_arch');
  const [outputFormat, setOutputFormat] = useState<'png' | 'jpeg'>('png');
  const [label, setLabel] = useState('Exterior Hero View');
  const [statusMsg, setStatusMsg] = useState('');
  const [bottomTab, setBottomTab] = useState<'renders' | 'jobs'>('renders');
  const [integrations, setIntegrations] = useState<IntegrationStatus | null>(null);
  const [jobs, setJobs] = useState<RenderJobRecord[]>([]);
  const [hwProfile, setHwProfile] = useState<RendererHardwareProfile | null>(null);
  const [busy, setBusy] = useState(false);

  const revInfo = useMemo(() => getActiveRevisionInfo(project.building), [project.building]);
  const validation = useMemo(() => validateArchitecture(project.building), [project.building]);
  const cameras = useMemo(() => getCanonicalCameras(project.building), [project.building]);
  const [selectedCameraId, setSelectedCameraId] = useState<string>(cameras[0]?.id ?? 'cam-hero');

  const qualityTier = normalizeQualityTier(project.building.renderQuality);
  const materials = project.customMaterials.length > 0 ? project.customMaterials : DEFAULT_MATERIALS;

  const refreshMeta = useCallback(() => {
    fetchIntegrationsStatus().then(setIntegrations).catch(() => null);
    fetchRenderJobs(project.id).then(setJobs).catch(() => null);
  }, [project.id]);

  useEffect(() => {
    refreshMeta();
    const t = window.setTimeout(() => {
      setHwProfile(hostRef.current?.getHardwareProfile() ?? null);
    }, 350);
    return () => window.clearTimeout(t);
  }, [refreshMeta, qualityTier]);

  useEffect(() => {
    if (!cameras.some((c) => c.id === selectedCameraId) && cameras[0]) {
      setSelectedCameraId(cameras[0].id);
    }
  }, [cameras, selectedCameraId]);

  const availableRooms = useMemo(() => {
    const targetFloors =
      floorId === 'all'
        ? project.building.floors
        : project.building.floors.filter((f) => f.id === floorId);
    return targetFloors.flatMap((f) => f.rooms.map((r) => ({ floor: f, room: r })));
  }, [project.building.floors, floorId]);

  const activeRoomFocus = useMemo(() => {
    if (roomId === 'none') return null;
    const hit = availableRooms.find((x) => x.room.id === roomId);
    if (!hit) return null;
    const b = computeRoomBounds(hit.room.boundary);
    return {
      centerX: b.centerX,
      centerZ: b.centerZ,
      elevation: hit.floor.elevation,
      width: b.width,
      depth: b.depth,
    };
  }, [availableRooms, roomId]);

  const viewportOptions = useMemo<ViewportOptions>(
    () => ({
      visibleFloorIds: floorId === 'all' ? undefined : [floorId],
      showRoof: floorId === 'all' && roomId === 'none',
      showCeilings: roomId === 'none',
      showFurniture: true,
      showGrid: false,
      showAxes: false,
      showLabels: false,
      showDimensions: false,
      explodedAmount: 0,
      cutaway: roomId !== 'none',
      cameraMode: 'orbit',
      focusRoomBounds: activeRoomFocus,
    }),
    [floorId, roomId, activeRoomFocus],
  );

  const activeCamera = cameras.find((c) => c.id === selectedCameraId) ?? cameras[0];
  const blenderConfigured = Boolean(integrations?.blenderWorker.enabled);
  const higgsfieldConfigured = Boolean(integrations?.higgsfield.enabled);
  const cyclesParams = getCyclesPresetParams(qualityTier);

  const handleSelectCamera = (camId: string) => {
    setSelectedCameraId(camId);
    const cam = cameras.find((c) => c.id === camId);
    if (!cam) return;
    setPurpose(cam.purpose);
    setLabel(`${cam.name}`);
    if (cam.floorId && cam.roomId) {
      setFloorId(cam.floorId);
      setRoomId(cam.roomId);
    } else {
      setRoomId('none');
      hostRef.current?.applyCameraPreset(cam);
    }
  };

  const handleSelectRoom = (nextRoomId: string) => {
    setRoomId(nextRoomId);
    if (nextRoomId === 'none') {
      setPurpose('exterior_arch');
      return;
    }
    const found = availableRooms.find((x) => x.room.id === nextRoomId);
    if (found) {
      setFloorId(found.floor.id);
      setPurpose('room_specific');
      setLabel(`${found.room.name} View`);
      const roomCam = buildRoomCameraPreset(project.building, found.floor.id, found.room.id);
      if (roomCam) {
        hostRef.current?.applyCameraPreset(roomCam);
      }
    }
  };

  const handleSaveCurrentCamera = () => {
    const camState = hostRef.current?.getCurrentCameraState();
    if (!camState) return;
    const newCam = {
      id: `cam-${Date.now().toString(36)}`,
      name: label.trim() || `Saved View ${cameras.length + 1}`,
      purpose,
      position: camState.position,
      target: camState.target,
      fov: camState.fov,
      focalLengthMm: fovToFocalLengthMm(camState.fov),
      floorId: floorId === 'all' ? undefined : floorId,
      roomId: roomId === 'none' ? undefined : roomId,
    };
    const nextCameras = [...cameras, newCam];
    onUpdateProject(
      {
        ...project,
        building: { ...project.building, cameras: nextCameras },
      },
      true,
    );
    setSelectedCameraId(newCam.id);
    setStatusMsg(`Saved canonical camera "${newCam.name}" for both Three.js & Blender.`);
  };

  const handleStartThreeJsRender = async () => {
    setBusy(true);
    setStatusMsg('');
    try {
      const mime = outputFormat === 'jpeg' ? 'image/jpeg' : 'image/png';
      const dataUrl = hostRef.current?.captureImage(mime, 0.94);
      if (!dataUrl) throw new Error('Viewport unavailable for capture.');
      const resLabel =
        qualityTier === 'preview' ? 'Viewport Max' : qualityTier === 'draft' ? 'Viewport Draft' : 'Viewport High';
      const capture: RenderCapture = {
        id: `ren-${Date.now().toString(36)}`,
        label: label.trim() || 'Real-Time Preview',
        engine: 'threejs',
        viewType: roomId !== 'none' ? 'interior' : purpose === 'aerial' ? 'aerial' : 'exterior',
        purpose,
        quality: qualityTier,
        lightingMood: project.building.lighting.mood,
        cameraId: activeCamera?.id,
        cameraName: activeCamera?.name,
        floorId: floorId === 'all' ? undefined : floorId,
        roomId: roomId === 'none' ? undefined : roomId,
        revisionId: revInfo.revisionId,
        format: outputFormat,
        dataUrl,
        createdAt: new Date().toISOString(),
        resolution: resLabel,
      };
      onUpdateProject({ ...project, renders: [capture, ...project.renders].slice(0, 16) }, true);
      const { job } = await createRenderJob({
        projectId: project.id,
        label: capture.label,
        engine: 'threejs',
        purpose,
        quality: qualityTier,
        outputFormat,
        cameraId: activeCamera?.id,
        cameraName: activeCamera?.name,
        floorId: floorId === 'all' ? undefined : floorId,
        roomId: roomId === 'none' ? undefined : roomId,
        resolution: resLabel,
      });
      setJobs((prev) => [job, ...prev]);
      setStatusMsg(`Captured real-time preview (${revInfo.revisionId}).`);
      setBottomTab('renders');
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Capture failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleStartBlenderRender = async () => {
    setBusy(true);
    setStatusMsg('');
    try {
      const { job } = await createRenderJob({
        projectId: project.id,
        label: label.trim() || `${PURPOSE_LABELS[purpose]} (Cycles)`,
        engine: 'blender_cycles',
        purpose,
        quality: qualityTier,
        outputFormat,
        cameraId: activeCamera?.id,
        cameraName: activeCamera?.name,
        floorId: floorId === 'all' ? undefined : floorId,
        roomId: roomId === 'none' ? undefined : roomId,
      });
      setJobs((prev) => [job, ...prev]);
      setBottomTab('jobs');
      setStatusMsg(`Queued Cycles job ${job.id} (${revInfo.revisionId}).`);
    } catch (err) {
      const e = err as Error & { job?: RenderJobRecord };
      if (e.job) setJobs((prev) => [e.job!, ...prev]);
      setBottomTab('jobs');
      setStatusMsg(e.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadBlenderBundle = async () => {
    setBusy(true);
    try {
      const bundle = await fetchBlenderBundle(project.id, {
        quality: qualityTier,
        purpose,
        format: outputFormat,
        cameraId: activeCamera?.id,
      });
      const slug = project.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
      triggerDownload(bundle.pythonScript, `${slug}_${bundle.revisionId}_cycles.py`, 'text/x-python;charset=utf-8');
      triggerDownload(
        JSON.stringify({ job: bundle.job, revisionId: bundle.revisionId, checksum: bundle.checksum }, null, 2),
        `${slug}_${bundle.revisionId}_cycles_manifest.json`,
        'application/json',
      );
      setStatusMsg(`Exported Blender Cycles bundle (.py + manifest) for ${bundle.revisionId}.`);
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Failed to export Blender bundle.');
    } finally {
      setBusy(false);
    }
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

  return (
    <div className="flex h-[calc(100vh-3.5rem)] w-full flex-col overflow-hidden bg-[#0b0c0f] lg:flex-row">
      {/* Main Interactive Viewport + Bottom Strip */}
      <div className="flex min-h-[380px] flex-1 flex-col overflow-hidden">
        {/* Compact Dual-Pipeline Status Bar */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#20242e] bg-[#0d0f14] px-4 py-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-3">
            <span
              className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 font-medium ${
                engine === 'threejs'
                  ? 'border-[#335042] bg-[#101c17] text-[#7cc29e]'
                  : 'border-[#544425] bg-[#1b160d] text-[#d9b56f]'
              }`}
            >
              {engine === 'threejs' ? (
                <>
                  <Cpu className="h-3 w-3" aria-hidden="true" />
                  Real-Time Preview · Three.js WebGL
                </>
              ) : (
                <>
                  <Layers className="h-3 w-3" aria-hidden="true" />
                  Offline Final · Blender Cycles ({blenderConfigured ? 'Worker Online' : 'Not Configured'})
                </>
              )}
            </span>
            <span className="font-mono text-[#969ba6]">
              Rev #{revInfo.revision} · {revInfo.revisionId}
            </span>
            <span
              className={`inline-flex items-center gap-1 font-mono ${
                validation.errorCount > 0 ? 'text-[#e89898]' : 'text-[#8db89d]'
              }`}
            >
              {validation.errorCount > 0 ? (
                <AlertTriangle className="h-3 w-3" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
              )}
              {validation.errorCount > 0
                ? `${validation.errorCount} Err`
                : `Valid (${validation.warningCount} Warn)`}
            </span>
          </div>
          {hwProfile && (
            <div className="hidden items-center gap-3 font-mono text-[10px] text-[#7e8594] 2xl:flex">
              <span>DPR {hwProfile.pixelRatio.toFixed(2)}</span>
              <span>Shadow {hwProfile.isSoftwareGl ? 'Off (SW)' : `${hwProfile.shadowMapSize}px`}</span>
              <span>ACES Filmic</span>
              <span>{hwProfile.environmentSource === 'custom_hdri' ? 'Custom HDRI' : 'Room PMREM'}</span>
            </div>
          )}
        </div>

        {/* Interactive 3D Preview */}
        <div className="relative flex-1 overflow-hidden">
          <ThreeCanvasHost
            ref={hostRef}
            building={project.building}
            customMaterials={materials}
            options={viewportOptions}
          />
          <div className="pointer-events-none absolute left-4 top-3 rounded border border-[#252934] bg-[#0e1015]/90 px-2.5 py-1 text-[10px] text-[#aeb4c0]">
            Interactive viewport always runs real-time Three.js preview — offline Cycles requires an external Blender worker.
          </div>
          <div className="absolute bottom-3 left-4 flex flex-wrap items-center gap-1.5">
            {cameras.slice(0, 5).map((cam) => (
              <button
                key={cam.id}
                type="button"
                onClick={() => handleSelectCamera(cam.id)}
                className={`rounded border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  selectedCameraId === cam.id
                    ? 'border-[#c9a25e] bg-[#1e1a12] text-[#f0dec0]'
                    : 'border-[#2d323e] bg-[#0e1015]/95 text-[#d5d8df] hover:border-[#c9a25e]'
                }`}
              >
                {cam.name}
              </button>
            ))}
          </div>
        </div>

        {/* Saved Renders & Job Queue Drawer */}
        <div className="border-t border-[#252934] bg-[#0f1116] px-4 py-2.5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setBottomTab('renders')}
                className={`pb-0.5 font-medium ${
                  bottomTab === 'renders'
                    ? 'border-b border-[#c9a25e] text-[#eceae4]'
                    : 'text-[#8c92a0] hover:text-[#d5d8df]'
                }`}
              >
                Saved Images ({project.renders.length})
              </button>
              <button
                type="button"
                onClick={() => setBottomTab('jobs')}
                className={`pb-0.5 font-medium ${
                  bottomTab === 'jobs'
                    ? 'border-b border-[#c9a25e] text-[#eceae4]'
                    : 'text-[#8c92a0] hover:text-[#d5d8df]'
                }`}
              >
                Render Jobs ({jobs.length})
              </button>
            </div>
            {statusMsg && <span className="truncate text-[#c9a25e]">{statusMsg}</span>}
          </div>

          {bottomTab === 'renders' ? (
            <div className="flex gap-3 overflow-x-auto pb-1">
              {project.renders.map((r) => (
                <div
                  key={r.id}
                  className="group relative w-44 shrink-0 overflow-hidden rounded border border-[#252934] bg-[#141720]"
                >
                  <img src={r.dataUrl} alt={r.label} className="h-20 w-full object-cover" />
                  <div className="flex items-center justify-between px-2 py-1">
                    <div className="min-w-0">
                      <p className="truncate text-[10px] font-medium text-[#d5d8df]">{r.label}</p>
                      <p className="truncate font-mono text-[9px] text-[#7e8594]">
                        {r.engine === 'blender_cycles' ? 'Cycles' : 'Three.js'} · {r.revisionId ?? 'rev-1'}
                      </p>
                    </div>
                    <div className="flex items-center gap-1 pl-1">
                      <button
                        type="button"
                        aria-label={`Download ${r.label}`}
                        onClick={() =>
                          triggerDownload(
                            r.dataUrl,
                            `${r.label.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_${r.revisionId ?? 'rev'}.${r.format ?? 'png'}`,
                          )
                        }
                        className="text-[#8c92a0] hover:text-[#c9a25e]"
                      >
                        <Download className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete ${r.label}`}
                        onClick={() =>
                          onUpdateProject(
                            { ...project, renders: project.renders.filter((x) => x.id !== r.id) },
                            true,
                          )
                        }
                        className="text-[#8c92a0] hover:text-[#e89898]"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                </div>
              ))}
              {project.renders.length === 0 && (
                <p className="py-4 text-[12px] text-[#747b8a]">
                  Select a camera or room and click Capture Real-Time Preview to save images linked to {revInfo.revisionId}.
                </p>
              )}
            </div>
          ) : (
            <div className="max-h-28 overflow-y-auto">
              {jobs.length === 0 ? (
                <p className="py-3 text-[12px] text-[#747b8a]">No render jobs recorded for this building yet.</p>
              ) : (
                <table className="w-full text-left text-[11px]">
                  <thead className="border-b border-[#20242e] text-[10px] text-[#7e8594]">
                    <tr>
                      <th className="py-1 pr-3 font-medium">Job</th>
                      <th className="py-1 pr-3 font-medium">Engine</th>
                      <th className="py-1 pr-3 font-medium">Revision</th>
                      <th className="py-1 pr-3 font-medium">Spec</th>
                      <th className="py-1 pr-3 font-medium">Status</th>
                      <th className="py-1 text-right font-medium" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1b1f28]">
                    {jobs.map((j) => (
                      <tr key={j.id} className="text-[#cfd3dc]">
                        <td className="py-1.5 pr-3 font-medium">{j.label}</td>
                        <td className="py-1.5 pr-3 font-mono text-[10px]">
                          {j.engine === 'blender_cycles' ? 'Blender Cycles' : 'Three.js'}
                        </td>
                        <td className="py-1.5 pr-3 font-mono text-[10px] text-[#969ba6]">{j.revisionId}</td>
                        <td className="py-1.5 pr-3 font-mono text-[10px] text-[#969ba6]">
                          {j.resolution} {j.samples ? `· ${j.samples}spp` : ''}
                        </td>
                        <td className="py-1.5 pr-3">
                          <span
                            className={`font-mono text-[10px] ${
                              j.status === 'completed'
                                ? 'text-[#7cc29e]'
                                : j.status === 'unavailable' || j.status === 'failed'
                                  ? 'text-[#e0a27a]'
                                  : 'text-[#c9a25e]'
                            }`}
                          >
                            {j.status}
                          </span>
                        </td>
                        <td className="py-1.5 text-right">
                          <button
                            type="button"
                            aria-label={`Remove job ${j.label}`}
                            onClick={async () => {
                              await deleteRenderJob(j.id).catch(() => null);
                              setJobs((prev) => prev.filter((x) => x.id !== j.id));
                            }}
                            className="text-[#7e8594] hover:text-[#e89898]"
                          >
                            <Trash2 className="inline h-3 w-3" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right Control Inspector */}
      <aside className="w-full shrink-0 overflow-y-auto border-t border-[#252934] bg-[#0e1015] p-5 lg:w-96 lg:border-l lg:border-t-0">
        <h1 className="text-[18px] font-semibold text-[#eceae4]">Render Studio</h1>
        <p className="mt-1 text-[12px] text-[#969ba6]">
          Dual pipeline powered by canonical revision <span className="font-mono text-[#c9a25e]">{revInfo.revisionId}</span>.
        </p>

        <div className="mt-4 space-y-3.5 text-[12px]">
          {/* 1. Select Building */}
          {projects.length > 0 && onSwitchProject && (
            <div>
              <label htmlFor="ren-building" className="block text-[11px] text-[#969ba6]">
                1. Building
              </label>
              <select
                id="ren-building"
                value={project.id}
                onChange={(e) => onSwitchProject(e.target.value)}
                className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* 2 & 3. Floor & Room */}
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label htmlFor="ren-floor" className="block text-[11px] text-[#969ba6]">
                2. Floor
              </label>
              <select
                id="ren-floor"
                value={floorId}
                onChange={(e) => {
                  setFloorId(e.target.value);
                  setRoomId('none');
                }}
                className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2 py-1.5 text-[11px]"
              >
                <option value="all">All Floors</option>
                {project.building.floors.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="ren-room" className="block text-[11px] text-[#969ba6]">
                3. Room
              </label>
              <select
                id="ren-room"
                value={roomId}
                onChange={(e) => handleSelectRoom(e.target.value)}
                className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2 py-1.5 text-[11px]"
              >
                <option value="none">Whole Building</option>
                {availableRooms.map(({ floor, room }) => (
                  <option key={room.id} value={room.id}>
                    {floor.level === 0 ? 'GF' : `F${floor.level}`} · {room.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* 4. Camera */}
          <div>
            <div className="flex items-center justify-between">
              <label htmlFor="ren-camera" className="text-[11px] text-[#969ba6]">
                4. Shared Camera ({activeCamera?.focalLengthMm ?? 33}mm)
              </label>
              <button
                type="button"
                onClick={handleSaveCurrentCamera}
                className="inline-flex items-center gap-1 text-[10px] font-medium text-[#c9a25e] hover:text-[#e3c485]"
              >
                <Plus className="h-3 w-3" aria-hidden="true" />
                Save Framing
              </button>
            </div>
            <select
              id="ren-camera"
              value={selectedCameraId}
              onChange={(e) => handleSelectCamera(e.target.value)}
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5"
            >
              {cameras.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.focalLengthMm}mm · {PURPOSE_LABELS[c.purpose]})
                </option>
              ))}
            </select>
          </div>

          {/* 5. Rendering Engine */}
          <div>
            <span className="block text-[11px] text-[#969ba6]">5. Rendering Engine</span>
            <div className="mt-1 grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => setEngine('threejs')}
                className={`rounded border px-2.5 py-2 text-left text-[11px] transition-colors ${
                  engine === 'threejs'
                    ? 'border-[#c9a25e] bg-[#1b1710] text-[#f0dec0]'
                    : 'border-[#252934] bg-[#141720] text-[#969ba6] hover:text-[#eceae4]'
                }`}
              >
                <div className="font-semibold">Three.js</div>
                <div className="text-[10px] opacity-80">Real-Time WebGL</div>
              </button>
              <button
                type="button"
                onClick={() => setEngine('blender_cycles')}
                className={`rounded border px-2.5 py-2 text-left text-[11px] transition-colors ${
                  engine === 'blender_cycles'
                    ? 'border-[#c9a25e] bg-[#1b1710] text-[#f0dec0]'
                    : 'border-[#252934] bg-[#141720] text-[#969ba6] hover:text-[#eceae4]'
                }`}
              >
                <div className="font-semibold">Blender Cycles</div>
                <div className="text-[10px] opacity-80">
                  {blenderConfigured ? 'Worker Online' : 'Not Configured'}
                </div>
              </button>
            </div>
          </div>

          {/* 6. Quality Preset */}
          <div>
            <label htmlFor="ren-quality" className="block text-[11px] text-[#969ba6]">
              6. Quality Preset
            </label>
            <select
              id="ren-quality"
              value={qualityTier}
              onChange={(e) =>
                onUpdateProject(
                  {
                    ...project,
                    building: {
                      ...project.building,
                      renderQuality: e.target.value as CanonicalQualityTier,
                    },
                  },
                  true,
                )
              }
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5"
            >
              <option value="draft">Draft — Performance</option>
              <option value="high">High — Balanced</option>
              <option value="preview">Preview — Maximum Quality</option>
            </select>
            <p className="mt-1 font-mono text-[10px] text-[#7e8594]">
              {engine === 'threejs'
                ? QUALITY_DESCRIPTIONS[qualityTier].three
                : QUALITY_DESCRIPTIONS[qualityTier].cycles}
            </p>
          </div>

          {/* Purpose, Title & Output Format */}
          <div className="grid grid-cols-2 gap-2.5">
            <div>
              <label htmlFor="ren-purpose" className="block text-[11px] text-[#969ba6]">
                Output Type
              </label>
              <select
                id="ren-purpose"
                value={purpose}
                onChange={(e) => setPurpose(e.target.value as RenderOutputPurpose)}
                className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2 py-1.5 text-[11px]"
              >
                {Object.entries(PURPOSE_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="ren-format" className="block text-[11px] text-[#969ba6]">
                Format
              </label>
              <select
                id="ren-format"
                value={outputFormat}
                onChange={(e) => setOutputFormat(e.target.value as 'png' | 'jpeg')}
                className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2 py-1.5 text-[11px]"
              >
                <option value="png">PNG (Lossless)</option>
                <option value="jpeg">JPEG (Compact)</option>
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="ren-label" className="block text-[11px] text-[#969ba6]">
              Render Title
            </label>
            <input
              id="ren-label"
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5"
            />
          </div>

          {/* 7. Lighting Controls */}
          <div className="border-t border-[#20242e] pt-3">
            <label htmlFor="ren-mood" className="block text-[11px] text-[#969ba6]">
              7. Lighting Atmosphere
            </label>
            <select
              id="ren-mood"
              value={project.building.lighting.mood}
              onChange={(e) => updateLighting({ mood: e.target.value as LightingMood })}
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5"
            >
              <option value="daylight">Daylight</option>
              <option value="golden_hour">Golden Hour</option>
              <option value="twilight">Architectural Twilight</option>
              <option value="night">Night Illumination</option>
              <option value="studio">Neutral Studio</option>
            </select>

            <div className="mt-2.5 space-y-2">
              <div>
                <div className="flex justify-between text-[10px] text-[#8c92a0]">
                  <span>Sun Azimuth</span>
                  <span className="font-mono">{project.building.lighting.sunAzimuth}°</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={360}
                  value={project.building.lighting.sunAzimuth}
                  onChange={(e) => updateLighting({ sunAzimuth: Number(e.target.value) })}
                  className="w-full accent-[#c9a25e]"
                />
              </div>
              <div>
                <div className="flex justify-between text-[10px] text-[#8c92a0]">
                  <span>Sun Elevation</span>
                  <span className="font-mono">{project.building.lighting.sunElevation}°</span>
                </div>
                <input
                  type="range"
                  min={8}
                  max={82}
                  value={project.building.lighting.sunElevation}
                  onChange={(e) => updateLighting({ sunElevation: Number(e.target.value) })}
                  className="w-full accent-[#c9a25e]"
                />
              </div>
              <div>
                <div className="flex justify-between text-[10px] text-[#8c92a0]">
                  <span>Exposure</span>
                  <span className="font-mono">{project.building.lighting.exposure.toFixed(2)}</span>
                </div>
                <input
                  type="range"
                  min={0.5}
                  max={1.8}
                  step={0.05}
                  value={project.building.lighting.exposure}
                  onChange={(e) => updateLighting({ exposure: Number(e.target.value) })}
                  className="w-full accent-[#c9a25e]"
                />
              </div>
            </div>
          </div>

          {/* 8. Execute Render */}
          {engine === 'threejs' ? (
            <button
              type="button"
              disabled={busy}
              onClick={handleStartThreeJsRender}
              className="flex w-full items-center justify-center gap-2 rounded bg-[#c9a25e] px-4 py-2.5 text-[12px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577] disabled:opacity-50"
            >
              <Camera className="h-4 w-4" aria-hidden="true" />
              Capture Real-Time Preview
            </button>
          ) : (
            <div className="space-y-2">
              {!blenderConfigured && (
                <div className="flex items-start gap-2 rounded border border-[#3d311e] bg-[#17130d] p-2.5 text-[11px] leading-relaxed text-[#d9b56f]">
                  <ServerOff className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    Blender worker is not configured on this server. Offline final rendering is disabled until{' '}
                    <span className="font-mono">BLENDER_WORKER_URL</span> is set.
                  </span>
                </div>
              )}
              <button
                type="button"
                disabled={busy || !blenderConfigured}
                onClick={handleStartBlenderRender}
                className="flex w-full items-center justify-center gap-2 rounded bg-[#c9a25e] px-4 py-2.5 text-[12px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577] disabled:cursor-not-allowed disabled:bg-[#2a2e38] disabled:text-[#7e8594]"
              >
                <Layers className="h-4 w-4" aria-hidden="true" />
                {blenderConfigured
                  ? `Submit Cycles Render (${cyclesParams.samples} spp)`
                  : 'Offline Final Render Disabled'}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleDownloadBlenderBundle}
                className="w-full rounded border border-[#2d323e] bg-[#141720] px-3 py-2 text-[11px] font-medium text-[#eceae4] hover:border-[#c9a25e]"
              >
                Export Cycles Bundle (.py + manifest JSON)
              </button>
            </div>
          )}

          {/* Optional Higgsfield Video Adapter Card */}
          <div className="border-t border-[#20242e] pt-3">
            <div className="flex items-center justify-between text-[11px]">
              <span className="inline-flex items-center gap-1.5 font-medium text-[#cfd3dc]">
                <Film className="h-3.5 w-3.5 text-[#8c92a0]" aria-hidden="true" />
                Higgsfield Video
              </span>
              <span className="font-mono text-[10px] text-[#8c92a0]">
                {higgsfieldConfigured ? 'Configured' : 'Disabled'}
              </span>
            </div>
            <p className="mt-1 text-[10px] leading-relaxed text-[#747b8a]">
              {higgsfieldConfigured
                ? 'Optional video provider credentials detected in server environment.'
                : 'No API key configured (HIGGSFIELD_API_KEY). Video generation stays disabled — no simulated videos.'}
            </p>
          </div>
        </div>
      </aside>
    </div>
  );
};
