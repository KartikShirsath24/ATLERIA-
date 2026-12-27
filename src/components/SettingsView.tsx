import React, { useEffect, useState } from 'react';
import { Project, UnitSystem } from '../types/architecture';
import { fetchIntegrationsStatus, IntegrationStatus } from '../utils/api';
import { recalculateFloorElevations } from '../utils/geometryMath';
import { getActiveRevisionInfo } from '../utils/sceneRevision';

interface SettingsViewProps {
  project: Project;
  onUpdateProject: (p: Project, persist?: boolean) => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  project,
  onUpdateProject,
}) => {
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const revInfo = getActiveRevisionInfo(project.building);

  useEffect(() => {
    fetchIntegrationsStatus()
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  const updateUnits = (units: UnitSystem) => {
    onUpdateProject({ ...project, building: { ...project.building, units } }, true);
  };

  const updateFloorHeight = (floorId: string, height: number) => {
    const next = project.building.floors.map((f) =>
      f.id === floorId
        ? {
            ...f,
            height,
            walls: f.walls.map((w) => ({ ...w, height: Math.min(w.height, height) < 1.5 ? w.height : height })),
          }
        : f,
    );
    onUpdateProject(
      {
        ...project,
        building: { ...project.building, floors: recalculateFloorElevations(next) },
      },
      true,
    );
  };

  return (
    <div className="mx-auto max-w-[960px] px-6 py-8">
      <div className="border-b border-[#252934] pb-6">
        <h1 className="text-[24px] font-semibold tracking-tight text-[#eceae4]">Settings</h1>
        <p className="mt-1 text-[13px] text-[#969ba6]">
          Configure architectural defaults, inspect canonical building revisions, and review dual-engine integration status.
        </p>
      </div>

      {/* Architectural Units & Heights */}
      <section className="mt-6 rounded-md border border-[#252934] bg-[#12141a] p-6">
        <h2 className="text-[15px] font-semibold text-[#eceae4]">Architectural Defaults</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="pref-units" className="block text-[12px] text-[#969ba6]">
              Display unit system
            </label>
            <select
              id="pref-units"
              value={project.building.units}
              onChange={(e) => updateUnits(e.target.value as UnitSystem)}
              className="mt-1.5 w-full rounded border border-[#2d323e] bg-[#0e1015] px-3 py-2 text-[13px]"
            >
              <option value="metric">Metric (m, m²)</option>
              <option value="imperial">Imperial (ft/in, sq ft)</option>
            </select>
          </div>

          {project.building.floors.map((f) => (
            <div key={f.id}>
              <label htmlFor={`fh-${f.id}`} className="block text-[12px] text-[#969ba6]">
                {f.name} ceiling height (m)
              </label>
              <input
                id={`fh-${f.id}`}
                type="number"
                step="0.05"
                min="2.4"
                max="5.0"
                value={f.height}
                onChange={(e) => updateFloorHeight(f.id, Math.max(2.4, Math.min(5.0, Number(e.target.value) || 3.1)))}
                className="mt-1.5 w-full rounded border border-[#2d323e] bg-[#0e1015] px-3 py-2 font-mono text-[13px] tabular-nums"
              />
            </div>
          ))}
        </div>
      </section>

      {/* Dual Rendering & Optional Video Providers */}
      <section className="mt-6 rounded-md border border-[#252934] bg-[#12141a] p-6">
        <h2 className="text-[15px] font-semibold text-[#eceae4]">Rendering &amp; Video Adapter Status</h2>
        <p className="mt-1 text-[12px] text-[#8c92a0]">
          External worker URLs and API credentials are managed strictly in server environment variables — never stored in browser inputs.
        </p>
        <div className="mt-4 divide-y divide-[#20242e] text-[13px]">
          <div className="flex items-start justify-between gap-4 py-4">
            <div>
              <p className="font-medium text-[#eceae4]">Three.js Real-Time Engine</p>
              <p className="mt-0.5 text-[12px] text-[#969ba6]">
                {status?.threeJs?.note ??
                  'Primary interactive PBR engine with Draft, High, and Preview presets, ACES Filmic tone mapping, and hardware-adaptive shadows.'}
              </p>
            </div>
            <span className="shrink-0 font-mono text-[11px] text-[#6ea88b]">Active</span>
          </div>

          <div className="flex items-start justify-between gap-4 py-4">
            <div>
              <p className="font-medium text-[#eceae4]">Blender 4.x Cycles Offline Adapter</p>
              <p className="mt-0.5 text-[12px] text-[#969ba6]">
                {status?.blenderWorker.note ??
                  'Blender worker is not configured on this server. Offline final rendering is disabled; bundle export (.py / .glb / .json) stays active.'}
              </p>
              <p className="mt-1 font-mono text-[10px] text-[#7e8594]">
                Env var: BLENDER_WORKER_URL · Contract:{' '}
                {status?.blenderWorker.endpointContract ?? 'POST {BLENDER_WORKER_URL}/v1/jobs'}
              </p>
            </div>
            <span
              className={`shrink-0 font-mono text-[11px] ${
                status?.blenderWorker.enabled ? 'text-[#6ea88b]' : 'text-[#c9a25e]'
              }`}
            >
              {status?.blenderWorker.enabled ? 'Connected' : 'Not configured'}
            </span>
          </div>

          <div className="flex items-start justify-between gap-4 py-4">
            <div>
              <p className="font-medium text-[#eceae4]">Higgsfield Cinematic Video Adapter</p>
              <p className="mt-0.5 text-[12px] text-[#969ba6]">
                {status?.higgsfield.note ??
                  'Disabled — HIGGSFIELD_API_KEY is not configured in the server environment. No fake videos will be generated.'}
              </p>
              <p className="mt-1 font-mono text-[10px] text-[#7e8594]">
                Env var: HIGGSFIELD_API_KEY · Contract: POST /api/video/jobs
              </p>
            </div>
            <span className="shrink-0 font-mono text-[11px] text-[#8c92a0]">
              {status?.higgsfield.enabled ? 'Configured' : 'Disabled'}
            </span>
          </div>
        </div>
      </section>

      {/* Building Revision History */}
      <section className="mt-6 rounded-md border border-[#252934] bg-[#12141a] p-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[15px] font-semibold text-[#eceae4]">Canonical Building Revisions</h2>
          <span className="font-mono text-[11px] text-[#c9a25e]">
            Active: Rev #{revInfo.revision} ({revInfo.revisionId})
          </span>
        </div>
        <p className="mt-1 text-[12px] text-[#8c92a0]">
          Both Three.js previews, Blender Cycles bundles, and GLB/GLTF/JSON exports lock to the active revision checksum.
        </p>

        <div className="mt-4 overflow-x-auto">
          {(project.revisions?.length ?? 0) === 0 ? (
            <div className="rounded border border-[#20242e] bg-[#0e1015] p-3 text-[12px] text-[#969ba6]">
              Initial baseline revision <span className="font-mono text-[#c9a25e]">{revInfo.revisionId}</span> (checksum{' '}
              <span className="font-mono">{revInfo.checksum}</span>). Edits to the building automatically create tracked revisions.
            </div>
          ) : (
            <table className="w-full text-left text-[12px]">
              <thead className="border-b border-[#20242e] text-[11px] text-[#7e8594]">
                <tr>
                  <th className="py-2 pr-3 font-medium">Rev</th>
                  <th className="py-2 pr-3 font-medium">ID / Checksum</th>
                  <th className="py-2 pr-3 font-medium">Counts</th>
                  <th className="py-2 pr-3 font-medium">Validation</th>
                  <th className="py-2 font-medium">Note</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1b1f28] text-[#cfd3dc]">
                {project.revisions!.slice(0, 8).map((r) => (
                  <tr key={r.revisionId}>
                    <td className="py-2 pr-3 font-mono text-[#c9a25e]">#{r.revision}</td>
                    <td className="py-2 pr-3 font-mono text-[11px]">{r.revisionId}</td>
                    <td className="py-2 pr-3 font-mono text-[11px] text-[#969ba6]">
                      {r.floorCount}F · {r.roomCount}R · {r.wallCount}W · {r.furnitureCount}Furn
                    </td>
                    <td className="py-2 pr-3 font-mono text-[11px]">
                      {r.validationErrors > 0 ? (
                        <span className="text-[#e89898]">{r.validationErrors} Err</span>
                      ) : (
                        <span className="text-[#7cc29e]">Valid ({r.validationWarnings} Warn)</span>
                      )}
                    </td>
                    <td className="py-2 text-[11px] text-[#969ba6]">{r.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </section>
    </div>
  );
};
