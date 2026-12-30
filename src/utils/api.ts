import {
  AnalysisMode,
  AnalysisProgressEvent,
  AnalysisTimings,
  CanonicalQualityTier,
  Project,
  ProjectSummary,
  RenderingEngineType,
  RenderJobRecord,
  RenderOutputPurpose,
} from '../types/architecture';

export interface IntegrationStatus {
  geminiConfigured: boolean;
  threeJs?: { enabled: boolean; status: string; presets: string[]; note: string };
  blenderWorker: {
    enabled: boolean;
    status: string;
    workerUrlConfigured?: boolean;
    blenderDetected?: boolean;
    endpointContract?: string;
    note: string;
  };
  higgsfield: {
    enabled: boolean;
    status: string;
    provider?: string;
    credentialSource?: string;
    endpointContract?: string;
    note: string;
  };
}

async function handleJson<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `Request failed (${res.status})`);
  }
  return data as T;
}

export async function fetchProjects(): Promise<ProjectSummary[]> {
  const data = await handleJson<{ projects: ProjectSummary[] }>(await fetch('/api/projects'));
  return data.projects;
}

export async function fetchProject(id: string): Promise<Project> {
  const data = await handleJson<{ project: Project }>(await fetch(`/api/projects/${encodeURIComponent(id)}`));
  return data.project;
}

export async function createProject(payload: {
  name: string;
  description?: string;
  buildingType?: string;
  floors?: number;
  emptyForUpload?: boolean;
}): Promise<Project> {
  const data = await handleJson<{ project: Project }>(
    await fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  );
  return data.project;
}

export async function saveProject(project: Project): Promise<Project> {
  const data = await handleJson<{ project: Project }>(
    await fetch(`/api/projects/${encodeURIComponent(project.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(project),
    }),
  );
  return data.project;
}

export async function duplicateProject(id: string): Promise<Project> {
  const data = await handleJson<{ project: Project }>(
    await fetch(`/api/projects/${encodeURIComponent(id)}/duplicate`, { method: 'POST' }),
  );
  return data.project;
}

export async function deleteProject(id: string): Promise<void> {
  await handleJson(await fetch(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }));
}

export async function uploadPlanFile(
  projectId: string,
  payload: {
    fileName: string;
    mimeType: string;
    dataBase64: string;
    widthPx: number;
    heightPx: number;
    assignedFloorIds: string[];
    floorRegionHint: 'full' | 'left_ground_right_first' | 'top_ground_bottom_first';
    pdfPage?: number;
  },
): Promise<{ asset: { id: string; fileName: string; dataUrl?: string; mimeType: string }; project: Project }> {
  return handleJson(
    await fetch(`/api/projects/${encodeURIComponent(projectId)}/upload-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  );
}

export interface AnalyzeFloorPlanPayload {
  projectId: string;
  uploadId?: string;
  imageBase64?: string;
  mimeType?: 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf';
  analysisBase64?: string;
  analysisMimeType?: 'image/png' | 'image/jpeg' | 'image/webp';
  imageTransformKey?: string;
  floorHint: 'full' | 'left_ground_right_first' | 'top_ground_bottom_first';
  userInstructions?: string;
  pdfPage?: number;
  analysisMode?: AnalysisMode;
  forceRefresh?: boolean;
  timeoutMs?: number;
}

export interface AnalyzeFloorPlanResult {
  project: Project;
  uploadId?: string;
  revisionId?: string;
  analysis?: unknown;
  timings?: AnalysisTimings;
  cacheHit?: boolean;
  fallbackUsed?: boolean;
}

export async function analyzeFloorPlanWithAI(
  payload: AnalyzeFloorPlanPayload,
): Promise<AnalyzeFloorPlanResult> {
  const { timeoutMs = 130_000, ...body } = payload;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await handleJson(
      await fetch('/api/ai/analyze-floorplan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      }),
    );
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error(`Floor plan analysis timed out after ${Math.round(timeoutMs / 1000)}s. Please retry or switch to Fast mode.`);
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function analyzeFloorPlanWithStream(
  payload: AnalyzeFloorPlanPayload,
  onEvent: (event: AnalysisProgressEvent) => void,
): Promise<AnalyzeFloorPlanResult> {
  const { timeoutMs = 130_000, ...body } = payload;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch('/api/ai/analyze-floorplan-stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok || !res.body) {
      const errData = await res.json().catch(() => ({}));
      throw new Error((errData as { error?: string }).error || `Analysis stream failed (${res.status})`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finalResult: AnalyzeFloorPlanResult | null = null;
    let streamError: string | null = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let sepIdx = buffer.indexOf('\n\n');
      while (sepIdx !== -1) {
        const rawBlock = buffer.slice(0, sepIdx).trim();
        buffer = buffer.slice(sepIdx + 2);
        sepIdx = buffer.indexOf('\n\n');

        if (!rawBlock.startsWith('data:')) continue;
        const jsonStr = rawBlock.slice(5).trim();
        if (!jsonStr) continue;

        let ev: AnalysisProgressEvent;
        try {
          ev = JSON.parse(jsonStr) as AnalysisProgressEvent;
        } catch {
          continue;
        }

        onEvent(ev);
        if (ev.type === 'complete' && ev.project) {
          finalResult = {
            project: ev.project,
            uploadId: ev.uploadId,
            revisionId: ev.revisionId,
            analysis: ev.analysis,
            timings: ev.timings,
            cacheHit: ev.cacheHit,
            fallbackUsed: ev.fallbackUsed ?? ev.timings?.fallbackUsed,
          };
        } else if (ev.type === 'error') {
          streamError = ev.error || ev.message || 'Floor plan analysis failed.';
        }
      }
    }

    if (streamError) throw new Error(streamError);
    if (!finalResult) {
      throw new Error('Analysis stream ended unexpectedly before completing. Please retry.');
    }
    return finalResult;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error(`Floor plan analysis timed out after ${Math.round(timeoutMs / 1000)}s. Please retry.`);
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function rebuildProjectGeometry(
  projectId: string,
  options?: { repairFurniture?: boolean },
): Promise<{
  project: Project;
  movedFurnitureCount: number;
  reattachedOpenings: number;
  unplacedOpenings: NonNullable<Project['building']['unplacedOpenings']>;
}> {
  return handleJson(
    await fetch(`/api/projects/${encodeURIComponent(projectId)}/rebuild-geometry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repairFurniture: options?.repairFurniture !== false }),
    }),
  );
}

export async function uploadCustomGlbAsset(
  projectId: string,
  payload: { fileName: string; dataBase64: string },
): Promise<{ url: string; fileName: string }> {
  return handleJson<{ url: string; fileName: string }>(
    await fetch(`/api/projects/${encodeURIComponent(projectId)}/upload-glb`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  );
}

export async function fetchIntegrationsStatus(): Promise<IntegrationStatus> {
  return handleJson<IntegrationStatus>(await fetch('/api/integrations/status'));
}

export async function fetchRenderJobs(projectId?: string): Promise<RenderJobRecord[]> {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
  const data = await handleJson<{ jobs: RenderJobRecord[] }>(await fetch(`/api/render/jobs${qs}`));
  return data.jobs;
}

export async function createRenderJob(payload: {
  projectId: string;
  label: string;
  engine: RenderingEngineType;
  purpose: RenderOutputPurpose;
  quality: CanonicalQualityTier;
  outputFormat: 'png' | 'jpeg';
  cameraId?: string;
  cameraName?: string;
  floorId?: string;
  roomId?: string;
  resolution?: string;
  outputUrl?: string;
}): Promise<{ job: RenderJobRecord }> {
  const res = await fetch('/api/render/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg = (data as { error?: string }).error || `Render job request failed (${res.status})`;
    const err = new Error(errMsg) as Error & { job?: RenderJobRecord };
    err.job = (data as { job?: RenderJobRecord }).job;
    throw err;
  }
  return data as { job: RenderJobRecord };
}

export async function deleteRenderJob(jobId: string): Promise<void> {
  await handleJson(await fetch(`/api/render/jobs/${encodeURIComponent(jobId)}`, { method: 'DELETE' }));
}

export async function fetchBlenderBundle(
  projectId: string,
  params: {
    quality: CanonicalQualityTier;
    purpose: RenderOutputPurpose;
    format: 'png' | 'jpeg';
    cameraId?: string;
  },
): Promise<{
  revisionId: string;
  revision: number;
  checksum: string;
  job: Record<string, unknown>;
  pythonScript: string;
  scene: Record<string, unknown>;
}> {
  const qs = new URLSearchParams({
    quality: params.quality,
    purpose: params.purpose,
    format: params.format,
    ...(params.cameraId ? { cameraId: params.cameraId } : {}),
  });
  return handleJson(await fetch(`/api/blender/bundle/${encodeURIComponent(projectId)}?${qs.toString()}`));
}

export function triggerDownload(content: Blob | string, filename: string, mimeType?: string): void {
  const blob =
    content instanceof Blob ? content : new Blob([content], { type: mimeType || 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}
