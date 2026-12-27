import React, { useState } from 'react';
import { DEFAULT_MATERIALS } from '../data/materials';
import { MaterialCategory, MaterialSpec, Project } from '../types/architecture';

interface MaterialLibraryViewProps {
  project: Project;
  onUpdateProject: (p: Project, persist?: boolean) => void;
}

const CATEGORIES: Array<'all' | MaterialCategory> = [
  'all',
  'marble',
  'granite',
  'wood',
  'engineered_wood',
  'concrete',
  'stone',
  'ceramic_tile',
  'glass',
  'metal',
  'paint',
  'fabric',
  'leather',
];

export const MaterialLibraryView: React.FC<MaterialLibraryViewProps> = ({
  project,
  onUpdateProject,
}) => {
  const materials = project.customMaterials.length > 0 ? project.customMaterials : DEFAULT_MATERIALS;
  const [filter, setFilter] = useState<'all' | MaterialCategory>('all');
  const [selectedId, setSelectedId] = useState(materials[0]?.id ?? '');

  const filtered = filter === 'all' ? materials : materials.filter((m) => m.category === filter);
  const active = materials.find((m) => m.id === selectedId) ?? materials[0];

  const patchMaterial = (id: string, patch: Partial<MaterialSpec>) => {
    const updated = materials.map((m) => (m.id === id ? { ...m, ...patch } : m));
    onUpdateProject({ ...project, customMaterials: updated }, true);
  };

  return (
    <div className="mx-auto max-w-[1360px] px-6 py-8">
      <div className="border-b border-[#252934] pb-6">
        <h1 className="text-[24px] font-semibold tracking-tight text-[#eceae4]">Material Library</h1>
        <p className="mt-1 text-[13px] text-[#969ba6]">
          Physically based rendering materials with procedural albedo, roughness, metalness, bump relief, and texture scaling. Changes update the live 3D scene immediately.
        </p>
      </div>

      {/* Category Filter */}
      <div className="mt-5 flex flex-wrap gap-1.5">
        {CATEGORIES.map((cat) => (
          <button
            key={cat}
            type="button"
            onClick={() => setFilter(cat)}
            className={`rounded border px-3 py-1.5 text-[11px] font-medium capitalize transition-colors whitespace-nowrap ${
              filter === cat
                ? 'border-[#c9a25e] bg-[#1e1a12] text-[#eceae4]'
                : 'border-[#252934] bg-[#12141a] text-[#969ba6] hover:text-[#eceae4]'
            }`}
          >
            {cat.replace('_', ' ')}
          </button>
        ))}
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-12">
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:col-span-8">
          {filtered.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setSelectedId(m.id)}
              className={`flex flex-col overflow-hidden rounded-md border text-left transition-colors ${
                active?.id === m.id
                  ? 'border-[#c9a25e] bg-[#181a22]'
                  : 'border-[#252934] bg-[#12141a] hover:border-[#394050]'
              }`}
            >
              <div
                className="h-24 w-full"
                style={{
                  background: `linear-gradient(135deg, ${m.baseColor} 0%, ${m.secondaryColor || m.baseColor} 100%)`,
                  opacity: m.opacity ?? 1,
                }}
              />
              <div className="p-3.5">
                <p className="truncate text-[13px] font-medium text-[#eceae4]">{m.name}</p>
                <p className="mt-0.5 font-mono text-[11px] capitalize text-[#8c92a0] tabular-nums">
                  {m.category.replace('_', ' ')} · R {m.roughness.toFixed(2)} · M {m.metalness.toFixed(2)}
                </p>
              </div>
            </button>
          ))}
        </div>

        {/* Live Material Editor */}
        {active && (
          <aside className="rounded-md border border-[#252934] bg-[#12141a] p-5 lg:col-span-4">
            <div
              className="h-28 w-full rounded border border-[#2d323e]"
              style={{
                background: `linear-gradient(135deg, ${active.baseColor} 0%, ${active.secondaryColor || active.baseColor} 100%)`,
                opacity: active.opacity ?? 1,
              }}
            />
            <h2 className="mt-4 text-[16px] font-semibold text-[#eceae4]">{active.name}</h2>
            <p className="mt-1 text-[12px] leading-relaxed text-[#969ba6]">{active.description}</p>

            <div className="mt-5 space-y-4 border-t border-[#20242e] pt-4 text-[12px]">
              <label className="flex items-center justify-between text-[#c5cad3]">
                <span>Base color</span>
                <input
                  type="color"
                  value={active.baseColor}
                  onChange={(e) => patchMaterial(active.id, { baseColor: e.target.value })}
                  className="h-8 w-12 cursor-pointer rounded border border-[#2d323e] bg-transparent p-0"
                />
              </label>

              <label className="block">
                <div className="flex justify-between text-[11px] text-[#969ba6]">
                  <span>Roughness</span>
                  <span className="font-mono tabular-nums">{active.roughness.toFixed(2)}</span>
                </div>
                <input
                  type="range"
                  min={0.04}
                  max={1}
                  step={0.02}
                  value={active.roughness}
                  onChange={(e) => patchMaterial(active.id, { roughness: Number(e.target.value) })}
                  className="mt-1 w-full accent-[#c9a25e]"
                />
              </label>

              <label className="block">
                <div className="flex justify-between text-[11px] text-[#969ba6]">
                  <span>Metalness</span>
                  <span className="font-mono tabular-nums">{active.metalness.toFixed(2)}</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.02}
                  value={active.metalness}
                  onChange={(e) => patchMaterial(active.id, { metalness: Number(e.target.value) })}
                  className="mt-1 w-full accent-[#c9a25e]"
                />
              </label>

              <label className="block">
                <div className="flex justify-between text-[11px] text-[#969ba6]">
                  <span>Surface bump relief</span>
                  <span className="font-mono tabular-nums">{active.bumpScale.toFixed(3)}</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={0.12}
                  step={0.005}
                  value={active.bumpScale}
                  onChange={(e) => patchMaterial(active.id, { bumpScale: Number(e.target.value) })}
                  className="mt-1 w-full accent-[#c9a25e]"
                />
              </label>

              <label className="block">
                <div className="flex justify-between text-[11px] text-[#969ba6]">
                  <span>Texture repeat scale</span>
                  <span className="font-mono tabular-nums">{active.textureScale.toFixed(1)}×</span>
                </div>
                <input
                  type="range"
                  min={0.5}
                  max={6}
                  step={0.1}
                  value={active.textureScale}
                  onChange={(e) => patchMaterial(active.id, { textureScale: Number(e.target.value) })}
                  className="mt-1 w-full accent-[#c9a25e]"
                />
              </label>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
};
