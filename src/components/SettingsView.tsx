import React, { useEffect, useState } from 'react';
import { Project, UnitSystem } from '../types/architecture';
import { fetchIntegrationsStatus, IntegrationStatus } from '../utils/api';
import { recalculateFloorElevations } from '../utils/geometryMath';

interface SettingsViewProps {
  project: Project;
  onUpdateProject: (p: Project, persist?: boolean) => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  project,
  onUpdateProject,
}) => {
  const [status, setStatus] = useState<IntegrationStatus | null>(null);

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
          Configure project measurement units, floor elevations, and optional rendering/video pipeline modules.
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

      {/* Modular External Engines */}
      <section className="mt-6 rounded-md border border-[#252934] bg-[#12141a] p-6">
        <h2 className="text-[15px] font-semibold text-[#eceae4]">Connected Rendering &amp; Video Modules</h2>
        <div className="mt-4 divide-y divide-[#20242e] text-[13px]">
          <div className="flex items-start justify-between gap-4 py-4">
            <div>
              <p className="font-medium text-[#eceae4]">Three.js Real-Time Engine</p>
              <p className="mt-0.5 text-[12px] text-[#969ba6]">
                Primary interactive PBR reconstruction, walkthrough, and WebGL snapshot pipeline. Always active locally.
              </p>
            </div>
            <span className="shrink-0 font-mono text-[11px] text-[#6ea88b]">Active</span>
          </div>

          <div className="flex items-start justify-between gap-4 py-4">
            <div>
              <p className="font-medium text-[#eceae4]">Blender 4.x Cycles Exporter</p>
              <p className="mt-0.5 text-[12px] text-[#969ba6]">
                {status?.blenderWorker.note ?? 'Python scene export (.py) and GLB bundle are ready without requiring a live worker.'}
              </p>
            </div>
            <span className="shrink-0 font-mono text-[11px] text-[#c9a25e]">
              {status?.blenderWorker.enabled ? 'Connected' : 'Export ready'}
            </span>
          </div>

          <div className="flex items-start justify-between gap-4 py-4">
            <div>
              <p className="font-medium text-[#eceae4]">Higgsfield Cinematic Video Module</p>
              <p className="mt-0.5 text-[12px] text-[#969ba6]">
                {status?.higgsfield.note ?? 'Optional architectural showcase video module. Disabled until configured on the server.'}
              </p>
            </div>
            <span className="shrink-0 font-mono text-[11px] text-[#8c92a0]">
              {status?.higgsfield.enabled ? 'Enabled' : 'Disabled'}
            </span>
          </div>
        </div>
      </section>
    </div>
  );
};
