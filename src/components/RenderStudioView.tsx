import React, { useMemo, useRef, useState } from 'react';
import { Camera, Download, Trash2 } from 'lucide-react';
import { DEFAULT_MATERIALS } from '../data/materials';
import { LightingMood, Project, RenderCapture, RenderQualityPreset } from '../types/architecture';
import { triggerDownload } from '../utils/api';
import { createBlenderJobManifest } from '../utils/blenderExporter';
import { ThreeCanvasHost, ThreeCanvasHostHandle } from './ThreeCanvasHost';
import { ViewportOptions } from '../engine/AlteriaViewport';

interface RenderStudioViewProps {
  project: Project;
  onUpdateProject: (p: Project, persist?: boolean) => void;
}

export const RenderStudioView: React.FC<RenderStudioViewProps> = ({
  project,
  onUpdateProject,
}) => {
  const hostRef = useRef<ThreeCanvasHostHandle | null>(null);
  const [label, setLabel] = useState('Exterior Hero View');
  const [format, setFormat] = useState<'image/png' | 'image/jpeg'>('image/png');
  const [statusMsg, setStatusMsg] = useState('');

  const materials = project.customMaterials.length > 0 ? project.customMaterials : DEFAULT_MATERIALS;
  const viewportOptions = useMemo<ViewportOptions>(
    () => ({
      showRoof: true,
      showCeilings: true,
      showFurniture: true,
      showGrid: false,
      showAxes: false,
      showLabels: false,
      showDimensions: false,
      explodedAmount: 0,
      cutaway: false,
      cameraMode: 'orbit',
    }),
    [],
  );

  const handleCapture = () => {
    const dataUrl = hostRef.current?.captureImage(format, 0.94);
    if (!dataUrl) return;
    const capture: RenderCapture = {
      id: `ren-${Date.now().toString(36)}`,
      label: label.trim() || 'Studio Render',
      viewType: 'exterior',
      quality: project.building.renderQuality,
      lightingMood: project.building.lighting.mood,
      dataUrl,
      createdAt: new Date().toISOString(),
      resolution: 'Viewport native',
    };
    const updatedRenders = [capture, ...project.renders].slice(0, 12);
    onUpdateProject({ ...project, renders: updatedRenders }, true);
    setStatusMsg(`Captured "${capture.label}" from live 3D scene.`);
  };

  const handleDownloadBlenderJob = () => {
    const manifest = createBlenderJobManifest(project.id, project.name, 'exterior', 256);
    triggerDownload(
      JSON.stringify(manifest, null, 2),
      `${project.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_cycles_job.json`,
      'application/json',
    );
  };

  return (
    <div className="flex h-[calc(100vh-3.5rem)] w-full flex-col overflow-hidden bg-[#0b0c0f] lg:flex-row">
      <div className="flex min-h-[380px] flex-1 flex-col overflow-hidden">
        <div className="relative flex-1">
          <ThreeCanvasHost
            ref={hostRef}
            building={project.building}
            customMaterials={materials}
            options={viewportOptions}
          />
          <div className="absolute bottom-4 left-4 flex items-center gap-2">
            {(['hero', 'rear', 'side', 'top'] as const).map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => hostRef.current?.setCameraPreset(preset)}
                className="rounded border border-[#2d323e] bg-[#0e1015]/95 px-3 py-1.5 text-[11px] font-medium capitalize text-[#eceae4] hover:border-[#c9a25e]"
              >
                {preset}
              </button>
            ))}
          </div>
        </div>

        {/* Saved Renders Strip */}
        <div className="border-t border-[#252934] bg-[#0f1116] px-4 py-3">
          <div className="mb-2 flex items-center justify-between text-[11px] text-[#969ba6]">
            <span>Saved Renders ({project.renders.length})</span>
            {statusMsg && <span className="text-[#c9a25e]">{statusMsg}</span>}
          </div>
          <div className="flex gap-3 overflow-x-auto pb-1">
            {project.renders.map((r) => (
              <div
                key={r.id}
                className="group relative w-44 shrink-0 overflow-hidden rounded border border-[#252934] bg-[#141720]"
              >
                <img
                  src={r.dataUrl}
                  alt={r.label}
                  className="h-24 w-full object-cover"
                />
                <div className="flex items-center justify-between px-2 py-1.5">
                  <span className="truncate text-[10px] text-[#d5d8df]">{r.label}</span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      aria-label={`Download ${r.label}`}
                      onClick={() =>
                        triggerDownload(
                          r.dataUrl,
                          `${r.label.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.png`,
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
                Frame the building above and click Capture Render to store real-time snapshots.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Render Settings Panel */}
      <aside className="w-full shrink-0 overflow-y-auto border-t border-[#252934] bg-[#0e1015] p-5 lg:w-88 lg:border-l lg:border-t-0">
        <h1 className="text-[18px] font-semibold text-[#eceae4]">Render Studio</h1>
        <p className="mt-1 text-[12px] text-[#969ba6]">
          Capture high-resolution imagery directly from the canonical Three.js scene or prepare Blender Cycles job manifests.
        </p>

        <div className="mt-5 space-y-4 text-[12px]">
          <div>
            <label htmlFor="ren-label" className="block text-[11px] text-[#969ba6]">
              Render title
            </label>
            <input
              id="ren-label"
              type="text"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-3 py-2"
            />
          </div>

          <div>
            <label htmlFor="ren-quality" className="block text-[11px] text-[#969ba6]">
              Rendering preset
            </label>
            <select
              id="ren-quality"
              value={project.building.renderQuality}
              onChange={(e) =>
                onUpdateProject(
                  {
                    ...project,
                    building: {
                      ...project.building,
                      renderQuality: e.target.value as RenderQualityPreset,
                    },
                  },
                  true,
                )
              }
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-3 py-2"
            >
              <option value="realtime">Real-time preview</option>
              <option value="high">High quality</option>
              <option value="ultra">Ultra quality</option>
            </select>
          </div>

          <div>
            <label htmlFor="ren-mood" className="block text-[11px] text-[#969ba6]">
              Lighting atmosphere
            </label>
            <select
              id="ren-mood"
              value={project.building.lighting.mood}
              onChange={(e) =>
                onUpdateProject(
                  {
                    ...project,
                    building: {
                      ...project.building,
                      lighting: { ...project.building.lighting, mood: e.target.value as LightingMood },
                    },
                  },
                  true,
                )
              }
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-3 py-2"
            >
              <option value="daylight">Daylight</option>
              <option value="golden_hour">Golden Hour</option>
              <option value="twilight">Architectural Twilight</option>
              <option value="night">Night Illumination</option>
              <option value="studio">Neutral Studio</option>
            </select>
          </div>

          <div>
            <label htmlFor="ren-format" className="block text-[11px] text-[#969ba6]">
              Output format
            </label>
            <select
              id="ren-format"
              value={format}
              onChange={(e) => setFormat(e.target.value as 'image/png' | 'image/jpeg')}
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-3 py-2"
            >
              <option value="image/png">PNG (Lossless)</option>
              <option value="image/jpeg">JPEG (Compact)</option>
            </select>
          </div>

          <button
            type="button"
            onClick={handleCapture}
            className="flex w-full items-center justify-center gap-2 rounded bg-[#c9a25e] px-4 py-2.5 text-[13px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577]"
          >
            <Camera className="h-4 w-4" aria-hidden="true" />
            Capture Render
          </button>
        </div>

        <div className="mt-6 border-t border-[#20242e] pt-5">
          <h2 className="text-[13px] font-semibold text-[#eceae4]">Blender Cycles Worker Queue</h2>
          <p className="mt-1 text-[12px] leading-relaxed text-[#8c92a0]">
            Optional offline rendering module. Three.js stays fully operational independently when no Blender worker is connected.
          </p>
          <button
            type="button"
            onClick={handleDownloadBlenderJob}
            className="mt-3 w-full rounded border border-[#2d323e] bg-[#141720] px-3 py-2 text-[12px] font-medium text-[#eceae4] hover:border-[#c9a25e]"
          >
            Download Cycles Job Manifest
          </button>
        </div>
      </aside>
    </div>
  );
};
