import React from 'react';
import { Floor, ProvenanceSource } from '../types/architecture';
import { computeRoomBounds } from '../utils/geometryMath';

interface FloorPlanMiniPreviewProps {
  floor: Floor;
  selectedRoomId?: string | null;
  onSelectRoom?: (roomId: string) => void;
  highlightProvenance?: ProvenanceSource | 'all';
  showFurniture?: boolean;
  className?: string;
}

const SOURCE_FILL: Record<ProvenanceSource, string> = {
  detected: 'rgba(130, 178, 154, 0.16)',
  inferred: 'rgba(201, 162, 94, 0.2)',
  confirmed: 'rgba(116, 169, 207, 0.22)',
  unknown: 'rgba(204, 118, 102, 0.2)',
};

const SOURCE_STROKE: Record<ProvenanceSource, string> = {
  detected: '#6ea88b',
  inferred: '#c9a25e',
  confirmed: '#6da2c9',
  unknown: '#c97666',
};

/**
 * Pure vector CAD floor-plan preview rendered directly from the canonical data model.
 */
export const FloorPlanMiniPreview: React.FC<FloorPlanMiniPreviewProps> = ({
  floor,
  selectedRoomId,
  onSelectRoom,
  highlightProvenance = 'all',
  showFurniture = true,
  className = '',
}) => {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  floor.rooms.forEach((r) =>
    r.boundary.forEach((p) => {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minZ = Math.min(minZ, p.z);
      maxZ = Math.max(maxZ, p.z);
    }),
  );
  if (!Number.isFinite(minX)) {
    minX = 0;
    maxX = 10;
    minZ = 0;
    maxZ = 10;
  }

  const pad = 1.2;
  const vbX = minX - pad;
  const vbY = minZ - pad;
  const vbW = maxX - minX + pad * 2;
  const vbH = maxZ - minZ + pad * 2;

  return (
    <svg
      viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
      className={`h-full w-full select-none bg-[#0f1116] ${className}`}
      role="img"
      aria-label={`${floor.name} architectural schematic`}
    >
      {/* Subtle CAD drafting grid */}
      <defs>
        <pattern id={`grid-${floor.id}`} width="1" height="1" patternUnits="userSpaceOnUse">
          <path d="M 1 0 L 0 0 0 1" fill="none" stroke="#1b1f29" strokeWidth="0.03" />
        </pattern>
      </defs>
      <rect x={vbX} y={vbY} width={vbW} height={vbH} fill={`url(#grid-${floor.id})`} />

      {/* Rooms */}
      {floor.rooms.map((room) => {
        const b = computeRoomBounds(room.boundary);
        const pts = room.boundary.map((p) => `${p.x},${p.z}`).join(' ');
        const isSelected = selectedRoomId === room.id;
        const dimmed = highlightProvenance !== 'all' && room.source !== highlightProvenance;
        // Shift label cleanly inside L-shaped polygons (e.g., Living & Dining Hall notched by parking)
        let labelX = b.centerX;
        let labelY = b.centerZ;
        let effectiveW = b.width;
        if (room.boundary.length > 4) {
          const midZ = b.minZ + b.depth * 0.5;
          const upper = room.boundary.filter((p) => p.z < midZ);
          const lower = room.boundary.filter((p) => p.z >= midZ);
          if (upper.length >= 2 && lower.length >= 2) {
            const upperMinX = Math.min(...upper.map((p) => p.x));
            const lowerMinX = Math.min(...lower.map((p) => p.x));
            if (lowerMinX > upperMinX + 0.5) {
              labelX = (Math.max(upperMinX, lowerMinX) + b.maxX) * 0.5;
              labelY = b.minZ + b.depth * 0.56;
              effectiveW = b.maxX - lowerMinX;
            }
          }
        }
        const maxChars = Math.max(7, Math.floor(effectiveW * 4.4));
        const label =
          room.name.length > maxChars ? `${room.name.slice(0, maxChars - 1)}…` : room.name;
        const nameSize = Math.max(0.18, Math.min(0.28, effectiveW * 0.088, b.depth * 0.19));
        const areaSize = Math.max(0.15, nameSize * 0.82);
        return (
          <g
            key={room.id}
            onClick={() => onSelectRoom?.(room.id)}
            className={onSelectRoom ? 'cursor-pointer' : undefined}
            opacity={dimmed ? 0.25 : 1}
          >
            <polygon
              points={pts}
              fill={isSelected ? 'rgba(201,162,94,0.3)' : SOURCE_FILL[room.source]}
              stroke={isSelected ? '#c9a25e' : SOURCE_STROKE[room.source]}
              strokeWidth={isSelected ? 0.1 : 0.04}
            />
            <text
              x={labelX}
              y={labelY - areaSize * 0.45}
              fontSize={nameSize}
              fill="#eceae4"
              textAnchor="middle"
              fontFamily="Plus Jakarta Sans, sans-serif"
              fontWeight="600"
            >
              {label}
            </text>
            <text
              x={labelX}
              y={labelY + areaSize * 0.95}
              fontSize={areaSize}
              fill="#9ca3b0"
              textAnchor="middle"
              fontFamily="IBM Plex Mono, monospace"
            >
              {room.area.toFixed(1)} m²
            </text>
          </g>
        );
      })}

      {/* Furniture footprints */}
      {showFurniture &&
        floor.furniture.map((f) => (
          <rect
            key={f.id}
            x={f.position.x - f.dimensions.width * 0.5}
            y={f.position.z - f.dimensions.depth * 0.5}
            width={f.dimensions.width}
            height={f.dimensions.depth}
            fill="rgba(236, 234, 228, 0.08)"
            stroke="rgba(236, 234, 228, 0.24)"
            strokeWidth="0.025"
            transform={`rotate(${(f.rotation * 180) / Math.PI}, ${f.position.x}, ${f.position.z})`}
          />
        ))}

      {/* Walls */}
      {floor.walls.map((w) => (
        <line
          key={w.id}
          x1={w.start.x}
          y1={w.start.z}
          x2={w.end.x}
          y2={w.end.z}
          stroke={w.isExternal ? '#eceae4' : '#969ba6'}
          strokeWidth={w.thickness}
          strokeLinecap="square"
        />
      ))}

      {/* Openings with architectural door swing arcs & window glazing lines */}
      {floor.openings.map((op) => {
        const wall = floor.walls.find((w) => w.id === op.wallId);
        if (!wall) return null;
        const dx = wall.end.x - wall.start.x;
        const dz = wall.end.z - wall.start.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.05) return null;
        const ux = dx / len;
        const uz = dz / len;
        const nx = -uz;
        const nz = ux;
        const half = Math.min(op.width * 0.5, Math.max(0.05, len * 0.5 - 0.04));
        const clamped = Math.max(half + 0.04, Math.min(len - half - 0.04, op.offsetAlongWall));
        const s = clamped - half;
        const e = clamped + half;
        const sx = wall.start.x + ux * s;
        const sz = wall.start.z + uz * s;
        const ex = wall.start.x + ux * e;
        const ez = wall.start.z + uz * e;
        const isWin = op.type === 'window' || op.type === 'vent';
        const isReview = Boolean(op.reviewRequired || op.source === 'unknown' || op.confidence < 0.6);

        if (isWin) {
          return (
            <g key={op.id}>
              <line x1={sx} y1={sz} x2={ex} y2={ez} stroke="#0f1116" strokeWidth={wall.thickness * 1.15} />
              <line x1={sx + nx * 0.045} y1={sz + nz * 0.045} x2={ex + nx * 0.045} y2={ez + nz * 0.045} stroke="#6da2c9" strokeWidth="0.045" />
              <line x1={sx - nx * 0.045} y1={sz - nz * 0.045} x2={ex - nx * 0.045} y2={ez - nz * 0.045} stroke="#6da2c9" strokeWidth="0.045" />
            </g>
          );
        }

        if (op.type === 'sliding_door' || op.type === 'archway') {
          return (
            <g key={op.id}>
              <line x1={sx} y1={sz} x2={ex} y2={ez} stroke="#0f1116" strokeWidth={wall.thickness * 1.2} />
              <line
                x1={sx}
                y1={sz}
                x2={ex}
                y2={ez}
                stroke={isReview ? '#e88b6b' : op.type === 'archway' ? '#a6987e' : '#c9a25e'}
                strokeWidth="0.06"
                strokeDasharray={op.type === 'archway' ? '0.14 0.1' : undefined}
              />
            </g>
          );
        }

        // Standard hinged door or entrance gate with CAD leaf + quarter swing arc
        const swingSign = op.direction.startsWith('outward') ? -1 : 1;
        const hingeAtEnd = op.direction.endsWith('left');
        const hx = hingeAtEnd ? ex : sx;
        const hz = hingeAtEnd ? ez : sz;
        const lx = hx + nx * swingSign * (half * 2);
        const lz = hz + nz * swingSign * (half * 2);
        const tipX = hingeAtEnd ? sx : ex;
        const tipZ = hingeAtEnd ? sz : ez;
        const r = half * 2;
        const sweep = hingeAtEnd ? (swingSign > 0 ? 1 : 0) : swingSign > 0 ? 0 : 1;
        const strokeCol = isReview ? '#e88b6b' : op.isEntrance ? '#e8c47a' : '#c9a25e';
        return (
          <g key={op.id}>
            <line x1={sx} y1={sz} x2={ex} y2={ez} stroke="#0f1116" strokeWidth={wall.thickness * 1.25} />
            <path
              d={`M ${tipX} ${tipZ} A ${r} ${r} 0 0 ${sweep} ${lx} ${lz}`}
              fill="none"
              stroke={strokeCol}
              strokeWidth="0.032"
              strokeDasharray={isReview ? '0.09 0.08' : undefined}
              opacity={0.78}
            />
            <line x1={hx} y1={hz} x2={lx} y2={lz} stroke={strokeCol} strokeWidth={op.isEntrance ? 0.075 : 0.055} />
          </g>
        );
      })}

      {/* Staircase schematic */}
      {floor.staircases.map((st) => (
        <g key={st.id}>
          <rect
            x={st.position.x}
            y={st.position.z}
            width={st.width}
            height={st.length}
            fill="rgba(201,162,94,0.1)"
            stroke="#c9a25e"
            strokeWidth="0.06"
          />
          {Array.from({ length: 7 }).map((_, i) => {
            const ty = st.position.z + 0.25 + i * ((st.length - 0.8) / 7);
            return (
              <line
                key={i}
                x1={st.position.x}
                y1={ty}
                x2={st.position.x + st.width}
                y2={ty}
                stroke="#c9a25e"
                strokeWidth="0.03"
              />
            );
          })}
        </g>
      ))}
    </svg>
  );
};
