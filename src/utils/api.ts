import {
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

export async function analyzeFloorPlanWithAI(payload: {
  projectId: string;
  uploadId?: string;
  imageBase64?: string;
  mimeType?: 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf';
  floorHint: 'full' | 'left_ground_right_first' | 'top_ground_bottom_first';
  userInstructions?: string;
  pdfPage?: number;
}): Promise<{
  project: Project;
  uploadId?: string;
  revisionId?: string;
  analysis?: unknown;
}> {
  return handleJson(
    await fetch('/api/ai/analyze-floorplan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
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
