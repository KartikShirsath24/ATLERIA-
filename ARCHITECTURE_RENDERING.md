# ALTERIA 2.0 — Dual Rendering Architecture

ALTERIA 2.0 operates **one canonical validated architectural model** feeding two strictly separated rendering pipelines:

1. **Real-Time Interactive Engine (Three.js / WebGL)** — always available in browser for modeling, walkthroughs, interior/exterior customization, and instant snapshot capture.
2. **Offline Photorealistic Adapter (Blender 4.x / Cycles)** — optional external rendering worker integration that consumes the exact same revisioned building data or exported GLB bundle. When no worker is configured (`BLENDER_WORKER_URL` unset), offline final rendering stays disabled and never reports fake completions.

---

## 1. Shared Canonical Data & Revisions (`src/types/architecture.ts`, `src/utils/sceneRevision.ts`)

- Single canonical structure: `CanonicalBuilding` containing `floors`, `rooms`, `walls`, `openings`, `staircases`, `columns`, `furniture`, `exterior`, `lighting`, `cameras` (`CameraPreset[]`), and `calibration`.
- Deterministic revisioning via **FNV-1a checksum** (`computeBuildingChecksum`) and `stampBuildingRevision(project, note)`:
  - Automatically stamps `revision`, `revisionId` (`rev-<n>-<hash>`), and `revisionUpdatedAt` on `PUT /api/projects/:id` and AI floor-plan reconstruction.
  - Prevents duplicate revisions when geometry/materials/lighting have not changed.
- Synchronized camera math (`fovToFocalLengthMm` / `focalLengthMmToFov`) ensures Three.js vertical FOV and Blender 35mm sensor lens length frame the exact same shot.
- `createRevisionedScenePayload(project)` freezes one JSON payload (`schemaVersion: '2.0'`, `revisionId`, `checksum`, `validation`, `cameras`, `materials`, `building`) for both engines and every export.

## 2. Real-Time Three.js Engine (`src/engine/AlteriaViewport.ts`, `src/engine/buildingBuilder.ts`)

- **PBR Materials**: Sobel tangent-space `normalMap`, `roughnessMap`, `metalnessMap`, `aoMap`, world-space metric box UVs, and single-pass reflective architectural glass.
- **Lighting & Tone Mapping**: `RoomEnvironment` PMREM IBL, optional custom HDRI (`.hdr`) upload, 3-point sun/hemisphere/rim + interior warm lights, `ACESFilmicToneMapping`.
- **Three Quality Presets** (`normalizeQualityTier` supports legacy `'realtime'` / `'ultra'`):
  - `draft` (legacy `realtime`): DPR `1.0`, `512px` PCF shadows, fast interactive editing.
  - `high`: DPR `≤1.5` (`≤1.25` low-power), `1024px` PCFSoft shadows, balanced PBR.
  - `preview` (legacy `ultra`): DPR `≤2.0` (`≤1.5` low-power), `2048px` PCFSoft shadows, max real-time WebGL quality.
- **Hardware-Adaptive Rendering**: Detects software WebGL (`SwiftShader`/`llvmpipe`) and low-power/mobile devices to cap DPR, shadow resolution, anisotropy, and on-demand frame pacing.
- **Semantic Hierarchy**: Exports preserve named nodes (`building-<id>`, `floor-<id>`, `RoomSlab_<name>_<id>`, `Ceiling_<name>_<id>`, `Wall_<id>_<offset>`, `Opening_<type>_<id>`, `Column_<id>`, `Staircase_<id>`, furniture item IDs).

## 3. Blender Cycles Adapter (`src/adapters/blenderAdapter.ts`)

- Does **not** assume Blender is installed locally.
- Converts coordinates from Three.js Y-up `(x, y, z)` to Blender Z-up `(x, -z, y)`.
- Maps canonical materials to Blender `Principled BSDF` (`coatWeight`, `transmissionWeight`, `ior`, procedural bump strength).
- Maps lighting moods & sun angles to physical **Nishita Sky** + **AgX** view transform.
- Generates Blender 4.x Python scripts supporting both:
  - Direct GLB import (`--glb ./scene.glb`)
  - Canonical `bmesh` reconstruction fallback
- **External Worker Contract**:
  - Env var: `BLENDER_WORKER_URL`
  - Endpoints: `POST {BLENDER_WORKER_URL}/v1/jobs`, `GET {BLENDER_WORKER_URL}/v1/jobs/:id`
  - When unconfigured, `POST /api/render/jobs` with `engine: 'blender_cycles'` logs status `unavailable` and returns HTTP `503`.

## 4. Higgsfield Video Adapter (`src/adapters/higgsfieldAdapter.ts`)

- Optional architectural video showcase provider contract (`POST /api/video/jobs`).
- Reads `HIGGSFIELD_API_KEY` strictly from server environment (never exposed in browser UI).
- When missing, reports `disabled`, returns HTTP `503`, and never generates fake videos.

## 5. Render Studio & Export Center

- **Render Studio** (`src/components/RenderStudioView.tsx`): Select building, floor, room, shared canonical camera (with Save Framing), engine (`Three.js` vs `Blender Cycles`), quality preset (`Draft` / `High` / `Preview`), output purpose, format (`PNG` / `JPEG`), and sun/exposure lighting. Clearly distinguishes **Real-Time Preview** vs **Offline Final Render** and tracks persisted jobs in `data/render_jobs.json`.
- **Export Center** (`src/components/ExportCenterView.tsx`): Revision-stamped exports for **GLB**, **GLTF**, **OBJ**, **PNG**, **JPEG**, **Canonical Architectural JSON**, **Blender Cycles Bundle (`.py` + `.json`)**, and printable **PDF Project Report**.
