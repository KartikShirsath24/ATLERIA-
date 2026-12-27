import { Project, ProjectSummary } from '../types/architecture';

export interface IntegrationStatus {
  geminiConfigured: boolean;
  blenderWorker: { enabled: boolean; status: string; note: string };
  higgsfield: { enabled: boolean; status: string; note: string };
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
  },
): Promise<{ project: Project }> {
  return handleJson<{ project: Project }>(
    await fetch(`/api/projects/${encodeURIComponent(projectId)}/upload-plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  );
}

export async function analyzeFloorPlanWithAI(payload: {
  projectId: string;
  imageBase64: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  floorHint: 'full' | 'left_ground_right_first' | 'top_ground_bottom_first';
  userInstructions?: string;
}): Promise<{ project: Project }> {
  return handleJson<{ project: Project }>(
    await fetch('/api/ai/analyze-floorplan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  );
}

export async function fetchIntegrationsStatus(): Promise<IntegrationStatus> {
  return handleJson<IntegrationStatus>(await fetch('/api/integrations/status'));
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
