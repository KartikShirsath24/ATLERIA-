import React, { useMemo, useRef, useState } from 'react';
import { Check, Plus, Sofa, Upload } from 'lucide-react';
import { FURNITURE_CATALOG } from '../data/furnitureCatalog';
import { Project, RoomType } from '../types/architecture';
import { uploadCustomGlbAsset } from '../utils/api';
import { computeRoomBounds } from '../utils/geometryMath';

interface AssetLibraryViewProps {
  project: Project;
  onUpdateProject: (p: Project, persist?: boolean) => void;
}

export const AssetLibraryView: React.FC<AssetLibraryViewProps> = ({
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
  const [targetRoomId, setTargetRoomId] = useState(allRooms[0]?.room.id ?? '');
  const [roomFilter, setRoomFilter] = useState<'all' | RoomType>('all');
  const [addedAssetId, setAddedAssetId] = useState<string | null>(null);
  const [uploadMsg, setUploadMsg] = useState('');
  const glbInputRef = useRef<HTMLInputElement | null>(null);

  const filtered =
    roomFilter === 'all'
      ? FURNITURE_CATALOG
      : FURNITURE_CATALOG.filter((a) => a.recommendedRooms.includes(roomFilter));

  const insertAsset = (assetId: string) => {
    const def = FURNITURE_CATALOG.find((a) => a.assetId === assetId);
    const target = allRooms.find((x) => x.room.id === targetRoomId) ?? allRooms[0];
    if (!def || !target) return;
    const b = computeRoomBounds(target.room.boundary);
    const item = {
      id: `furn-${target.room.id}-${Date.now().toString(36)}`,
      assetId: def.assetId,
      name: def.name,
      category: def.category,
      roomId: target.room.id,
      floorId: target.floor.id,
      position: { x: Number(b.centerX.toFixed(2)), z: Number(b.centerZ.toFixed(2)) },
      rotation: 0,
      dimensions: { ...def.dimensions },
      primaryMaterialId: def.defaultMaterialId,
      accentColor: def.accentColor,
      source: 'confirmed' as const,
    };
    const floors = project.building.floors.map((f) =>
      f.id === target.floor.id ? { ...f, furniture: [...f.furniture, item] } : f,
    );
    onUpdateProject({ ...project, building: { ...project.building, floors } }, true);
    setAddedAssetId(assetId);
    window.setTimeout(() => setAddedAssetId(null), 1600);
  };

  const handleUploadGlb = async (file: File | undefined) => {
    if (!file) return;
    const target = allRooms.find((x) => x.room.id === targetRoomId) ?? allRooms[0];
    if (!target) return;
    setUploadMsg('Uploading custom GLB...');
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
      const uploaded = await uploadCustomGlbAsset(project.id, { fileName: file.name, dataBase64 });
      const b = computeRoomBounds(target.room.boundary);
      const item = {
        id: `furn-glb-${Date.now().toString(36)}`,
        assetId: 'custom-glb',
        name: uploaded.fileName.replace(/\.(glb|gltf)$/i, ''),
        category: 'other' as unknown as Project['building']['floors'][0]['furniture'][0]['category'],
        roomId: target.room.id,
        floorId: target.floor.id,
        position: { x: Number(b.centerX.toFixed(2)), z: Number(b.centerZ.toFixed(2)) },
        rotation: 0,
        dimensions: { width: 1.4, depth: 0.9, height: 0.9 },
        customGlbUrl: uploaded.url,
        customGlbName: uploaded.fileName,
        source: 'confirmed' as const,
      };
      const floors = project.building.floors.map((f) =>
        f.id === target.floor.id ? { ...f, furniture: [...f.furniture, item] } : f,
      );
      onUpdateProject({ ...project, building: { ...project.building, floors } }, true);
      setUploadMsg(`Placed ${uploaded.fileName} in ${target.room.name}`);
    } catch (err) {
      setUploadMsg(err instanceof Error ? err.message : 'GLB upload failed');
    }
  };

  return (
    <div className="mx-auto max-w-[1360px] px-6 py-8">
      <div className="flex flex-col gap-4 border-b border-[#252934] pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[24px] font-semibold tracking-tight text-[#eceae4]">Asset Library</h1>
          <p className="mt-1 text-[13px] text-[#969ba6]">
            Sculpted procedural 3D assets and custom GLB/GLTF model import ready for room placement and Cycles export.
          </p>
          {uploadMsg && <p className="mt-1.5 text-[11px] text-[#c9a25e]">{uploadMsg}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <input
            ref={glbInputRef}
            type="file"
            accept=".glb,.gltf"
            className="hidden"
            onChange={(e) => {
              handleUploadGlb(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => glbInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded border border-[#3a3324] bg-[#181611] px-3 py-2 text-[12px] font-medium text-[#c9a25e] hover:bg-[#231f16]"
          >
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            Upload GLB / GLTF
          </button>
          <select
            aria-label="Target room for insertion"
            value={targetRoomId}
            onChange={(e) => setTargetRoomId(e.target.value)}
            className="rounded border border-[#2d323e] bg-[#141720] px-3 py-2 text-[12px]"
          >
            {allRooms.map(({ room, floor }) => (
              <option key={room.id} value={room.id}>
                Insert into: {floor.name} — {room.name}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="mt-5 flex flex-wrap gap-1.5">
        {(['all', 'bedroom', 'living_dining', 'kitchen', 'bathroom', 'balcony', 'parking'] as const).map((rt) => (
          <button
            key={rt}
            type="button"
            onClick={() => setRoomFilter(rt)}
            className={`rounded border px-3 py-1.5 text-[11px] font-medium capitalize transition-colors ${
              roomFilter === rt
                ? 'border-[#c9a25e] bg-[#1e1a12] text-[#eceae4]'
                : 'border-[#252934] bg-[#12141a] text-[#969ba6] hover:text-[#eceae4]'
            }`}
          >
            {rt.replace('_', ' / ')}
          </button>
        ))}
      </div>

      <div className="mt-6 grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
        {filtered.map((asset) => {
          const justAdded = addedAssetId === asset.assetId;
          return (
            <article
              key={asset.assetId}
              className="flex flex-col rounded-md border border-[#252934] bg-[#12141a] p-5"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded border border-[#2a2f3c] bg-[#181b24]">
                  <Sofa className="h-5 w-5 text-[#c9a25e]" aria-hidden="true" />
                </div>
                <span className="font-mono text-[11px] text-[#8c92a0] tabular-nums">
                  {asset.dimensions.width.toFixed(2)}×{asset.dimensions.depth.toFixed(2)}×{asset.dimensions.height.toFixed(2)}m
                </span>
              </div>
              <h2 className="mt-4 text-[14px] font-semibold text-[#eceae4]">{asset.name}</h2>
              <p className="mt-1 flex-1 text-[12px] leading-relaxed text-[#969ba6]">
                {asset.description}
              </p>
              <div className="mt-4 flex items-center justify-between border-t border-[#20242e] pt-3">
                <span className="text-[11px] capitalize text-[#7e8594]">
                  {asset.category.replace('_', ' ')}
                </span>
                <button
                  type="button"
                  onClick={() => insertAsset(asset.assetId)}
                  className="inline-flex items-center gap-1 rounded bg-[#1d212b] px-3 py-1.5 text-[12px] font-medium text-[#eceae4] transition-colors hover:bg-[#c9a25e] hover:text-[#0b0c0f]"
                >
                  {justAdded ? (
                    <>
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      Added
                    </>
                  ) : (
                    <>
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      Place in Room
                    </>
                  )}
                </button>
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
};
