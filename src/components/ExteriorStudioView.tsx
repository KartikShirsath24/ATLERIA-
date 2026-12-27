import React, { useMemo } from 'react';
import { DEFAULT_MATERIALS, EXTERIOR_STYLE_PRESETS } from '../data/materials';
import {
  BalconyRailingStyle,
  ExteriorStylePreset,
  Project,
  RoofStyle,
  WindowStyle,
} from '../types/architecture';
import { ThreeCanvasHost } from './ThreeCanvasHost';
import { ViewportOptions } from '../engine/AlteriaViewport';

interface ExteriorStudioViewProps {
  project: Project;
  onUpdateProject: (p: Project, persist?: boolean) => void;
}

export const ExteriorStudioView: React.FC<ExteriorStudioViewProps> = ({
  project,
  onUpdateProject,
}) => {
  const materials = project.customMaterials.length > 0 ? project.customMaterials : DEFAULT_MATERIALS;
  const ext = project.building.exterior;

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

  const patchExterior = (patch: Partial<Project['building']['exterior']>) => {
    onUpdateProject(
      {
        ...project,
        building: {
          ...project.building,
          exterior: { ...project.building.exterior, ...patch },
        },
      },
      true,
    );
  };

  const applyStyle = (key: ExteriorStylePreset) => {
    const p = EXTERIOR_STYLE_PRESETS[key];
    patchExterior({
      style: key,
      facadeMaterialId: p.facadeMaterialId,
      accentCladdingMaterialId: p.accentCladdingMaterialId,
      plinthMaterialId: p.plinthMaterialId,
      roofStyle: p.roofStyle,
      windowStyle: p.windowStyle,
      railingStyle: p.railingStyle,
      showLouvers: p.showLouvers,
    });
  };

  return (
    <div className="flex h-[calc(100vh-3.5rem)] w-full flex-col overflow-hidden bg-[#0b0c0f] lg:flex-row">
      <div className="relative min-h-[380px] flex-1">
        <ThreeCanvasHost
          building={project.building}
          customMaterials={materials}
          options={viewportOptions}
        />
        <div className="pointer-events-none absolute left-4 top-4 rounded border border-[#2d323e] bg-[#0e1015]/90 px-3.5 py-2">
          <p className="text-[11px] text-[#c9a25e]">Canonical Footprint Preserved</p>
          <p className="font-mono text-[12px] text-[#eceae4] tabular-nums">
            {project.building.footprint.width.toFixed(2)}m × {project.building.footprint.depth.toFixed(2)}m
          </p>
        </div>
      </div>

      <aside className="w-full shrink-0 overflow-y-auto border-t border-[#252934] bg-[#0e1015] p-5 lg:w-96 lg:border-l lg:border-t-0">
        <h1 className="text-[18px] font-semibold text-[#eceae4]">Exterior Studio</h1>
        <p className="mt-1 text-[12px] text-[#969ba6]">
          Customize facade cladding, rooflines, railings, windows, and site landscaping without altering room geometry.
        </p>

        {/* Architectural style presets */}
        <div className="mt-5">
          <p className="text-[11px] font-medium text-[#c5cad3]">Architectural styles</p>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {(Object.keys(EXTERIOR_STYLE_PRESETS) as ExteriorStylePreset[]).map((key) => (
              <button
                key={key}
                type="button"
                onClick={() => applyStyle(key)}
                className={`rounded border px-3 py-2 text-left text-[12px] transition-colors ${
                  ext.style === key
                    ? 'border-[#c9a25e] bg-[#1f1b13] text-[#eceae4]'
                    : 'border-[#252934] bg-[#141720] text-[#b4b9c4] hover:border-[#3e4556]'
                }`}
              >
                {EXTERIOR_STYLE_PRESETS[key].label}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-5 space-y-3 border-t border-[#20242e] pt-4 text-[12px]">
          <div>
            <label htmlFor="ext-roof" className="block text-[11px] text-[#969ba6]">
              Roof design
            </label>
            <select
              id="ext-roof"
              value={ext.roofStyle}
              onChange={(e) => patchExterior({ roofStyle: e.target.value as RoofStyle })}
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5"
            >
              <option value="cantilever_overhang">Cantilever Overhang</option>
              <option value="flat_parapet">Flat Parapet</option>
              <option value="pergola_terrace">Pergola Terrace</option>
              <option value="sloped_hip">Sloped Hip Roof</option>
            </select>
          </div>

          <div>
            <label htmlFor="ext-railing" className="block text-[11px] text-[#969ba6]">
              Balcony railing style
            </label>
            <select
              id="ext-railing"
              value={ext.railingStyle}
              onChange={(e) => patchExterior({ railingStyle: e.target.value as BalconyRailingStyle })}
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5"
            >
              <option value="frameless_glass">Frameless Glass</option>
              <option value="vertical_metal">Vertical Metal Bars</option>
              <option value="horizontal_louver">Horizontal Louvers</option>
              <option value="solid_parapet">Solid Parapet Wall</option>
            </select>
          </div>

          <div>
            <label htmlFor="ext-window" className="block text-[11px] text-[#969ba6]">
              Window frame style
            </label>
            <select
              id="ext-window"
              value={ext.windowStyle}
              onChange={(e) => patchExterior({ windowStyle: e.target.value as WindowStyle })}
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5"
            >
              <option value="aluminum_slim">Slim Bronze Aluminum</option>
              <option value="teak_framed">Natural Teak Framed</option>
              <option value="floor_to_ceiling">Floor-to-Ceiling Modern</option>
              <option value="arched_classic">Classic Framed</option>
            </select>
          </div>

          <div>
            <label htmlFor="ext-trees" className="block text-[11px] text-[#969ba6]">
              Landscaping density
            </label>
            <select
              id="ext-trees"
              value={ext.treeDensity}
              onChange={(e) => patchExterior({ treeDensity: e.target.value as typeof ext.treeDensity })}
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#141720] px-2.5 py-1.5"
            >
              <option value="none">None</option>
              <option value="minimal">Minimal</option>
              <option value="moderate">Moderate</option>
              <option value="lush">Lush</option>
            </select>
          </div>
        </div>

        <div className="mt-5 space-y-2.5 border-t border-[#20242e] pt-4 text-[12px]">
          {[
            { key: 'showLouvers', label: 'Facade timber louvers' },
            { key: 'showBoundaryWall', label: 'Compound boundary wall' },
            { key: 'showDriveway', label: 'Stone driveway & pavers' },
            { key: 'showOutdoorLighting', label: 'Outdoor bollard lighting' },
          ].map((item) => (
            <label key={item.key} className="flex items-center justify-between text-[#c5cad3]">
              <span>{item.label}</span>
              <input
                type="checkbox"
                checked={Boolean(ext[item.key as keyof typeof ext])}
                onChange={(e) => patchExterior({ [item.key]: e.target.checked })}
                className="accent-[#c9a25e]"
              />
            </label>
          ))}
        </div>
      </aside>
    </div>
  );
};
