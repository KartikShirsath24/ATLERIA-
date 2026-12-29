import express, { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import { createSeedProject } from './src/data/seedProject.ts';
import { Project, ProjectSummary, RenderJobRecord } from './src/types/architecture.ts';
import { computeTotalBuildingArea } from './src/utils/geometryMath.ts';
import {
  AiFloorAnalysisSchema,
  AnalyzePlanRequestSchema,
  CreateProjectBodySchema,
} from './src/utils/validation.ts';
import { convertAiAnalysisToBuilding } from './src/utils/aiToCanonical.ts';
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

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.cwd(), 'data');
const UPLOADS_DIR = path.resolve(DATA_DIR, 'uploads');
const PROJECTS_FILE = path.resolve(DATA_DIR, 'projects.json');
const RENDER_JOBS_FILE = path.resolve(DATA_DIR, 'render_jobs.json');

const blenderAdapter = createBlenderAdapter(process.env.BLENDER_WORKER_URL);
const higgsfieldAdapter = createHiggsfieldAdapter(process.env.HIGGSFIELD_API_KEY);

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
                x: { type: 'number', description: 'Bounding-box minimum X coordinate.' },
                z: { type: 'number', description: 'Bounding-box minimum Z coordinate.' },
                width: { type: 'number', description: 'Bounding-box width.' },
                depth: { type: 'number', description: 'Bounding-box depth.' },
                boundary: {
                  type: 'array',
                  description: 'Ordered polygon vertices around the actual room boundary. Use 3+ points; preserve L-shaped and irregular outlines.',
                  items: {
                    type: 'object',
                    properties: { x: { type: 'number' }, z: { type: 'number' } },
                    required: ['x', 'z'],
                  },
                },
                confidence: { type: 'number' },
                source: { type: 'string', enum: ['detected', 'inferred', 'confirmed', 'unknown'] },
                notes: { type: 'string' },
              },
              required: ['name', 'type', 'x', 'z', 'width', 'depth', 'confidence', 'source'],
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
                side: { type: 'string', enum: ['north', 'south', 'east', 'west'] },
                width: { type: 'number' },
                offsetRatio: { type: 'number', description: 'Opening centre position along the wall, from 0 at wall start to 1 at wall end.' },
                confidence: { type: 'number' },
                source: { type: 'string', enum: ['detected', 'inferred', 'confirmed', 'unknown'] },
              },
              required: ['type', 'roomName', 'side', 'width', 'confidence', 'source'],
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

  // Real server-side Gemini Vision architectural floor plan analysis
  app.post('/api/ai/analyze-floorplan', async (req: Request, res: Response) => {
    const parsed = AnalyzePlanRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid analysis request', details: parsed.error.flatten() });
      return;
    }

    if (!process.env.GEMINI_API_KEY) {
      res.status(503).json({
        error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets to run live AI floor plan analysis.',
      });
      return;
    }

    const { projectId, uploadId, imageBase64, mimeType, floorHint, userInstructions, pdfPage } = parsed.data;
    const projects = readProjects();
    const idx = projects.findIndex((p) => p.id === safeId(projectId));
    if (idx === -1) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }

    // Resolve the EXACT uploaded plan asset (by uploadId, or latest uploaded plan — NEVER index 0 demo plan!)
    const plans = projects[idx].uploadedPlans;
    const assetIdx = uploadId
      ? plans.findIndex((p) => p.id === uploadId)
      : plans.length > 0
        ? plans.length - 1
        : -1;
    if (uploadId && assetIdx < 0) {
      res.status(404).json({ error: 'The selected upload was not found in this project. Please select the drawing again.' });
      return;
    }
    const targetAsset = assetIdx >= 0 ? plans[assetIdx] : undefined;

    let resolvedBase64 = imageBase64 || '';
    let resolvedMime: 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf' | undefined = mimeType;

    // Prefer reading the actual newly uploaded file directly from server storage to eliminate stale/cached client payloads
    if (targetAsset?.serverPath) {
      const safeName = path.basename(targetAsset.serverPath);
      const diskPath = path.resolve(UPLOADS_DIR, safeName);
      if (!diskPath.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(diskPath)) {
        res.status(404).json({ error: 'The uploaded drawing file is missing from server storage. Please upload it again.' });
        return;
      }
      const diskBytes = fs.readFileSync(diskPath);
      resolvedBase64 = diskBytes.toString('base64');
      if (
        targetAsset.mimeType === 'image/png' ||
        targetAsset.mimeType === 'image/jpeg' ||
        targetAsset.mimeType === 'image/webp' ||
        targetAsset.mimeType === 'application/pdf'
      ) {
        resolvedMime = targetAsset.mimeType;
      }
    }

    if (!resolvedBase64 || resolvedBase64.length < 20 || !resolvedMime) {
      res.status(400).json({
        error: 'No valid uploaded floor plan image or PDF found to analyze. Please upload a PNG, JPG, WebP, or PDF file.',
      });
      return;
    }

    if (targetAsset) {
      targetAsset.processingStatus = 'analyzing';
      targetAsset.processingError = undefined;
      writeProjects(projects);
    }

    const regionPrompt =
      floorHint === 'left_ground_right_first'
        ? 'IMPORTANT: This drawing contains TWO floor plans side by side. The LEFT drawing is GROUND FLOOR (level 0). The RIGHT drawing is FIRST FLOOR (level 1). Reconstruct BOTH floors cleanly and align the staircase x, z coordinates vertically across both floors.'
        : floorHint === 'top_ground_bottom_first'
          ? 'This drawing contains Ground Floor on top (level 0) and First Floor below (level 1). Reconstruct both with aligned staircases.'
          : resolvedMime === 'application/pdf'
            ? `This is an architectural PDF document. Focus primarily on page ${pdfPage ?? targetAsset?.pdfPage ?? 1} and extract every clearly legible floor layout.`
            : 'Analyze the visible floor plan layout(s) strictly from this uploaded image and return every clearly readable floor.';

    try {
      const mediaBlock =
        resolvedMime === 'application/pdf'
          ? {
              type: 'document' as const,
              mime_type: 'application/pdf' as const,
              data: resolvedBase64,
            }
          : {
              type: 'image' as const,
              mime_type: resolvedMime,
              data: resolvedBase64,
            };

      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction: `You are ALTERIA's architectural floor-plan reconstruction engine. Analyze ONLY the currently attached uploaded drawing. Use one consistent coordinate system per building: X increases right, Z increases down/south, origin near the top-left of the plan. Coordinates are proportional metres unless a legible dimension permits calibrated metric scale.
Rules:
1. Never reuse a template or invent rooms, labels, doors, windows, stairs, or dimensions not supported by THIS drawing.
2. Return exactly the floors visible in THIS drawing. For a two-panel sheet, follow the user's stated panel arrangement and keep corresponding stair positions aligned.
3. Trace each room's actual perimeter as an ordered polygon with at least 3 vertices. Preserve L-shapes, recesses, alcoves, and other irregular outlines; do NOT simplify every room to a rectangle.
4. Also return x, z, width, and depth as the polygon's axis-aligned bounding box for compatibility. The boundary polygon is the authoritative room shape.
5. Use shared coordinates for genuinely shared wall segments. Do not force unrelated room edges to touch, and do not fill unknown gaps with invented rooms.
6. For every visible door/window/opening, identify its room, cardinal wall side, width, and offsetRatio: the opening centre's position along that wall from 0 (start) to 1 (end). Do not default all openings to wall centres unless the drawing actually shows them there.
7. Mark directly legible geometry and labels as detected; estimates as inferred; unclear elements as unknown with confidence below 0.5. If uncertain, state it in notes and scaleWarning.
8. Preserve relative proportions. Never claim exact real-world dimensions when no reliable scale is visible.
9. Include staircase geometry only when a staircase is visible.`,
        input: [
          mediaBlock,
          {
            type: 'text',
            text: `${regionPrompt}\nSource file: ${targetAsset?.fileName ?? 'uploaded_plan'}\n${userInstructions ? `User guidance: ${userInstructions}` : ''}\nReturn structured JSON matching the schema.`,
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: AI_ANALYSIS_JSON_SCHEMA,
        },
      });

      const rawText = interaction.output_text?.trim();
      if (!rawText) {
        throw new Error('Gemini returned an empty response for this floor plan.');
      }

      const jsonObj = JSON.parse(rawText);
      const validated = AiFloorAnalysisSchema.safeParse(jsonObj);
      if (!validated.success) {
        throw new Error('AI response did not satisfy canonical architectural JSON schema.');
      }

      // Generate a brand-new building ID so Three.js always disposes previous geometry and builds fresh!
      const freshBuildingId = `bldg-${crypto.randomUUID().slice(0, 8)}`;
      const reconstructed = convertAiAnalysisToBuilding(validated.data, freshBuildingId);
      const validationReport = validateArchitecture(reconstructed);

      // Re-read immediately before committing so edits/uploads made while Gemini was
      // running are not overwritten by the stale project snapshot captured at request start.
      const latestProjects = readProjects();
      const latestIdx = latestProjects.findIndex((p) => p.id === safeId(projectId));
      if (latestIdx < 0) throw new Error('Project was deleted while floor-plan analysis was running.');
      const latestProject = latestProjects[latestIdx];
      const latestAssetIdx = targetAsset
        ? latestProject.uploadedPlans.findIndex((p) => p.id === targetAsset.id)
        : -1;
      if (targetAsset && latestAssetIdx < 0) {
        throw new Error('The analyzed upload was removed before reconstruction could be saved.');
      }
      const nextPlans = latestProject.uploadedPlans.map((p, pIdx) =>
        pIdx === latestAssetIdx
          ? {
              ...p,
              processingStatus: 'completed' as const,
              processingError: undefined,
            }
          : p,
      );

      const updatedProject = stampBuildingRevision(
        {
          ...latestProject,
          uploadedPlans: nextPlans,
          building: reconstructed,
          status: 'needs_calibration',
          renders: [], // Clear previous building renders so stale previews never show for a newly reconstructed building
          thumbnailUrl: targetAsset?.mimeType.startsWith('image/') ? targetAsset.dataUrl : latestProject.thumbnailUrl,
          aiNotes: [
            `Source drawing: ${targetAsset?.fileName ?? 'uploaded file'} (${targetAsset?.id ?? 'direct'})`,
            ...validated.data.notes,
          ],
          lastAiAnalyzedAt: new Date().toISOString(),
          lastModified: new Date().toISOString(),
        },
        `Reconstructed from uploaded plan ${targetAsset?.fileName ?? ''} (${targetAsset?.id ?? 'upload'})`,
      );

      if (latestAssetIdx >= 0) {
        updatedProject.uploadedPlans[latestAssetIdx] = {
          ...updatedProject.uploadedPlans[assetIdx],
          analyzedRevisionId: updatedProject.building.revisionId,
        };
      }

      latestProjects[latestIdx] = updatedProject;
      writeProjects(latestProjects);

      res.json({
        analysis: validated.data,
        project: updatedProject,
        uploadId: targetAsset?.id,
        revisionId: updatedProject.building.revisionId,
        validation: validationReport,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unexpected Gemini API error';
      if (targetAsset) {
        const refreshed = readProjects();
        const rIdx = refreshed.findIndex((p) => p.id === safeId(projectId));
        if (rIdx >= 0) {
          const pIdx = refreshed[rIdx].uploadedPlans.findIndex((p) => p.id === targetAsset.id);
          if (pIdx >= 0) {
            refreshed[rIdx].uploadedPlans[pIdx].processingStatus = 'failed';
            refreshed[rIdx].uploadedPlans[pIdx].processingError = msg;
            writeProjects(refreshed);
          }
        }
      }
      res.status(502).json({ error: msg, uploadId: targetAsset?.id });
    }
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
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ALTERIA 2.0 server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
