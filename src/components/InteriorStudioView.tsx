import React, { useMemo, useState } from 'react';
import { RefreshCw, Trash2 } from 'lucide-react';
import { DEFAULT_MATERIALS, INTERIOR_STYLE_PRESETS } from '../data/materials';
import { FURNITURE_CATALOG } from '../data/furnitureCatalog';
import { InteriorStylePreset, Project } from '../types/architecture';
import { autoFurnishRoom } from '../utils/autoFurnish';
import { computeRoomBounds } from '../utils/geometryMath';
import { ThreeCanvasHost } from './ThreeCanvasHost';
import { ViewportOptions } from '../engine/AlteriaViewport';

interface InteriorStudioViewProps {
  project: Project;
  onUpdateProject: (p: Project, persist?: boolean) => void;
}

export const InteriorStudioView: React.FC<InteriorStudioViewProps> = ({
  project,
  onUpdateProject,
}) => {
  const allRooms = useMemo(
    () =>
      project.building.floors.flatMap((f) =>
        f.rooms.map((r) => ({ room: r, floor: f })),
      ),
    [project.building.floors],
  );
  const [selectedRoomId, setSelectedRoomId] = useState(
    allRooms.find((x) => x.room.type === 'living_dining')?.room.id ?? allRooms[0]?.room.id ?? '',
  );
  const [addAssetId, setAddAssetId] = useState(FURNITURE_CATALOG[4].assetId);
  const [cutawayEnabled, setCutawayEnabled] = useState(true);

  const selected = allRooms.find((x) => x.room.id === selectedRoomId) ?? allRooms[0];
  const materials = project.customMaterials.length > 0 ? project.customMaterials : DEFAULT_MATERIALS;

  const focusRoomBounds = useMemo(() => {
    if (!selected) return null;
    const b = computeRoomBounds(selected.room.boundary);
    return {
      centerX: b.centerX,
      centerZ: b.centerZ,
      elevation: selected.floor.elevation,
      width: b.width,
      depth: b.depth,
    };
  }, [selected]);

  const viewportOptions = useMemo<ViewportOptions>(
    () => ({
      visibleFloorIds: selected ? [selected.floor.id] : undefined,
      showRoof: false,
      showCeilings: false,
      showFurniture: true,
      showGrid: true,
      showAxes: false,
      showLabels: false,
      showDimensions: false,
      explodedAmount: 0,
      cutaway: cutawayEnabled,
      cameraMode: 'orbit',
      selectedId: selected?.room.id ?? null,
      focusRoomBounds,
    }),
    [selected, focusRoomBounds, cutawayEnabled],
  );

  const applyStylePreset = (presetKey: InteriorStylePreset) => {
    if (!selected) return;
    const preset = INTERIOR_STYLE_PRESETS[presetKey];
    const floors = project.building.floors.map((f) => {
      if (f.id !== selected.floor.id) return f;
      return {
        ...f,
        rooms: f.rooms.map((r) =>
          r.id === selected.room.id
            ? {
                ...r,
                interiorStyle: presetKey,
                floorMaterialId: preset.floorMaterialId,
                wallMaterialId: preset.wallMaterialId,
                lightingIntensity: preset.lightingIntensity,
              }
            : r,
        ),
        furniture: f.furniture.map((it) =>
          it.roomId === selected.room.id
            ? { ...it, primaryMaterialId: preset.furnitureMaterialId, accentColor: preset.accentColor }
            : it,
        ),
      };
    });
    onUpdateProject({ ...project, building: { ...project.building, floors } }, true);
  };

  const handleAutoFurnish = () => {
    if (!selected) return;
    const generated = autoFurnishRoom(selected.room, selected.floor);
    const floors = project.building.floors.map((f) => {
      if (f.id !== selected.floor.id) return f;
      return {
        ...f,
        furniture: [
          ...f.furniture.filter((it) => it.roomId !== selected.room.id),
          ...generated,
        ],
      };
    });
    onUpdateProject({ ...project, building: { ...project.building, floors } }, true);
  };

  const handleAddFurniture = () => {
    if (!selected) return;
    const def = FURNITURE_CATALOG.find((a) => a.assetId === addAssetId);
    if (!def) return;
    const b = computeRoomBounds(selected.room.boundary);
    const newItem = {
      id: `furn-${selected.room.id}-${Date.now().toString(36)}`,
      assetId: def.assetId,
      name: def.name,
      category: def.category,
      roomId: selected.room.id,
      floorId: selected.floor.id,
      position: { x: Number(b.centerX.toFixed(2)), z: Number(b.centerZ.toFixed(2)) },
      rotation: 0,
      dimensions: { ...def.dimensions },
      primaryMaterialId: def.defaultMaterialId,
      accentColor: def.accentColor,
      source: 'confirmed' as const,
    };
    const floors = project.building.floors.map((f) =>
      f.id === selected.floor.id ? { ...f, furniture: [...f.furniture, newItem] } : f,
    );
    onUpdateProject({ ...project, building: { ...project.building, floors } }, true);
  };

  const roomFurniture = selected
    ? selected.floor.furniture.filter((f) => f.roomId === selected.room.id)
    : [];

  return (
    <div className="flex h-[calc(100vh-3.5rem)] w-full flex-col overflow-hidden bg-[#0b0c0f] lg:flex-row">
      {/* Live Focused Room 3D Viewport */}
      <div className="relative min-h-[380px] flex-1">
        <ThreeCanvasHost
          building={project.building}
          customMaterials={materials}
          options={viewportOptions}
        />
        {selected && (
          <div className="absolute left-4 top-4 flex items-center gap-3 rounded border border-[#2d323e] bg-[#0e1015]/90 px-3.5 py-2">
            <div className="pointer-events-none">
              <p className="text-[11px] text-[#c9a25e]">{selected.floor.name}</p>
              <p className="text-[14px] font-semibold text-[#eceae4]">{selected.room.name}</p>
            </div>
            <button
              type="button"
              onClick={() => setCutawayEnabled((v) => !v)}
              className={`rounded border px-2 py-1 text-[11px] font-medium transition-colors ${
                cutawayEnabled
                  ? 'border-[#c9a25e] bg-[#1f1b13] text-[#c9a25e]'
                  : 'border-[#2d323e] bg-[#141720] text-[#969ba6] hover:text-[#eceae4]'
              }`}
            >
              {cutawayEnabled ? 'Cutaway On' : 'Full Walls'}
            </button>
          </div>
        )}
      </div>

      {/* Room Interior Controls */}
      <aside className="w-full shrink-0 overflow-y-auto border-t border-[#252934] bg-[#0e1015] p-5 lg:w-96 lg:border-l lg:border-t-0">
        <h1 className="text-[18px] font-semibold text-[#eceae4]">Interior Studio</h1>
        <p className="mt-1 text-[12px] text-[#969ba6]">
          Apply room-specific design styles, materials, and furniture layouts directly on the 3D scene.
        </p>

        <div className="mt-5">
          <label htmlFor="int-room-select" className="block text-[11px] font-medium text-[#c5cad3]">
            Select room
          </label>
          <select
            id="int-room-select"
            value={selected?.room.id ?? ''}
            onChange={(e) => setSelectedRoomId(e.target.value)}
            className="mt-1.5 w-full rounded border border-[#2d323e] bg-[#141720] px-3 py-2 text-[13px]"
          >
            {allRooms.map(({ room, floor }) => (
              <option key={room.id} value={room.id}>
                {floor.name} — {room.name} ({room.area.toFixed(1)} m²)
              </option>
            ))}
          </select>
        </div>

        {/* Design Presets */}
        <div className="mt-5">
          <p className="text-[11px] font-medium text-[#c5cad3]">Interior design presets</p>
          <div className="mt-2 grid grid-cols-2 gap-2">
            {(Object.keys(INTERIOR_STYLE_PRESETS) as InteriorStylePreset[]).map((key) => {
              const p = INTERIOR_STYLE_PRESETS[key];
              const active = selected?.room.interiorStyle === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => applyStylePreset(key)}
                  className={`rounded border px-3 py-2 text-left text-[12px] transition-colors ${
                    active
                      ? 'border-[#c9a25e] bg-[#1f1b13] text-[#eceae4]'
                      : 'border-[#252934] bg-[#141720] text-[#b4b9c4] hover:border-[#3e4556]'
                  }`}
                >
                  {p.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Material overrides */}
        {selected && (
          <div className="mt-5 space-y-3 border-t border-[#20242e] pt-4">
            <div>
              <label htmlFor="int-floor-mat" className="block text-[11px] text-[#969ba6]">
                Floor finish
              </label>
              <select
                id="int-floor-mat"
                value={selected.room.floorMaterialId}
                onChange={(e) => {
                  const floors = project.building.floors.map((f) =>
                    f.id === selected.floor.id
                      ? {
                          ...f,
                          rooms: f.rooms.map((r) =>
                            r.id === selected.room.id ? { ...r, floorMaterialId: e.target.value } : r,
                          ),
                        }
                      : f,
                  );
                  onUpdateProject({ ...project, building: { ...project.building, floors } }, true);
                }}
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

        {/* Furniture Manager */}
        <div className="mt-5 border-t border-[#20242e] pt-4">
          <div className="flex items-center justify-between">
            <p className="text-[12px] font-medium text-[#eceae4]">
              Room Furniture ({roomFurniture.length})
            </p>
            <button
              type="button"
              onClick={handleAutoFurnish}
              className="inline-flex items-center gap-1 rounded border border-[#3a3324] bg-[#181611] px-2.5 py-1 text-[11px] text-[#c9a25e] hover:bg-[#231f16]"
            >
              <RefreshCw className="h-3 w-3" aria-hidden="true" />
              Auto-Furnish
            </button>
          </div>

          <div className="mt-3 flex gap-2">
            <select
              aria-label="Furniture asset to add"
              value={addAssetId}
              onChange={(e) => setAddAssetId(e.target.value)}
              className="min-w-0 flex-1 rounded border border-[#2d323e] bg-[#141720] px-2 py-1.5 text-[12px]"
            >
              {FURNITURE_CATALOG.map((a) => (
                <option key={a.assetId} value={a.assetId}>
                  {a.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={handleAddFurniture}
              className="rounded bg-[#c9a25e] px-3 py-1.5 text-[12px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577] whitespace-nowrap"
            >
              Add
            </button>
          </div>

          <ul className="mt-3 space-y-1.5">
            {roomFurniture.map((it) => (
              <li
                key={it.id}
                className="flex items-center justify-between rounded border border-[#20242e] bg-[#13161e] px-3 py-2 text-[12px]"
              >
                <span className="truncate text-[#d9dce3]">{it.name}</span>
                <button
                  type="button"
                  aria-label={`Remove ${it.name}`}
                  onClick={() => {
                    const floors = project.building.floors.map((f) =>
                      f.id === selected.floor.id
                        ? { ...f, furniture: f.furniture.filter((x) => x.id !== it.id) }
                        : f,
                    );
                    onUpdateProject({ ...project, building: { ...project.building, floors } }, true);
                  }}
                  className="ml-2 text-[#8c92a0] hover:text-[#e89898]"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      </aside>
    </div>
  );
};
