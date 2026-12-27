import React, { useMemo, useRef, useState } from 'react';
import { Download, FileCode2, FileJson, Printer } from 'lucide-react';
import { DEFAULT_MATERIALS } from '../data/materials';
import { Project } from '../types/architecture';
import { triggerDownload } from '../utils/api';
import { generateBlenderPythonScript } from '../utils/blenderExporter';
import { formatArea } from '../utils/geometryMath';
import { FloorPlanMiniPreview } from './FloorPlanMiniPreview';
import { ThreeCanvasHost, ThreeCanvasHostHandle } from './ThreeCanvasHost';
import { ViewportOptions } from '../engine/AlteriaViewport';

interface ExportCenterViewProps {
  project: Project;
}

export const ExportCenterView: React.FC<ExportCenterViewProps> = ({ project }) => {
  const hiddenHostRef = useRef<ThreeCanvasHostHandle | null>(null);
  const [busy, setBusy] = useState('');
  const [feedback, setFeedback] = useState('');
  const slug = project.name.toLowerCase().replace(/[^a-z0-9]+/g, '_');

  const materials = project.customMaterials.length > 0 ? project.customMaterials : DEFAULT_MATERIALS;
  const exportOptions = useMemo<ViewportOptions>(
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

  const runExport = async (kind: string, fn: () => Promise<void> | void) => {
    setBusy(kind);
    setFeedback('');
    try {
      await fn();
      setFeedback(`Exported ${kind} successfully.`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : `Failed to export ${kind}.`);
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="mx-auto max-w-[1320px] px-6 py-8">
      <div className="border-b border-[#252934] pb-6">
        <h1 className="text-[24px] font-semibold tracking-tight text-[#eceae4]">Export Center</h1>
        <p className="mt-1 text-[13px] text-[#969ba6]">
          All exports serialize directly from the single canonical architectural model preserving floor, room, wall, opening, and furniture hierarchy.
        </p>
      </div>

      {feedback && (
        <div className="mt-5 rounded border border-[#3a3324] bg-[#171510] px-4 py-2.5 text-[12px] text-[#e0c999]">
          {feedback}
        </div>
      )}

      <div className="mt-6 grid gap-5 md:grid-cols-2 lg:grid-cols-3">
        <div className="flex flex-col rounded-md border border-[#252934] bg-[#12141a] p-5">
          <h2 className="text-[14px] font-semibold text-[#eceae4]">GLB Binary 3D Model</h2>
          <p className="mt-1.5 flex-1 text-[12px] text-[#969ba6]">
            Compact binary glTF scene ready for Blender, Unreal, Unity, and web viewers.
          </p>
          <button
            type="button"
            disabled={busy === 'GLB'}
            onClick={() =>
              runExport('GLB', async () => {
                const blob = await hiddenHostRef.current!.exportGLB();
                triggerDownload(blob, `${slug}.glb`, 'model/gltf-binary');
              })
            }
            className="mt-4 inline-flex items-center justify-center gap-2 rounded bg-[#c9a25e] px-4 py-2 text-[12px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577] disabled:opacity-50"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            {busy === 'GLB' ? 'Exporting...' : 'Download GLB'}
          </button>
        </div>

        <div className="flex flex-col rounded-md border border-[#252934] bg-[#12141a] p-5">
          <h2 className="text-[14px] font-semibold text-[#eceae4]">GLTF JSON Scene</h2>
          <p className="mt-1.5 flex-1 text-[12px] text-[#969ba6]">
            Human-readable glTF 2.0 node hierarchy containing all architectural geometry and PBR materials.
          </p>
          <button
            type="button"
            disabled={busy === 'GLTF'}
            onClick={() =>
              runExport('GLTF', async () => {
                const gltf = await hiddenHostRef.current!.exportGLTF();
                triggerDownload(gltf, `${slug}.gltf`, 'model/gltf+json');
              })
            }
            className="mt-4 inline-flex items-center justify-center gap-2 rounded border border-[#323846] bg-[#181b24] px-4 py-2 text-[12px] font-medium text-[#eceae4] hover:border-[#c9a25e]"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            Download GLTF
          </button>
        </div>

        <div className="flex flex-col rounded-md border border-[#252934] bg-[#12141a] p-5">
          <h2 className="text-[14px] font-semibold text-[#eceae4]">OBJ Geometry Mesh</h2>
          <p className="mt-1.5 flex-1 text-[12px] text-[#969ba6]">
            Universal Wavefront OBJ format for CAD interchange and external modeling suites.
          </p>
          <button
            type="button"
            disabled={busy === 'OBJ'}
            onClick={() =>
              runExport('OBJ', () => {
                const obj = hiddenHostRef.current!.exportOBJ();
                triggerDownload(obj, `${slug}.obj`, 'text/plain;charset=utf-8');
              })
            }
            className="mt-4 inline-flex items-center justify-center gap-2 rounded border border-[#323846] bg-[#181b24] px-4 py-2 text-[12px] font-medium text-[#eceae4] hover:border-[#c9a25e]"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            Download OBJ
          </button>
        </div>

        <div className="flex flex-col rounded-md border border-[#252934] bg-[#12141a] p-5">
          <h2 className="text-[14px] font-semibold text-[#eceae4]">Canonical Architectural JSON</h2>
          <p className="mt-1.5 flex-1 text-[12px] text-[#969ba6]">
            Structured source of truth including floors, rooms, walls, openings, staircases, provenance, and materials.
          </p>
          <button
            type="button"
            onClick={() =>
              runExport('Architectural JSON', () => {
                triggerDownload(
                  JSON.stringify(project.building, null, 2),
                  `${slug}_canonical.json`,
                  'application/json',
                );
              })
            }
            className="mt-4 inline-flex items-center justify-center gap-2 rounded border border-[#323846] bg-[#181b24] px-4 py-2 text-[12px] font-medium text-[#eceae4] hover:border-[#c9a25e]"
          >
            <FileJson className="h-3.5 w-3.5" aria-hidden="true" />
            Download JSON
          </button>
        </div>

        <div className="flex flex-col rounded-md border border-[#252934] bg-[#12141a] p-5">
          <h2 className="text-[14px] font-semibold text-[#eceae4]">Blender 4.x Python Bundle</h2>
          <p className="mt-1.5 flex-1 text-[12px] text-[#969ba6]">
            Automated bpy script reconstructing collections, slabs, walls, staircases, Principled BSDF materials, sun rig, and Cycles camera.
          </p>
          <button
            type="button"
            onClick={() =>
              runExport('Blender Script', () => {
                const script = generateBlenderPythonScript(project.building, project.name, materials);
                triggerDownload(script, `${slug}_blender.py`, 'text/x-python;charset=utf-8');
              })
            }
            className="mt-4 inline-flex items-center justify-center gap-2 rounded border border-[#323846] bg-[#181b24] px-4 py-2 text-[12px] font-medium text-[#eceae4] hover:border-[#c9a25e]"
          >
            <FileCode2 className="h-3.5 w-3.5" aria-hidden="true" />
            Download Blender (.py)
          </button>
        </div>

        <div className="flex flex-col rounded-md border border-[#252934] bg-[#12141a] p-5">
          <h2 className="text-[14px] font-semibold text-[#eceae4]">PDF Project Report</h2>
          <p className="mt-1.5 flex-1 text-[12px] text-[#969ba6]">
            Print-ready architectural report containing floor-plan schematics, room area schedule, and calibration notes.
          </p>
          <button
            type="button"
            onClick={() => window.print()}
            className="mt-4 inline-flex items-center justify-center gap-2 rounded border border-[#323846] bg-[#181b24] px-4 py-2 text-[12px] font-medium text-[#eceae4] hover:border-[#c9a25e]"
          >
            <Printer className="h-3.5 w-3.5" aria-hidden="true" />
            Print / Save PDF
          </button>
        </div>
      </div>

      {/* Off-screen live Three.js export engine host */}
      <div className="pointer-events-none fixed left-[-9999px] top-0 h-[540px] w-[960px] opacity-0">
        <ThreeCanvasHost
          ref={hiddenHostRef}
          building={project.building}
          customMaterials={materials}
          options={exportOptions}
        />
      </div>

      {/* Live Preview Report Sheet */}
      <section className="mt-8 rounded-md border border-[#252934] bg-[#12141a] p-6">
        <div className="flex flex-wrap items-end justify-between gap-4 border-b border-[#20242e] pb-4">
          <div>
            <h2 className="text-[16px] font-semibold text-[#eceae4]">Project Schedule Preview</h2>
            <p className="mt-0.5 text-[12px] text-[#969ba6]">
              {project.name} · {project.building.buildingType}
            </p>
          </div>
          <span className="font-mono text-[11px] text-[#c9a25e]">
            {project.building.calibration.isCalibrated ? 'Scale calibrated' : 'Proportional (uncalibrated)'}
          </span>
        </div>

        <div className="mt-5 grid gap-6 md:grid-cols-2">
          {project.building.floors.map((floor) => (
            <div key={floor.id} className="overflow-hidden rounded border border-[#252934] bg-[#0e1015]">
              <div className="border-b border-[#20242e] px-4 py-2 text-[12px] font-medium text-[#eceae4]">
                {floor.name} (+{floor.elevation.toFixed(2)} m)
              </div>
              <div className="h-56 w-full">
                <FloorPlanMiniPreview floor={floor} showFurniture={false} />
              </div>
              <div className="border-t border-[#20242e] px-4 py-2.5 font-mono text-[11px] text-[#969ba6] tabular-nums">
                {floor.rooms.length} spaces ·{' '}
                {formatArea(
                  floor.rooms.reduce((s, r) => s + r.area, 0),
                  project.building.units,
                )}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
