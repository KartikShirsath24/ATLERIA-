import express, { Request, Response } from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import { createSeedProject } from './src/data/seedProject.ts';
import {
  AnalysisMode,
  AnalysisProgressEvent,
  AnalysisTimings,
  Project,
  ProjectSummary,
  RenderJobRecord,
} from './src/types/architecture.ts';
import { computeTotalBuildingArea } from './src/utils/geometryMath.ts';
import {
  AiFloorAnalysis,
  AiFloorAnalysisSchema,
  AnalyzePlanRequestSchema,
  CreateProjectBodySchema,
  PROMPT_VERSION,
  resolveModelChain,
} from './src/utils/validation.ts';
import { convertAiAnalysisToBuilding, rebuildLegacyBuildingGeometry } from './src/utils/aiToCanonical.ts';
import { enrichBuildingRelationships, validateArchitecture } from './src/utils/architecturalValidator.ts';
import { DEFAULT_MATERIALS, EXTERIOR_STYLE_PRESETS } from './src/data/materials.ts';
import {
  createBlenderAdapter,
  createUnavailableBlenderJobRecord,
  getCyclesPresetParams,
} from './src/adapters/blenderAdapter.ts';
import { createHiggsfieldAdapter } from './src/adapters/higgsfieldAdapter.ts';
import {
  createRevisionedScenePayload,
  getActiveRevisionInfo,
  normalizeQualityTier,
  stampBuildingRevision,
} from './src/utils/sceneRevision.ts';

dotenv.config();

function resolveListenFlag(flag: string): string | undefined {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(`${flag}=`)) return args[i].slice(flag.length + 1);
  }
  return undefined;
}

const rawPort = Number(resolveListenFlag('--port') || process.env.PORT || 3000);
const PORT = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 3000;
const HOST = resolveListenFlag('--host') || '0.0.0.0';
const DATA_DIR = path.resolve(process.cwd(), 'data');
const UPLOADS_DIR = path.resolve(DATA_DIR, 'uploads');
const PROJECTS_FILE = path.resolve(DATA_DIR, 'projects.json');
const RENDER_JOBS_FILE = path.resolve(DATA_DIR, 'render_jobs.json');
const ANALYSIS_CACHE_FILE = path.resolve(DATA_DIR, 'analysis_cache.json');
const MAX_CACHE_ENTRIES = 60;
const GEMINI_TIMEOUT_MS = Math.min(
  180_000,
  Math.max(15_000, Number(process.env.GEMINI_ANALYSIS_TIMEOUT_MS) || 90_000),
);

const blenderAdapter = createBlenderAdapter(process.env.BLENDER_WORKER_URL);
const higgsfieldAdapter = createHiggsfieldAdapter(process.env.HIGGSFIELD_API_KEY);

interface AnalysisCacheEntry {
  analysis: AiFloorAnalysis;
  modelUsed: string;
  thinkingLevel?: string;
  cachedAt: string;
}

const activeAnalyses = new Map<string, number>();

function readAnalysisCache(): Record<string, AnalysisCacheEntry> {
  ensureStorage();
  try {
    if (fs.existsSync(ANALYSIS_CACHE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(ANALYSIS_CACHE_FILE, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, AnalysisCacheEntry>;
      }
    }
  } catch (err) {
    console.warn('[ALTERIA AI] Failed reading analysis cache:', err);
  }
  return {};
}

function writeAnalysisCache(cache: Record<string, AnalysisCacheEntry>): void {
  try {
    ensureStorage();
    const entries = Object.entries(cache).sort((a, b) =>
      String(b[1].cachedAt).localeCompare(String(a[1].cachedAt)),
    );
    const trimmed = Object.fromEntries(entries.slice(0, MAX_CACHE_ENTRIES));
    const tmpFile = `${ANALYSIS_CACHE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(trimmed), 'utf-8');
    fs.renameSync(tmpFile, ANALYSIS_CACHE_FILE);
  } catch (err) {
    console.warn('[ALTERIA AI] Failed writing analysis cache:', err);
  }
}


class AnalysisHttpError extends Error {
  statusCode: number;
  stage: AnalysisProgressEvent['stage'];
  constructor(message: string, statusCode = 502, stage: AnalysisProgressEvent['stage'] = 'failed') {
    super(message);
    this.statusCode = statusCode;
    this.stage = stage;
  }
}

async function runWithTimeout<T>(task: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new AnalysisHttpError(
              `${label} timed out after ${Math.round(timeoutMs / 1000)}s.`,
              504,
              'calling_gemini',
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isRetryableGeminiError(err: unknown): boolean {
  if (err instanceof AnalysisHttpError && (err.statusCode === 504 || err.statusCode === 503 || err.statusCode === 429)) {
    return true;
  }
  const msg = String(err instanceof Error ? err.message : err).toLowerCase();
  const status = (err as { statusCode?: number; status?: number })?.statusCode ?? (err as { status?: number })?.status;
  if (status === 503 || status === 429 || status === 502 || status === 504 || status === 500) return true;
  return /service_unavailable|high demand|overloaded|rate limit|resource_exhausted|timed out|timeout|econnreset|fetch failed/.test(msg);
}

const COMPACT_ANALYSIS_SYSTEM_INSTRUCTION = `You are ALTERIA 2.0's architectural floor-plan reconstruction engine. Convert ONLY the attached uploaded 2D drawing into accurate, non-overlapping rooms (X right, Z down, origin near 0,0) packed edge-to-edge along shared walls.
Rules:
1. Never reuse templates or invent rooms not visible in THIS drawing. Distinguish structural walls from furniture outlines (beds, sofas, tables, desks, counters, toilets, sinks), fixtures, hatching, and text/dimension annotations. Do not confuse closets or storage niches with windows.
2. Preserve original room proportions, image aspect ratio, stepped/projecting bays (dining bays, porches, verandahs), and central corridors/hallways — never flatten rooms into uniform equal-depth strips. For L-shaped, concave, or irregular rooms, include ordered polygon vertices in "boundary".
3. Match exact floor count, use 0-based floor level (Ground Floor = 0, First Floor = 1, etc.), align all floors to the same footprint origin and compass orientation, and preserve genuine upper-floor setbacks, balconies, and projections instead of forcing identical footprints across floors.
4. Give EVERY room a unique name on its floor (e.g., "Bathroom 1", "Bathroom 2", "Bedroom 1", "Bedroom 2"). Never emit duplicate room names on the same floor.
5. MANDATORY DOORS, ARCHWAYS & OPENINGS: Detect every visible entrance door, internal door, sliding door, open archway/passage (even with no door leaf), and window. For EVERY opening, ALWAYS populate: connectsToRoom ("exterior" for exterior doors/windows/main entry, or the exact unique adjacent room name for internal doors/archways), side (north/south/east/west), offsetRatio (0..1 along that wall), width (0.75-1.2m typical doors), isEntrance (true for main exterior entry, false otherwise), and swingDirection.
6. If a door or boundary is unclear or ambiguous, still emit it with confidence < 0.55, source:"unknown", reviewRequired:true, and reviewReason instead of silently omitting it.
7. Detect ALL legible rooms (living, dining, bedrooms, kitchen, bathrooms, toilets, corridors, porches, balconies, utility, staircase, study). Unclear/unlabeled spaces -> name:"Unclassified Room", type:"unclassified", source:"unknown", confidence<0.5.
8. Set dimensionsEstimated:false ONLY when written dimension labels on the plan clearly determine that room's width/depth; otherwise set dimensionsEstimated:true and explain in scaleWarning. Never invent written measurements.
9. Include staircasePosition ONLY when visibly drawn; align x,z,width,length across paired floors and include style ("dog_leg" | "straight" | "l_shaped" | "u_shaped") and rotationDeg (0/90/180/270).
10. Keep notes concise (max 4 short items).`;

function ensureStorage(): void {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  if (!fs.existsSync(PROJECTS_FILE)) {
    const seed = [createSeedProject()];
    fs.writeFileSync(PROJECTS_FILE, JSON.stringify(seed, null, 2), 'utf-8');
  }
}

function readProjects(): Project[] {
  ensureStorage();
  try {
    const raw = fs.readFileSync(PROJECTS_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed as Project[];
    }
  } catch (err) {
    console.error('Failed reading projects store, re-seeding default project:', err);
  }
  const seed = [createSeedProject()];
  writeProjects(seed);
  return seed;
}

function writeProjects(projects: Project[]): void {
  ensureStorage();
  const tmpFile = `${PROJECTS_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(projects, null, 2), 'utf-8');
  fs.renameSync(tmpFile, PROJECTS_FILE);
}

function readRenderJobs(): RenderJobRecord[] {
  ensureStorage();
  try {
    if (fs.existsSync(RENDER_JOBS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(RENDER_JOBS_FILE, 'utf-8'));
      if (Array.isArray(parsed)) return parsed as RenderJobRecord[];
    }
  } catch (err) {
    console.error('Failed reading render jobs store:', err);
  }
  return [];
}

function writeRenderJobs(jobs: RenderJobRecord[]): void {
  ensureStorage();
  const tmpFile = `${RENDER_JOBS_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(jobs.slice(0, 100), null, 2), 'utf-8');
  fs.renameSync(tmpFile, RENDER_JOBS_FILE);
}

function toSummary(p: Project): ProjectSummary {
  const rev = getActiveRevisionInfo(p.building);
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    buildingType: p.building.buildingType,
    floorCount: p.building.floors.length,
    totalAreaSqm: computeTotalBuildingArea(p.building),
    revisionNumber: rev.revision,
    revisionId: rev.revisionId,
    status: p.status,
    thumbnailUrl: p.renders[0]?.dataUrl ?? p.thumbnailUrl,
    lastModified: p.lastModified,
    createdAt: p.createdAt,
    isCalibrated: p.building.calibration.isCalibrated,
  };
}

function safeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '');
}

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

const AI_ANALYSIS_JSON_SCHEMA = {
  type: 'object',
  properties: {
    buildingType: { type: 'string' },
    architecturalStyle: { type: 'string' },
    scaleWarning: { type: 'string' },
    notes: {
      type: 'array',
      items: { type: 'string' },
    },
    floors: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          level: { type: 'integer' },
          hasStaircase: { type: 'boolean' },
          staircasePosition: {
            type: 'object',
            properties: {
              x: { type: 'number' },
              z: { type: 'number' },
              width: { type: 'number' },
              length: { type: 'number' },
              style: { type: 'string', enum: ['dog_leg', 'straight', 'l_shaped', 'u_shaped'] },
              rotationDeg: { type: 'number' },
            },
            required: ['x', 'z', 'width', 'length'],
          },
          rooms: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                type: {
                  type: 'string',
                  enum: [
                    'bedroom',
                    'living',
                    'dining',
                    'living_dining',
                    'kitchen',
                    'bathroom',
                    'toilet',
                    'balcony',
                    'utility',
                    'parking',
                    'verandah',
                    'lounge',
                    'staircase',
                    'corridor',
                    'foyer',
                    'unclassified',
                    'other',
                  ],
                },
                x: { type: 'number' },
                z: { type: 'number' },
                width: { type: 'number' },
                depth: { type: 'number' },
                dimensionsEstimated: { type: 'boolean' },
                boundary: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      x: { type: 'number' },
                      z: { type: 'number' },
                    },
                    required: ['x', 'z'],
                  },
                },
                confidence: { type: 'number' },
                source: { type: 'string', enum: ['detected', 'inferred', 'confirmed', 'unknown'] },
                notes: { type: 'string' },
              },
              required: ['name', 'type', 'x', 'z', 'width', 'depth', 'dimensionsEstimated', 'confidence', 'source'],
            },
          },
          openings: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', enum: ['door', 'window', 'sliding_door', 'archway', 'vent', 'gate'] },
                label: { type: 'string' },
                roomName: { type: 'string' },
                connectsToRoom: { type: 'string' },
                side: { type: 'string', enum: ['north', 'south', 'east', 'west'] },
                offsetRatio: { type: 'number' },
                width: { type: 'number' },
                isEntrance: { type: 'boolean' },
                swingDirection: {
                  type: 'string',
                  enum: ['inward_left', 'inward_right', 'outward_left', 'outward_right', 'sliding', 'fixed', 'none'],
                },
                reviewRequired: { type: 'boolean' },
                reviewReason: { type: 'string' },
                confidence: { type: 'number' },
                source: { type: 'string', enum: ['detected', 'inferred', 'confirmed', 'unknown'] },
              },
              required: [
                'type',
                'roomName',
                'connectsToRoom',
                'side',
                'offsetRatio',
                'width',
                'isEntrance',
                'swingDirection',
                'confidence',
                'source',
              ],
            },
          },
        },
        required: ['name', 'level', 'rooms', 'openings', 'hasStaircase'],
      },
    },
  },
  required: ['buildingType', 'architecturalStyle', 'scaleWarning', 'notes', 'floors'],
};

async function startServer() {
  ensureStorage();

  const app = express();
  app.use(express.json({ limit: '18mb' }));

  // Serve validated uploads safely from UPLOADS_DIR
  app.get('/api/uploads/:filename', (req: Request, res: Response) => {
    const requested = path.basename(String(req.params.filename || ''));
    const resolved = path.resolve(UPLOADS_DIR, requested);
    if (!resolved.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'File not found' });
      return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.sendFile(resolved);
  });

  app.get('/api/integrations/status', (_req: Request, res: Response) => {
    const bw = blenderAdapter.getWorkerStatus();
    const hf = higgsfieldAdapter.getStatus();
    res.json({
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0),
      threeJs: {
        enabled: true,
        status: 'active',
        presets: ['draft', 'high', 'preview'],
        note: 'Hardware-adaptive real-time WebGL PBR engine active locally in browser.',
      },
      blenderWorker: bw,
      higgsfield: hf,
    });
  });

  app.get('/api/projects', (_req: Request, res: Response) => {
    const projects = readProjects();
    res.json({ projects: projects.map(toSummary) });
  });

  app.get('/api/projects/:id', (req: Request, res: Response) => {
    const id = safeId(String(req.params.id));
    const project = readProjects().find((p) => p.id === id);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    // Ensure legacy saved projects carry enriched wallIds, openingIds, and room dimensions
    const needsEnrich = project.building.floors.some((f) =>
      f.rooms.some((r) => !r.dimensions || !r.wallIds || !r.openingIds),
    );
    const enrichedProject = needsEnrich
      ? { ...project, building: enrichBuildingRelationships(project.building) }
      : project;
    res.json({ project: enrichedProject });
  });

  app.post('/api/projects', (req: Request, res: Response) => {
    const parsed = CreateProjectBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid project payload', details: parsed.error.flatten() });
      return;
    }
    const projects = readProjects();
    const now = new Date().toISOString();
    const ext = EXTERIOR_STYLE_PRESETS.contemporary_indian;
    const floorCount = parsed.data.floors ?? 1;
    const emptyForUpload = Boolean(req.body?.emptyForUpload);
    const newProject: Project = {
      id: `proj-${crypto.randomUUID().slice(0, 8)}`,
      name: parsed.data.name,
      description: parsed.data.description || 'New architectural reconstruction project.',
      status: 'draft',
      createdAt: now,
      lastModified: now,
      uploadedPlans: [],
      customMaterials: [...DEFAULT_MATERIALS],
      renders: [],
      aiNotes: [],
      building: {
        id: `bldg-${crypto.randomUUID().slice(0, 8)}`,
        buildingType: parsed.data.buildingType || 'Residential House',
        architecturalStyle: 'Contemporary Indian',
        units: 'metric',
        footprint: emptyForUpload ? { width: 0, depth: 0 } : { width: 10, depth: 9 },
        plotDimensions: emptyForUpload ? { width: 14, depth: 14 } : { width: 16.5, depth: 17.5 },
        floors: Array.from({ length: emptyForUpload ? 1 : floorCount }).map((_, idx) => ({
          id: `floor-${idx}`,
          name: idx === 0 ? 'Ground Floor' : `Floor ${idx}`,
          level: idx,
          elevation: idx * 3.32,
          height: 3.1,
          slabThickness: 0.22,
          rooms: emptyForUpload
            ? []
            : [
            {
              id: `f${idx}-living`,
              name: idx === 0 ? 'Living Space' : 'Family Lounge',
              type: idx === 0 ? 'living' : 'lounge',
              floorId: `floor-${idx}`,
              boundary: [
                { x: 0, z: 0 },
                { x: 6, z: 0 },
                { x: 6, z: 5 },
                { x: 0, z: 5 },
              ],
              area: 30,
              height: 3.1,
              connectedRooms: [],
              floorMaterialId: 'mat-marble-ivory',
              wallMaterialId: 'mat-paint-ivory-int',
              confidence: 0.5,
              source: 'unknown',
              notes: 'Initial starter envelope — upload a floor plan to reconstruct actual rooms.',
            },
          ],
          walls: emptyForUpload
            ? []
            : [
            {
              id: `f${idx}-w-n`,
              floorId: `floor-${idx}`,
              start: { x: 0, z: 0 },
              end: { x: 6, z: 0 },
              thickness: 0.23,
              height: 3.1,
              isExternal: true,
              materialId: 'mat-paint-warm-white',
              openingIds: [],
              confidence: 0.5,
              source: 'unknown',
            },
            {
              id: `f${idx}-w-e`,
              floorId: `floor-${idx}`,
              start: { x: 6, z: 0 },
              end: { x: 6, z: 5 },
              thickness: 0.23,
              height: 3.1,
              isExternal: true,
              materialId: 'mat-paint-warm-white',
              openingIds: [],
              confidence: 0.5,
              source: 'unknown',
            },
            {
              id: `f${idx}-w-s`,
              floorId: `floor-${idx}`,
              start: { x: 6, z: 5 },
              end: { x: 0, z: 5 },
              thickness: 0.23,
              height: 3.1,
              isExternal: true,
              materialId: 'mat-paint-warm-white',
              openingIds: [],
              confidence: 0.5,
              source: 'unknown',
            },
            {
              id: `f${idx}-w-w`,
              floorId: `floor-${idx}`,
              start: { x: 0, z: 5 },
              end: { x: 0, z: 0 },
              thickness: 0.23,
              height: 3.1,
              isExternal: true,
              materialId: 'mat-paint-warm-white',
              openingIds: [],
              confidence: 0.5,
              source: 'unknown',
            },
          ],
          openings: [],
          staircases: [],
          columns: [],
          furniture: [],
          source: 'unknown',
        })),
        exterior: {
          style: 'contemporary_indian',
          facadeMaterialId: ext.facadeMaterialId,
          accentCladdingMaterialId: ext.accentCladdingMaterialId,
          plinthMaterialId: ext.plinthMaterialId,
          roofStyle: ext.roofStyle,
          windowStyle: ext.windowStyle,
          railingStyle: ext.railingStyle,
          showLandscaping: true,
          treeDensity: 'moderate',
          showBoundaryWall: true,
          showDriveway: true,
          showOutdoorLighting: true,
          showLouvers: true,
        },
        lighting: {
          mood: 'golden_hour',
          sunAzimuth: 138,
          sunElevation: 32,
          sunIntensity: 2.6,
          ambientIntensity: 0.62,
          exposure: 1.08,
          interiorWarmth: 0.85,
          enableShadows: true,
        },
        calibration: {
          isCalibrated: false,
          warningMessage: 'Upload a floor plan drawing and calibrate one known dimension for exact scale.',
        },
        renderQuality: 'high',
      },
    };

    projects.unshift(newProject);
    writeProjects(projects);
    res.status(201).json({ project: newProject });
  });

  app.put('/api/projects/:id', (req: Request, res: Response) => {
    const id = safeId(String(req.params.id));
    const projects = readProjects();
    const idx = projects.findIndex((p) => p.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const incoming = req.body as Partial<Project>;
    if (!incoming || typeof incoming !== 'object') {
      res.status(400).json({ error: 'Invalid update body' });
      return;
    }
    const updated = stampBuildingRevision(
      {
        ...projects[idx],
        ...incoming,
        id: projects[idx].id,
        createdAt: projects[idx].createdAt,
        lastModified: new Date().toISOString(),
      },
      'Updated architectural scene',
    );
    projects[idx] = updated;
    writeProjects(projects);
    res.json({ project: updated });
  });

  app.post('/api/projects/:id/duplicate', (req: Request, res: Response) => {
    const id = safeId(String(req.params.id));
    const projects = readProjects();
    const source = projects.find((p) => p.id === id);
    if (!source) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const now = new Date().toISOString();
    const copy: Project = {
      ...JSON.parse(JSON.stringify(source)),
      id: `proj-${crypto.randomUUID().slice(0, 8)}`,
      name: `${source.name} (Copy)`,
      createdAt: now,
      lastModified: now,
    };
    projects.unshift(copy);
    writeProjects(projects);
    res.status(201).json({ project: copy });
  });

  app.delete('/api/projects/:id', (req: Request, res: Response) => {
    const id = safeId(String(req.params.id));
    const projects = readProjects();
    const next = projects.filter((p) => p.id !== id);
    if (next.length === projects.length) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    writeProjects(next);
    res.json({ deleted: true, id });
  });

  app.post('/api/projects/:id/upload-plan', (req: Request, res: Response) => {
    const id = safeId(String(req.params.id));
    const projects = readProjects();
    const idx = projects.findIndex((p) => p.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const { fileName, mimeType, dataBase64, widthPx, heightPx, assignedFloorIds, floorRegionHint } =
      req.body ?? {};
    const allowedMime = new Set([
      'image/png',
      'image/jpeg',
      'image/webp',
      'application/pdf',
      'application/dxf',
      'text/plain',
    ]);
    if (!fileName || typeof dataBase64 !== 'string' || !allowedMime.has(mimeType)) {
      res.status(400).json({ error: 'Invalid upload file format or payload.' });
      return;
    }
    const buffer = Buffer.from(dataBase64, 'base64');
    if (buffer.length < 32) {
      res.status(400).json({ error: 'Uploaded file appears empty or corrupted.' });
      return;
    }
    if (buffer.length > 12 * 1024 * 1024) {
      res.status(413).json({ error: 'File exceeds 12 MB limit.' });
      return;
    }
    // Validate binary magic headers for image and PDF uploads
    const isPng = buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    const isJpg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    const isWebp = buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
    const isPdf = buffer.toString('ascii', 0, 4) === '%PDF';
    if (mimeType === 'image/png' && !isPng) {
      res.status(400).json({ error: 'File does not contain valid PNG image data.' });
      return;
    }
    if (mimeType === 'image/jpeg' && !isJpg) {
      res.status(400).json({ error: 'File does not contain valid JPEG image data.' });
      return;
    }
    if (mimeType === 'image/webp' && !isWebp) {
      res.status(400).json({ error: 'File does not contain valid WebP image data.' });
      return;
    }
    if (mimeType === 'application/pdf' && !isPdf) {
      res.status(400).json({ error: 'File does not contain valid PDF document data.' });
      return;
    }

    const rawExt = path.extname(String(fileName)).toLowerCase().replace(/[^a-z0-9.]/g, '');
    const safeExt =
      mimeType === 'application/pdf'
        ? '.pdf'
        : mimeType === 'image/jpeg'
          ? '.jpg'
          : mimeType === 'image/webp'
            ? '.webp'
            : mimeType === 'image/png'
              ? '.png'
              : rawExt || '.dxf';
    const storedName = `${id}-${crypto.randomUUID().slice(0, 8)}${safeExt}`;
    const targetPath = path.resolve(UPLOADS_DIR, storedName);
    if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
      res.status(400).json({ error: 'Invalid filename' });
      return;
    }
    fs.writeFileSync(targetPath, buffer);
    const asset = {
      id: `plan-${crypto.randomUUID().slice(0, 8)}`,
      projectId: id,
      fileName: String(fileName).slice(0, 120),
      mimeType,
      dataUrl: `/api/uploads/${storedName}`,
      serverPath: storedName,
      widthPx: Number(widthPx) || 0,
      heightPx: Number(heightPx) || 0,
      fileSizeBytes: buffer.length,
      assignedFloorIds: Array.isArray(assignedFloorIds) ? assignedFloorIds : ['floor-0'],
      floorRegionHint: floorRegionHint || 'full',
      rotationDeg: 0,
      brightness: 100,
      contrast: 100,
      pdfPage: mimeType === 'application/pdf' ? Math.max(1, Number(req.body?.pdfPage) || 1) : undefined,
      processingStatus: 'preparing' as const,
      uploadedAt: new Date().toISOString(),
    };
    projects[idx].uploadedPlans.push(asset);
    if (mimeType.startsWith('image/')) {
      projects[idx].thumbnailUrl = asset.dataUrl;
    }
    projects[idx].lastModified = new Date().toISOString();
    writeProjects(projects);
    res.status(201).json({ asset, project: projects[idx] });
  });

  // Upload custom GLB/GLTF 3D furniture asset safely into UPLOADS_DIR
  app.post('/api/projects/:id/upload-glb', (req: Request, res: Response) => {
    const id = safeId(String(req.params.id));
    const projects = readProjects();
    if (!projects.some((p) => p.id === id)) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const { fileName, dataBase64 } = req.body ?? {};
    if (typeof fileName !== 'string' || typeof dataBase64 !== 'string' || dataBase64.length < 16) {
      res.status(400).json({ error: 'Invalid GLB/GLTF upload payload.' });
      return;
    }
    const rawExt = path.extname(fileName).toLowerCase();
    if (rawExt !== '.glb' && rawExt !== '.gltf') {
      res.status(400).json({ error: 'Only .glb and .gltf 3D model files are supported.' });
      return;
    }
    const buffer = Buffer.from(dataBase64, 'base64');
    if (buffer.length < 12 || buffer.length > 15 * 1024 * 1024) {
      res.status(buffer.length > 15 * 1024 * 1024 ? 413 : 400).json({
        error: buffer.length > 15 * 1024 * 1024 ? '3D model exceeds 15 MB limit.' : 'Invalid or empty 3D model file.',
      });
      return;
    }
    if (rawExt === '.glb') {
      // Binary glTF files must start with ASCII magic 'glTF' (0x46546C67 LE)
      if (buffer.readUInt32LE(0) !== 0x46546c67) {
        res.status(400).json({ error: 'Invalid GLB file header.' });
        return;
      }
    } else {
      try {
        const parsedGltf = JSON.parse(buffer.toString('utf8'));
        if (!parsedGltf || typeof parsedGltf !== 'object' || !parsedGltf.asset) {
          res.status(400).json({ error: 'Invalid GLTF JSON structure (missing asset header).' });
          return;
        }
      } catch {
        res.status(400).json({ error: 'Invalid GLTF JSON encoding.' });
        return;
      }
    }
    const storedName = `${id}-asset-${crypto.randomUUID().slice(0, 8)}${rawExt}`;
    const targetPath = path.resolve(UPLOADS_DIR, storedName);
    if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
      res.status(400).json({ error: 'Invalid filename' });
      return;
    }
    fs.writeFileSync(targetPath, buffer);
    res.status(201).json({
      url: `/api/uploads/${storedName}`,
      fileName: path.basename(fileName).slice(0, 120),
    });
  });

  // Shared instrumented floor-plan analysis pipeline (used by both JSON and SSE streaming routes)
  async function executeFloorPlanAnalysis(
    rawBody: unknown,
    emit: (ev: AnalysisProgressEvent) => void,
  ): Promise<{
    analysis: AiFloorAnalysis;
    project: Project;
    uploadId?: string;
    revisionId?: string;
    validation: ReturnType<typeof validateArchitecture>;
    timings: AnalysisTimings;
    cacheHit: boolean;
  }> {
    const tTotalStart = performance.now();
    const elapsed = () => Math.round(performance.now() - tTotalStart);

    const parsed = AnalyzePlanRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new AnalysisHttpError(
        `Invalid analysis request: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        400,
        'preprocessing',
      );
    }

    if (!process.env.GEMINI_API_KEY) {
      throw new AnalysisHttpError(
        'Gemini API key is not configured on the server. Check GEMINI_API_KEY in Settings > Secrets.',
        503,
        'preprocessing',
      );
    }

    const {
      projectId,
      uploadId,
      imageBase64,
      mimeType,
      analysisBase64,
      analysisMimeType,
      floorHint,
      userInstructions,
      pdfPage,
      analysisMode,
      forceRefresh,
      imageTransformKey,
    } = parsed.data;

    const safeProjId = safeId(projectId);
    const projects = readProjects();
    const idx = projects.findIndex((p) => p.id === safeProjId);
    if (idx === -1) {
      throw new AnalysisHttpError('Project not found.', 404, 'preprocessing');
    }

    const plans = projects[idx].uploadedPlans;
    const assetIdx = uploadId
      ? plans.findIndex((p) => p.id === uploadId)
      : plans.length > 0
        ? plans.length - 1
        : -1;
    const targetAsset = assetIdx >= 0 ? plans[assetIdx] : undefined;

    const dedupeKey = `${safeProjId}:${targetAsset?.id ?? 'direct'}:${floorHint}:${analysisMode}`;
    if (activeAnalyses.has(dedupeKey)) {
      throw new AnalysisHttpError(
        'Analysis is already running for this drawing. Please wait for it to finish.',
        409,
        'preprocessing',
      );
    }
    activeAnalyses.set(dedupeKey, Date.now());

    try {
      // Stage 1: Preprocessing & file identity hashing
      const tPreStart = performance.now();
      emit({
        type: 'progress',
        stage: 'preprocessing',
        message: 'Reading uploaded drawing and preparing analysis input',
        elapsedMs: elapsed(),
        uploadId: targetAsset?.id,
      });

      let originalBase64 = imageBase64 || '';
      let originalMime: 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf' | undefined = mimeType;

      if (targetAsset?.serverPath) {
        const safeName = path.basename(targetAsset.serverPath);
        const diskPath = path.resolve(UPLOADS_DIR, safeName);
        if (diskPath.startsWith(UPLOADS_DIR + path.sep) && fs.existsSync(diskPath)) {
          originalBase64 = fs.readFileSync(diskPath).toString('base64');
          if (
            targetAsset.mimeType === 'image/png' ||
            targetAsset.mimeType === 'image/jpeg' ||
            targetAsset.mimeType === 'image/webp' ||
            targetAsset.mimeType === 'application/pdf'
          ) {
            originalMime = targetAsset.mimeType;
          }
        }
      }

      if (!originalBase64 || originalBase64.length < 20 || !originalMime) {
        throw new AnalysisHttpError(
          'No valid uploaded floor plan image or PDF found to analyze. Please upload a PNG, JPG, WebP, or PDF file.',
          400,
          'preprocessing',
        );
      }

      // Use client-optimized JPEG analysis image for raster images when provided & non-PDF
      const useOptimizedImage =
        originalMime !== 'application/pdf' && Boolean(analysisBase64 && analysisMimeType);
      const sendBase64 = useOptimizedImage ? analysisBase64! : originalBase64;
      const sendMime: 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf' =
        useOptimizedImage ? analysisMimeType! : originalMime;

      const contentHash = crypto.createHash('sha256').update(Buffer.from(originalBase64, 'base64')).digest('hex');
      const normalizedInstructions = (userInstructions || '').trim().toLowerCase();
      const effectiveTransform = (imageTransformKey || 'default').trim().toLowerCase();
      const effectivePdfPage = originalMime === 'application/pdf' ? pdfPage ?? targetAsset?.pdfPage ?? 1 : 0;
      const cacheKey = `${contentHash}|${effectiveTransform}|${floorHint}|${effectivePdfPage}|${analysisMode}|${normalizedInstructions}|${PROMPT_VERSION}`;
      const preprocessMs = Math.round(performance.now() - tPreStart);

      // Persist analyzing status
      if (targetAsset) {
        targetAsset.processingStatus = 'analyzing';
        targetAsset.processingError = undefined;
        writeProjects(projects);
      }

      // Stage 2: Content-addressed cache lookup (never crosses different images)
      const tCacheStart = performance.now();
      emit({
        type: 'progress',
        stage: 'checking_cache',
        message: forceRefresh ? 'Skipping cache (fresh analysis requested)' : 'Checking analysis cache for exact drawing match',
        elapsedMs: elapsed(),
        uploadId: targetAsset?.id,
      });

      const cache = readAnalysisCache();
      const cached = !forceRefresh ? cache[cacheKey] : undefined;
      const cacheLookupMs = Math.round(performance.now() - tCacheStart);

      let analysisData: AiFloorAnalysis;
      let geminiApiMs = 0;
      let parseMs = 0;
      let modelUsed = cached?.modelUsed ?? '';
      let thinkingLevelUsed = cached?.thinkingLevel;
      let fallbackUsed = false;
      let cacheHit = false;
      let responseChars = 0;

      if (cached) {
        analysisData = cached.analysis;
        cacheHit = true;
        emit({
          type: 'progress',
          stage: 'parsing_response',
          message: `Cache hit for identical drawing (${cached.modelUsed})`,
          elapsedMs: elapsed(),
          model: cached.modelUsed,
          thinkingLevel: cached.thinkingLevel,
          cacheHit: true,
          uploadId: targetAsset?.id,
        });
      } else {
        const regionPrompt =
          floorHint === 'left_ground_right_first'
            ? 'TWO floor plans side-by-side: LEFT = Ground Floor (level 0), RIGHT = First Floor (level 1). Reconstruct BOTH floors and align staircase x,z across both.'
            : floorHint === 'top_ground_bottom_first'
              ? 'TWO floor plans stacked: TOP = Ground Floor (level 0), BOTTOM = First Floor (level 1). Reconstruct both with aligned staircases.'
              : sendMime === 'application/pdf'
                ? `PDF document — analyze page ${effectivePdfPage} and extract every clearly legible floor layout.`
                : 'Analyze all visible floor plan layout(s), rooms, openings, and staircases strictly from this drawing.';

        const mediaBlock =
          sendMime === 'application/pdf'
            ? { type: 'document' as const, mime_type: 'application/pdf' as const, data: sendBase64 }
            : { type: 'image' as const, mime_type: sendMime, data: sendBase64 };

        const modelChain = resolveModelChain(analysisMode, { defaultTimeoutMs: GEMINI_TIMEOUT_MS });
        const tGeminiStart = performance.now();
        let rawText = '';
        let lastErr: unknown = null;

        for (let attemptIdx = 0; attemptIdx < modelChain.length; attemptIdx++) {
          const attempt = modelChain[attemptIdx];
          modelUsed = attempt.model;
          thinkingLevelUsed = attempt.thinkingLevel;

          emit({
            type: 'progress',
            stage: attemptIdx === 0 ? 'calling_gemini' : 'fallback_gemini',
            message:
              attemptIdx === 0
                ? `Sending drawing to ${attempt.model} (${attempt.thinkingLevel}, timeout ${Math.round(attempt.timeoutMs / 1000)}s)`
                : `Primary model busy/timed out — switching to ${attempt.model} (${attempt.thinkingLevel})`,
            elapsedMs: elapsed(),
            model: attempt.model,
            thinkingLevel: attempt.thinkingLevel,
            uploadId: targetAsset?.id,
          });

          if (attemptIdx > 0) fallbackUsed = true;

          const heartbeat = setInterval(() => {
            emit({
              type: 'heartbeat',
              stage: attemptIdx === 0 ? 'calling_gemini' : 'fallback_gemini',
              message: `Waiting on ${attempt.model} (${Math.round(elapsed() / 1000)}s elapsed)`,
              elapsedMs: elapsed(),
              model: attempt.model,
              thinkingLevel: attempt.thinkingLevel,
              uploadId: targetAsset?.id,
            });
          }, 2000);

          try {
            const interaction = await runWithTimeout(
              ai.interactions.create({
                model: attempt.model,
                store: false,
                system_instruction: COMPACT_ANALYSIS_SYSTEM_INSTRUCTION,
                generation_config: { thinking_level: attempt.thinkingLevel },
                input: [
                  mediaBlock,
                  {
                    type: 'text',
                    text: `${regionPrompt}\nFile: ${targetAsset?.fileName ?? 'uploaded_plan'}${userInstructions?.trim() ? `\nGuidance: ${userInstructions.trim()}` : ''}\nReturn JSON matching schema.`,
                  },
                ],
                response_format: {
                  type: 'text',
                  mime_type: 'application/json',
                  schema: AI_ANALYSIS_JSON_SCHEMA,
                },
              }),
              attempt.timeoutMs,
              `${attempt.model}`,
            );

            rawText = interaction.output_text?.trim() || '';
            if (!rawText) {
              throw new AnalysisHttpError(`${attempt.model} returned an empty response.`, 502, 'parsing_response');
            }
            lastErr = null;
            break;
          } catch (err) {
            lastErr = err;
            const retryable = isRetryableGeminiError(err);
            console.warn(
              `[ALTERIA AI] [${targetAsset?.id ?? 'direct'}] attempt ${attemptIdx + 1}/${modelChain.length} (${attempt.model}) failed (retryable=${retryable}):`,
              err instanceof Error ? err.message : err,
            );
            if (!retryable || attemptIdx === modelChain.length - 1) {
              break;
            }
          } finally {
            clearInterval(heartbeat);
          }
        }

        geminiApiMs = Math.round(performance.now() - tGeminiStart);

        if (lastErr) {
          if (lastErr instanceof AnalysisHttpError) throw lastErr;
          const msg = lastErr instanceof Error ? lastErr.message : 'Unexpected Gemini API error';
          const status = isRetryableGeminiError(lastErr) ? 503 : 502;
          throw new AnalysisHttpError(
            status === 503
              ? `Gemini Vision is temporarily overloaded or unavailable. Please retry in a moment. (${msg})`
              : msg,
            status,
            'calling_gemini',
          );
        }

        // Stage 3: Parse & validate JSON against canonical schema
        responseChars = rawText.length;
        const tParseStart = performance.now();
        emit({
          type: 'progress',
          stage: 'parsing_response',
          message: `Parsing structured architectural JSON (${responseChars} chars)`,
          elapsedMs: elapsed(),
          model: modelUsed,
          thinkingLevel: thinkingLevelUsed,
          uploadId: targetAsset?.id,
        });

        let jsonObj: unknown;
        try {
          jsonObj = JSON.parse(rawText);
        } catch {
          throw new AnalysisHttpError(
            'Gemini returned malformed JSON for this drawing. Please retry or switch to Detailed mode.',
            422,
            'parsing_response',
          );
        }

        if (jsonObj && typeof jsonObj === 'object' && Array.isArray((jsonObj as { floors?: unknown[] }).floors)) {
          for (const fl of (jsonObj as { floors: Array<Record<string, unknown>> }).floors) {
            const sp = fl.staircasePosition as { width?: number; length?: number } | undefined;
            if (!fl.hasStaircase || !sp || !(Number(sp.width) > 0) || !(Number(sp.length) > 0)) {
              delete fl.staircasePosition;
            }
          }
        }

        const validated = AiFloorAnalysisSchema.safeParse(jsonObj);
        if (!validated.success) {
          const issues = validated.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
          throw new AnalysisHttpError(
            `AI output did not match architectural schema (${issues}). Please retry.`,
            422,
            'parsing_response',
          );
        }
        analysisData = validated.data;
        parseMs = Math.round(performance.now() - tParseStart);

        cache[cacheKey] = {
          analysis: analysisData,
          modelUsed,
          thinkingLevel: thinkingLevelUsed,
          cachedAt: new Date().toISOString(),
        };
        writeAnalysisCache(cache);
      }

      // Stage 4: Convert AI analysis into canonical building model
      const tConvStart = performance.now();
      emit({
        type: 'progress',
        stage: 'converting_canonical',
        message: 'Reconstructing walls, openings, staircases, and rooms',
        elapsedMs: elapsed(),
        model: modelUsed,
        cacheHit,
        uploadId: targetAsset?.id,
      });

      const freshBuildingId = `bldg-${crypto.randomUUID().slice(0, 8)}`;
      const reconstructed = convertAiAnalysisToBuilding(analysisData, freshBuildingId);
      reconstructed.promptVersion = PROMPT_VERSION;
      reconstructed.analysisModel = modelUsed;
      reconstructed.analysisThinkingLevel = thinkingLevelUsed;
      reconstructed.analysisFallbackUsed = fallbackUsed;
      const canonicalConvertMs = Math.round(performance.now() - tConvStart);

      // Stage 5: Architectural geometry validation
      const tValStart = performance.now();
      emit({
        type: 'progress',
        stage: 'validating_geometry',
        message: 'Validating wall connectivity, openings, and furniture clearances',
        elapsedMs: elapsed(),
        model: modelUsed,
        cacheHit,
        uploadId: targetAsset?.id,
      });

      const validationReport = validateArchitecture(reconstructed);
      const validateMs = Math.round(performance.now() - tValStart);

      // Stage 6: Persist canonical building revision
      const tPersistStart = performance.now();
      emit({
        type: 'progress',
        stage: 'saving_model',
        message: 'Saving new building revision and clearing stale renders',
        elapsedMs: elapsed(),
        model: modelUsed,
        cacheHit,
        uploadId: targetAsset?.id,
      });

      const latestProjects = readProjects();
      const latestIdx = latestProjects.findIndex((p) => p.id === safeProjId);
      if (latestIdx === -1) {
        throw new AnalysisHttpError('Project was removed during analysis.', 404, 'saving_model');
      }
      const latestAssetIdx = targetAsset
        ? latestProjects[latestIdx].uploadedPlans.findIndex((p) => p.id === targetAsset.id)
        : -1;

      const nextPlans = latestProjects[latestIdx].uploadedPlans.map((p, pIdx) =>
        pIdx === latestAssetIdx
          ? { ...p, processingStatus: 'completed' as const, processingError: undefined }
          : p,
      );

      const updatedProject = stampBuildingRevision(
        {
          ...latestProjects[latestIdx],
          uploadedPlans: nextPlans,
          building: reconstructed,
          status: 'needs_calibration',
          renders: [],
          thumbnailUrl: targetAsset?.mimeType.startsWith('image/')
            ? targetAsset.dataUrl
            : latestProjects[latestIdx].thumbnailUrl,
          aiNotes: [
            `Source drawing: ${targetAsset?.fileName ?? 'uploaded file'} (${targetAsset?.id ?? 'direct'}) · Model: ${modelUsed}${thinkingLevelUsed ? ` (${thinkingLevelUsed})` : ''}${cacheHit ? ' [cached]' : ''}`,
            ...analysisData.notes,
          ],
          lastAiAnalyzedAt: new Date().toISOString(),
          lastModified: new Date().toISOString(),
        },
        `Reconstructed from ${targetAsset?.fileName ?? 'uploaded plan'} (${targetAsset?.id ?? 'upload'}) via ${modelUsed}`,
      );

      if (latestAssetIdx >= 0) {
        updatedProject.uploadedPlans[latestAssetIdx] = {
          ...updatedProject.uploadedPlans[latestAssetIdx],
          analyzedRevisionId: updatedProject.building.revisionId,
          promptVersion: PROMPT_VERSION,
          analysisModel: modelUsed,
          analysisFallbackUsed: fallbackUsed,
        };
      }

      latestProjects[latestIdx] = updatedProject;
      writeProjects(latestProjects);
      const persistMs = Math.round(performance.now() - tPersistStart);
      const totalMs = Math.round(performance.now() - tTotalStart);

      const timings: AnalysisTimings = {
        preprocessMs,
        cacheLookupMs,
        geminiApiMs,
        parseMs,
        canonicalConvertMs,
        validateMs,
        persistMs,
        totalMs,
        modelUsed,
        thinkingLevel: thinkingLevelUsed,
        cacheHit,
        fallbackUsed,
        responseChars,
      };

      const floorsCount = reconstructed.floors.length;
      const roomsCount = reconstructed.floors.reduce((acc, f) => acc + f.rooms.length, 0);
      const openingsCount = reconstructed.floors.reduce((acc, f) => acc + f.openings.length, 0);
      console.log(
        `[ALTERIA AI] [${targetAsset?.id ?? 'direct'}] mode=${analysisMode} cache=${cacheHit ? 'HIT' : 'MISS'} model=${modelUsed}(${thinkingLevelUsed ?? 'default'})${fallbackUsed ? '[fallback]' : ''} opt=${useOptimizedImage} | preprocess=${preprocessMs}ms cacheLookup=${cacheLookupMs}ms geminiApi=${geminiApiMs}ms parse=${parseMs}ms convert=${canonicalConvertMs}ms validate=${validateMs}ms persist=${persistMs}ms total=${totalMs}ms | floors=${floorsCount} rooms=${roomsCount} openings=${openingsCount}`,
      );

      return {
        analysis: analysisData,
        project: updatedProject,
        uploadId: targetAsset?.id,
        revisionId: updatedProject.building.revisionId,
        validation: validationReport,
        timings,
        cacheHit,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unexpected Gemini API error';
      if (targetAsset) {
        const refreshed = readProjects();
        const rIdx = refreshed.findIndex((p) => p.id === safeProjId);
        if (rIdx >= 0) {
          const pIdx = refreshed[rIdx].uploadedPlans.findIndex((p) => p.id === targetAsset.id);
          if (pIdx >= 0) {
            refreshed[rIdx].uploadedPlans[pIdx].processingStatus = 'failed';
            refreshed[rIdx].uploadedPlans[pIdx].processingError = msg;
            writeProjects(refreshed);
          }
        }
      }
      throw err;
    } finally {
      activeAnalyses.delete(dedupeKey);
    }
  }

  // Real-time SSE endpoint emitting authentic backend stage timings & heartbeats
  app.post('/api/ai/analyze-floorplan-stream', async (req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    let closed = false;
    res.on('close', () => {
      if (!res.writableEnded) closed = true;
    });

    const emit = (event: AnalysisProgressEvent) => {
      if (closed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      const result = await executeFloorPlanAnalysis(req.body, emit);
      emit({
        type: 'complete',
        stage: 'completed',
        message: result.cacheHit
          ? `Loaded verified analysis from cache in ${result.timings.totalMs}ms`
          : `Analysis completed in ${(result.timings.totalMs / 1000).toFixed(1)}s via ${result.timings.modelUsed}`,
        elapsedMs: result.timings.totalMs,
        model: result.timings.modelUsed,
        thinkingLevel: result.timings.thinkingLevel,
        fallbackUsed: result.timings.fallbackUsed,
        cacheHit: result.cacheHit,
        timings: result.timings,
        uploadId: result.uploadId,
        revisionId: result.revisionId,
        project: result.project,
        analysis: result.analysis,
        validation: result.validation,
      });
    } catch (err) {
      const statusCode = err instanceof AnalysisHttpError ? err.statusCode : 502;
      const stage = err instanceof AnalysisHttpError ? err.stage : 'failed';
      const msg = err instanceof Error ? err.message : 'Unexpected analysis error.';
      emit({
        type: 'error',
        stage,
        message: msg,
        error: msg,
        statusCode,
        elapsedMs: 0,
      });
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  // Backwards-compatible JSON endpoint sharing the exact same instrumented pipeline
  app.post('/api/ai/analyze-floorplan', async (req: Request, res: Response) => {
    try {
      const result = await executeFloorPlanAnalysis(req.body, () => {});
      res.json(result);
    } catch (err) {
      const statusCode = err instanceof AnalysisHttpError ? err.statusCode : 502;
      const msg = err instanceof Error ? err.message : 'Unexpected Gemini API error';
      res.status(statusCode).json({ error: msg });
    }
  });

  // Deterministic zero-AI geometry rebuild for legacy projects (never mutates projects on GET)
  app.post('/api/projects/:id/rebuild-geometry', (req: Request, res: Response) => {
    const id = safeId(String(req.params.id));
    const projects = readProjects();
    const idx = projects.findIndex((p) => p.id === id);
    if (idx === -1) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const repairFurniture = req.body?.repairFurniture !== false;
    const rebuilt = rebuildLegacyBuildingGeometry(projects[idx].building, { repairFurniture });
    const updatedProject = stampBuildingRevision(
      {
        ...projects[idx],
        building: rebuilt.building,
        renders: [],
        lastModified: new Date().toISOString(),
      },
      `Rebuilt atomic walls & openings deterministically (${rebuilt.reattachedOpenings} opening(s) re-attached, ${rebuilt.movedFurnitureCount} item(s) adjusted)`,
    );
    projects[idx] = updatedProject;
    writeProjects(projects);
    res.json({
      project: updatedProject,
      movedFurnitureCount: rebuilt.movedFurnitureCount,
      reattachedOpenings: rebuilt.reattachedOpenings,
      unplacedOpenings: rebuilt.unplacedOpenings,
    });
  });

  // Render job tracking across Three.js real-time captures and Blender Cycles external worker
  app.get('/api/render/jobs', (req: Request, res: Response) => {
    const projectId = typeof req.query.projectId === 'string' ? safeId(req.query.projectId) : '';
    const jobs = readRenderJobs();
    res.json({
      jobs: projectId ? jobs.filter((j) => j.projectId === projectId) : jobs,
    });
  });

  app.get('/api/render/jobs/:jobId', (req: Request, res: Response) => {
    const jobId = safeId(String(req.params.jobId));
    const job = readRenderJobs().find((j) => j.id === jobId);
    if (!job) {
      res.status(404).json({ error: 'Render job not found' });
      return;
    }
    res.json({ job });
  });

  app.post('/api/render/jobs', async (req: Request, res: Response) => {
    const body = req.body ?? {};
    const projectId = safeId(String(body.projectId || ''));
    const project = readProjects().find((p) => p.id === projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }

    const rev = getActiveRevisionInfo(project.building);
    const engine = body.engine === 'blender_cycles' ? 'blender_cycles' : 'threejs';
    const quality = normalizeQualityTier(body.quality);
    const purpose = typeof body.purpose === 'string' ? body.purpose : 'exterior_arch';
    const outputFormat = body.outputFormat === 'jpeg' ? 'jpeg' : 'png';
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 120) : 'Studio Render';
    const now = new Date().toISOString();

    if (engine === 'threejs') {
      const record: RenderJobRecord = {
        id: `job-${Date.now().toString(36)}`,
        projectId: project.id,
        revisionId: rev.revisionId,
        revisionNumber: rev.revision,
        label,
        engine: 'threejs',
        purpose: purpose as RenderJobRecord['purpose'],
        quality,
        status: 'completed',
        floorId: typeof body.floorId === 'string' ? body.floorId : undefined,
        roomId: typeof body.roomId === 'string' ? body.roomId : undefined,
        cameraId: typeof body.cameraId === 'string' ? body.cameraId : undefined,
        cameraName: typeof body.cameraName === 'string' ? body.cameraName : undefined,
        lightingMood: project.building.lighting.mood,
        resolution: typeof body.resolution === 'string' ? body.resolution : 'Viewport native',
        outputFormat,
        outputUrl: typeof body.outputUrl === 'string' ? body.outputUrl : undefined,
        createdAt: now,
        updatedAt: now,
      };
      const jobs = [record, ...readRenderJobs()];
      writeRenderJobs(jobs);
      res.status(201).json({ job: record });
      return;
    }

    // Offline Blender Cycles path — strictly never simulates a completed render when unconfigured
    const params = getCyclesPresetParams(quality);
    const bwStatus = blenderAdapter.getWorkerStatus();
    if (!bwStatus.enabled) {
      const unavailable = createUnavailableBlenderJobRecord(
        project.id,
        rev.revisionId,
        rev.revision,
        label,
        purpose as RenderJobRecord['purpose'],
        quality,
        project.building.lighting.mood,
        `${params.resolutionX}×${params.resolutionY}`,
        params.samples,
        outputFormat,
        typeof body.cameraId === 'string' ? body.cameraId : undefined,
        typeof body.cameraName === 'string' ? body.cameraName : undefined,
        typeof body.floorId === 'string' ? body.floorId : undefined,
        typeof body.roomId === 'string' ? body.roomId : undefined,
      );
      const jobs = [unavailable, ...readRenderJobs()];
      writeRenderJobs(jobs);
      res.status(503).json({
        error: bwStatus.note,
        job: unavailable,
      });
      return;
    }

    // Configured external worker contract dispatch
    const workerUrl = (process.env.BLENDER_WORKER_URL || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(workerUrl)) {
      res.status(500).json({ error: 'BLENDER_WORKER_URL must begin with http:// or https://.' });
      return;
    }
    const scene = createRevisionedScenePayload(project);
    const camera = scene.cameras.find((c) => c.id === body.cameraId) ?? scene.cameras[0];
    const requestPayload = blenderAdapter.buildJobRequest(project, {
      purpose: purpose as RenderJobRecord['purpose'],
      qualityTier: quality,
      camera,
      outputFormat,
      glbInputUrl: typeof body.glbInputUrl === 'string' ? body.glbInputUrl : undefined,
    });

    try {
      const workerRes = await fetch(`${workerUrl}/v1/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job: requestPayload, scene }),
      });
      if (!workerRes.ok) {
        throw new Error(`Blender worker returned HTTP ${workerRes.status}`);
      }
      const queued: RenderJobRecord = {
        id: requestPayload.jobId,
        projectId: project.id,
        revisionId: rev.revisionId,
        revisionNumber: rev.revision,
        label,
        engine: 'blender_cycles',
        purpose: purpose as RenderJobRecord['purpose'],
        quality,
        status: 'queued',
        floorId: typeof body.floorId === 'string' ? body.floorId : undefined,
        roomId: typeof body.roomId === 'string' ? body.roomId : undefined,
        cameraId: camera?.id,
        cameraName: camera?.name,
        lightingMood: project.building.lighting.mood,
        resolution: `${params.resolutionX}×${params.resolutionY}`,
        samples: params.samples,
        outputFormat,
        createdAt: now,
        updatedAt: now,
      };
      writeRenderJobs([queued, ...readRenderJobs()]);
      res.status(202).json({ job: queued });
    } catch (err) {
      const failed: RenderJobRecord = {
        id: requestPayload.jobId,
        projectId: project.id,
        revisionId: rev.revisionId,
        revisionNumber: rev.revision,
        label,
        engine: 'blender_cycles',
        purpose: purpose as RenderJobRecord['purpose'],
        quality,
        status: 'failed',
        lightingMood: project.building.lighting.mood,
        resolution: `${params.resolutionX}×${params.resolutionY}`,
        samples: params.samples,
        outputFormat,
        errorMessage: err instanceof Error ? err.message : 'Unable to reach Blender worker',
        createdAt: now,
        updatedAt: now,
      };
      writeRenderJobs([failed, ...readRenderJobs()]);
      res.status(502).json({ error: failed.errorMessage, job: failed });
    }
  });

  app.delete('/api/render/jobs/:jobId', (req: Request, res: Response) => {
    const jobId = safeId(String(req.params.jobId));
    const next = readRenderJobs().filter((j) => j.id !== jobId);
    writeRenderJobs(next);
    res.json({ ok: true });
  });

  // Optional Higgsfield video generation contract (strictly disabled without server env key)
  app.post('/api/video/jobs', async (req: Request, res: Response) => {
    const hf = higgsfieldAdapter.getStatus();
    if (!hf.enabled) {
      res.status(503).json({
        error: hf.note,
        status: 'disabled',
      });
      return;
    }
    const body = req.body ?? {};
    const projectId = safeId(String(body.projectId || ''));
    const project = readProjects().find((p) => p.id === projectId);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const rev = getActiveRevisionInfo(project.building);
    const job = await higgsfieldAdapter.submitVideoJob({
      projectId: project.id,
      revisionId: rev.revisionId,
      prompt: String(body.prompt || 'Architectural showcase walkthrough').slice(0, 400),
      sourceImageUrl: typeof body.sourceImageUrl === 'string' ? body.sourceImageUrl : undefined,
      durationSec: body.durationSec === 6 || body.durationSec === 8 ? body.durationSec : 4,
      aspectRatio: body.aspectRatio === '9:16' || body.aspectRatio === '1:1' ? body.aspectRatio : '16:9',
      cameraMotion: 'slow_dolly_in',
    });
    res.status(501).json({ error: job.errorMessage, job });
  });

  app.get('/api/blender/bundle/:id', (req: Request, res: Response) => {
    const id = safeId(String(req.params.id));
    const project = readProjects().find((p) => p.id === id);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const quality = normalizeQualityTier(String(req.query.quality || project.building.renderQuality));
    const purpose = (typeof req.query.purpose === 'string' ? req.query.purpose : 'exterior_arch') as RenderJobRecord['purpose'];
    const outputFormat = req.query.format === 'jpeg' ? 'jpeg' : 'png';
    const cameraId = typeof req.query.cameraId === 'string' ? req.query.cameraId : undefined;

    const scene = createRevisionedScenePayload(project);
    const camera = scene.cameras.find((c) => c.id === cameraId) ?? scene.cameras[0];
    const job = blenderAdapter.buildJobRequest(project, {
      purpose,
      qualityTier: quality,
      camera,
      outputFormat,
    });
    const pythonScript = blenderAdapter.generatePythonScript(scene, job);
    res.json({
      schemaVersion: '2.0',
      revisionId: scene.revisionId,
      revision: scene.revision,
      checksum: scene.checksum,
      workerStatus: blenderAdapter.getWorkerStatus(),
      job,
      pythonScript,
      scene,
    });
  });

  app.get('/api/blender/script/:id', (req: Request, res: Response) => {
    const id = safeId(String(req.params.id));
    const project = readProjects().find((p) => p.id === id);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const scene = createRevisionedScenePayload(project);
    const job = blenderAdapter.buildJobRequest(project, {
      purpose: 'exterior_arch',
      qualityTier: normalizeQualityTier(project.building.renderQuality),
      camera: scene.cameras[0],
      outputFormat: 'png',
    });
    const script = blenderAdapter.generatePythonScript(scene, job);
    res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${job.scriptFilename}"`,
    );
    res.send(script);
  });

  // Vite middleware in dev, static dist in prod
  const isProd = process.env.NODE_ENV === 'production';
  let viteInstance: Awaited<ReturnType<typeof createViteServer>> | null = null;
  if (!isProd) {
    viteInstance = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(viteInstance.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const httpServer = app.listen(PORT, HOST, () => {
    console.log(`ALTERIA 2.0 server listening on http://localhost:${PORT}`);
  });

  const shutdown = async () => {
    httpServer.close();
    if (viteInstance) {
      await viteInstance.close().catch(() => {});
    }
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
