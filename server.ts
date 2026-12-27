import express, { Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { GoogleGenAI } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import { createSeedProject } from './src/data/seedProject.ts';
import { Project, ProjectSummary } from './src/types/architecture.ts';
import { computeTotalBuildingArea } from './src/utils/geometryMath.ts';
import {
  AiFloorAnalysisSchema,
  AnalyzePlanRequestSchema,
  CreateProjectBodySchema,
} from './src/utils/validation.ts';
import { convertAiAnalysisToBuilding } from './src/utils/aiToCanonical.ts';
import { DEFAULT_MATERIALS, EXTERIOR_STYLE_PRESETS } from './src/data/materials.ts';
import { generateBlenderPythonScript } from './src/utils/blenderExporter.ts';

dotenv.config();

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.cwd(), 'data');
const UPLOADS_DIR = path.resolve(DATA_DIR, 'uploads');
const PROJECTS_FILE = path.resolve(DATA_DIR, 'projects.json');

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

function toSummary(p: Project): ProjectSummary {
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    buildingType: p.building.buildingType,
    floorCount: p.building.floors.length,
    totalAreaSqm: computeTotalBuildingArea(p.building),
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
                    'other',
                  ],
                },
                x: { type: 'number' },
                z: { type: 'number' },
                width: { type: 'number' },
                depth: { type: 'number' },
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
    res.sendFile(resolved);
  });

  app.get('/api/integrations/status', (_req: Request, res: Response) => {
    res.json({
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0),
      blenderWorker: {
        enabled: Boolean(process.env.BLENDER_WORKER_URL),
        status: process.env.BLENDER_WORKER_URL ? 'connected' : 'offline_export_ready',
        note: 'Blender Python (.py) and GLB export work locally without requiring a Blender worker.',
      },
      higgsfield: {
        enabled: Boolean(process.env.HIGGSFIELD_API_KEY),
        status: process.env.HIGGSFIELD_API_KEY ? 'configured' : 'disabled',
        note: 'Optional video generation module — disabled until configured in server environment.',
      },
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
    res.json({ project });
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
        footprint: { width: 10, depth: 9 },
        plotDimensions: { width: 16.5, depth: 17.5 },
        floors: Array.from({ length: floorCount }).map((_, idx) => ({
          id: `floor-${idx}`,
          name: idx === 0 ? 'Ground Floor' : `Floor ${idx}`,
          level: idx,
          elevation: idx * 3.32,
          height: 3.1,
          slabThickness: 0.22,
          rooms: [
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
          walls: [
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
    const updated: Project = {
      ...projects[idx],
      ...incoming,
      id: projects[idx].id,
      createdAt: projects[idx].createdAt,
      lastModified: new Date().toISOString(),
    };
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
    if (buffer.length > 12 * 1024 * 1024) {
      res.status(413).json({ error: 'File exceeds 12 MB limit.' });
      return;
    }
    const ext = path.extname(String(fileName)).replace(/[^a-zA-Z0-9.]/g, '') || '.png';
    const storedName = `${id}-${crypto.randomUUID().slice(0, 8)}${ext}`;
    const targetPath = path.resolve(UPLOADS_DIR, storedName);
    if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
      res.status(400).json({ error: 'Invalid filename' });
      return;
    }
    fs.writeFileSync(targetPath, buffer);
    const asset = {
      id: `plan-${crypto.randomUUID().slice(0, 8)}`,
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
      uploadedAt: new Date().toISOString(),
    };
    projects[idx].uploadedPlans.push(asset);
    projects[idx].lastModified = new Date().toISOString();
    writeProjects(projects);
    res.status(201).json({ asset, project: projects[idx] });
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

    const { projectId, imageBase64, mimeType, floorHint, userInstructions } = parsed.data;
    const projects = readProjects();
    const idx = projects.findIndex((p) => p.id === safeId(projectId));
    if (idx === -1) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }

    const regionPrompt =
      floorHint === 'left_ground_right_first'
        ? 'IMPORTANT: This drawing contains TWO floor plans side by side. The LEFT drawing is GROUND FLOOR (level 0). The RIGHT drawing is FIRST FLOOR (level 1). Reconstruct BOTH floors cleanly and align the staircase x, z coordinates vertically across both floors.'
        : floorHint === 'top_ground_bottom_first'
          ? 'This drawing contains Ground Floor on top (level 0) and First Floor below (level 1). Reconstruct both with aligned staircases.'
          : 'Analyze the visible floor plan layout(s) and return every clearly readable floor.';

    try {
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        store: false,
        system_instruction: `You are ALTERIA 2.0's architectural floor-plan reconstruction engine. Interpret uploaded 2D architectural drawings into clean, non-overlapping rectangular room layouts in a unified metric-like proportional coordinate system (X right, Z south/down, starting near 0,0, typical residential building footprint around 9-13m wide by 9-14m deep).
Rules:
1. Never invent exact real-world dimensions when text is unreadable — preserve relative proportions honestly and explain this in scaleWarning.
2. Mark directly legible labels/rooms as "detected", inferred spaces/openings as "inferred", and ambiguous elements as "unknown".
3. Ensure rooms pack edge-to-edge along shared walls so wall reconstruction creates coherent connectivity.
4. Keep staircase x, z, width, length identical across floors when the same vertical core serves both levels.`,
        input: [
          {
            type: 'image',
            mime_type: mimeType,
            data: imageBase64,
          },
          {
            type: 'text',
            text: `${regionPrompt}\n${userInstructions ? `User guidance: ${userInstructions}` : ''}\nReturn structured JSON matching the schema.`,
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
        res.status(502).json({ error: 'Gemini returned an empty response for this floor plan.' });
        return;
      }

      const jsonObj = JSON.parse(rawText);
      const validated = AiFloorAnalysisSchema.safeParse(jsonObj);
      if (!validated.success) {
        res.status(502).json({
          error: 'AI response did not satisfy canonical architectural JSON schema.',
          details: validated.error.flatten(),
        });
        return;
      }

      const reconstructed = convertAiAnalysisToBuilding(validated.data, projects[idx].building.id);
      projects[idx].building = reconstructed;
      projects[idx].status = 'needs_calibration';
      projects[idx].aiNotes = validated.data.notes;
      projects[idx].lastAiAnalyzedAt = new Date().toISOString();
      projects[idx].lastModified = new Date().toISOString();
      writeProjects(projects);

      res.json({
        analysis: validated.data,
        project: projects[idx],
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unexpected Gemini API error';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/blender/script/:id', (req: Request, res: Response) => {
    const id = safeId(String(req.params.id));
    const project = readProjects().find((p) => p.id === id);
    if (!project) {
      res.status(404).json({ error: 'Project not found' });
      return;
    }
    const script = generateBlenderPythonScript(project.building, project.name, project.customMaterials);
    res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${project.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_blender.py"`,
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
