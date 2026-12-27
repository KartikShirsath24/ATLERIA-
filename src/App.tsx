import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Menu } from 'lucide-react';
import { AIArchitectView } from './components/AIArchitectView';
import { AssetLibraryView } from './components/AssetLibraryView';
import { DashboardView } from './components/DashboardView';
import { ExportCenterView } from './components/ExportCenterView';
import { ExteriorStudioView } from './components/ExteriorStudioView';
import { InteriorStudioView } from './components/InteriorStudioView';
import { MaterialLibraryView } from './components/MaterialLibraryView';
import { ProjectsView } from './components/ProjectsView';
import { RenderStudioView } from './components/RenderStudioView';
import { SettingsView } from './components/SettingsView';
import { Sidebar } from './components/Sidebar';
import { Studio3DView } from './components/Studio3DView';
import { UploadView } from './components/UploadView';
import { Project, ProjectSummary, StudioRoute } from './types/architecture';
import {
  createProject,
  deleteProject,
  duplicateProject,
  fetchProject,
  fetchProjects,
  saveProject,
} from './utils/api';

const ROUTE_TITLES: Record<StudioRoute, string> = {
  dashboard: 'Dashboard',
  projects: 'My Projects',
  upload: 'Upload Floor Plan',
  ai_architect: 'AI Architect',
  studio_3d: '3D Studio',
  interior: 'Interior Studio',
  exterior: 'Exterior Studio',
  materials: 'Material Library',
  assets: 'Asset Library',
  render: 'Render Studio',
  export: 'Export Center',
  settings: 'Settings',
};

export default function App() {
  const [route, setRoute] = useState<StudioRoute>(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('autostart') === '1') return 'studio_3d';
    const view = params.get('view') as StudioRoute | null;
    if (view && view in ROUTE_TITLES) return view;
    return 'dashboard';
  });
  const [summaries, setSummaries] = useState<ProjectSummary[]>([]);
  const [activeProject, setActiveProject] = useState<Project | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saveNotice, setSaveNotice] = useState('');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const saveTimerRef = useRef<number | null>(null);

  const loadWorkspace = useCallback(async (preferredId?: string) => {
    setLoading(true);
    setError('');
    try {
      const list = await fetchProjects();
      setSummaries(list);
      const targetId = preferredId ?? list[0]?.id;
      if (targetId) {
        const proj = await fetchProject(targetId);
        setActiveProject(proj);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to connect to ALTERIA backend.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadWorkspace();
  }, [loadWorkspace]);

  const handleUpdateProject = useCallback((updated: Project, persist = true) => {
    setActiveProject(updated);
    if (!persist) return;
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(async () => {
      setSaveNotice('Saving...');
      try {
        const saved = await saveProject(updated);
        setSummaries((prev) =>
          prev.map((s) =>
            s.id === saved.id
              ? {
                  ...s,
                  name: saved.name,
                  status: saved.status,
                  floorCount: saved.building.floors.length,
                  isCalibrated: saved.building.calibration.isCalibrated,
                  lastModified: saved.lastModified,
                  thumbnailUrl: saved.renders[0]?.dataUrl ?? saved.thumbnailUrl,
                }
              : s,
          ),
        );
        setSaveNotice('Saved');
        window.setTimeout(() => setSaveNotice(''), 1800);
      } catch {
        setSaveNotice('Save failed');
      }
    }, 450);
  }, []);

  const handleProjectCreated = useCallback(async (newProj: Project, nextRoute?: StudioRoute) => {
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    setActiveProject(newProj);
    const list = await fetchProjects();
    setSummaries(list);
    if (nextRoute) setRoute(nextRoute);
  }, []);

  const handleOpenProject = async (id: string, nextRoute: StudioRoute = 'studio_3d') => {
    if (saveTimerRef.current) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    try {
      const proj = await fetchProject(id);
      setActiveProject(proj);
      setRoute(nextRoute);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load project.');
    }
  };

  const handleCreateProject = async (payload: {
    name: string;
    description: string;
    buildingType: string;
    floors: number;
  }) => {
    const created = await createProject(payload);
    await handleProjectCreated(created, 'upload');
  };

  const handleDuplicateProject = async (id: string) => {
    await duplicateProject(id);
    const list = await fetchProjects();
    setSummaries(list);
  };

  const handleDeleteProject = async (id: string) => {
    if (summaries.length <= 1) return;
    await deleteProject(id);
    const list = await fetchProjects();
    setSummaries(list);
    if (activeProject?.id === id && list[0]) {
      const next = await fetchProject(list[0].id);
      setActiveProject(next);
    }
  };

  const isViewportRoute =
    route === 'studio_3d' || route === 'interior' || route === 'exterior' || route === 'render';

  return (
    <div className="flex h-screen w-full overflow-hidden bg-[#0b0c0f] text-[#eceae4]">
      <Sidebar
        activeRoute={route}
        onNavigate={setRoute}
        activeProjectName={activeProject?.name}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
      />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {/* Clean Single-Row Studio Header */}
        <header className="flex h-14 shrink-0 items-center justify-between gap-4 border-b border-[#252934] bg-[#0e1015] px-4 lg:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              aria-label="Open navigation menu"
              className="rounded p-1.5 text-[#969ba6] hover:bg-[#1a1d26] hover:text-[#eceae4] lg:hidden"
            >
              <Menu className="h-5 w-5" aria-hidden="true" />
            </button>
            <span className="truncate text-[13px] font-medium text-[#eceae4] whitespace-nowrap">
              {ROUTE_TITLES[route]}
            </span>
            {activeProject && (
              <span className="hidden truncate text-[12px] text-[#7e8594] sm:inline">
                / {activeProject.name}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-4">
            {saveNotice && (
              <span className="font-mono text-[11px] text-[#969ba6]">{saveNotice}</span>
            )}
            {route !== 'studio_3d' && activeProject && (
              <button
                type="button"
                onClick={() => setRoute('studio_3d')}
                className="inline-flex items-center gap-1.5 rounded bg-[#c9a25e] px-3.5 py-1.5 text-[12px] font-semibold text-[#0b0c0f] transition-colors hover:bg-[#d8b577] whitespace-nowrap shrink-0"
              >
                <Box className="h-3.5 w-3.5" aria-hidden="true" />
                3D Studio
              </button>
            )}
          </div>
        </header>

        {/* Main Workspace */}
        <main className={`flex-1 ${isViewportRoute ? 'overflow-hidden' : 'overflow-y-auto'}`}>
          {loading ? (
            <div className="flex h-full items-center justify-center text-[13px] text-[#8c92a0]">
              Loading ALTERIA 2.0 studio workspace...
            </div>
          ) : error ? (
            <div className="mx-auto max-w-md px-6 py-16 text-center">
              <p className="text-[14px] font-medium text-[#e89898]">{error}</p>
              <button
                type="button"
                onClick={() => loadWorkspace()}
                className="mt-4 rounded bg-[#1d212b] px-4 py-2 text-[12px] text-[#eceae4] hover:bg-[#2a303e]"
              >
                Retry Connection
              </button>
            </div>
          ) : !activeProject ? (
            <div className="p-10 text-center text-[13px] text-[#969ba6]">No project loaded.</div>
          ) : (
            <>
              {route === 'dashboard' && (
                <DashboardView
                  projects={summaries}
                  activeProject={activeProject}
                  onOpenProject={handleOpenProject}
                  onCreateProject={handleCreateProject}
                  onDuplicateProject={handleDuplicateProject}
                  onDeleteProject={handleDeleteProject}
                  onNavigate={setRoute}
                />
              )}
              {route === 'projects' && (
                <ProjectsView
                  projects={summaries}
                  onOpenProject={handleOpenProject}
                  onDuplicateProject={handleDuplicateProject}
                  onDeleteProject={handleDeleteProject}
                />
              )}
              {route === 'upload' && (
                <UploadView
                  project={activeProject}
                  onUpdateProject={handleUpdateProject}
                  onProjectCreated={handleProjectCreated}
                  onNavigate={setRoute}
                />
              )}
              {route === 'ai_architect' && (
                <AIArchitectView
                  key={activeProject.id}
                  project={activeProject}
                  onUpdateProject={handleUpdateProject}
                  onNavigate={setRoute}
                />
              )}
              {route === 'studio_3d' && (
                <Studio3DView
                  key={activeProject.id}
                  project={activeProject}
                  onUpdateProject={handleUpdateProject}
                />
              )}
              {route === 'interior' && (
                <InteriorStudioView
                  key={activeProject.id}
                  project={activeProject}
                  onUpdateProject={handleUpdateProject}
                />
              )}
              {route === 'exterior' && (
                <ExteriorStudioView
                  key={activeProject.id}
                  project={activeProject}
                  onUpdateProject={handleUpdateProject}
                />
              )}
              {route === 'materials' && (
                <MaterialLibraryView
                  key={activeProject.id}
                  project={activeProject}
                  onUpdateProject={handleUpdateProject}
                />
              )}
              {route === 'assets' && (
                <AssetLibraryView
                  key={activeProject.id}
                  project={activeProject}
                  onUpdateProject={handleUpdateProject}
                />
              )}
              {route === 'render' && (
                <RenderStudioView
                  key={activeProject.id}
                  project={activeProject}
                  projects={summaries}
                  onSwitchProject={(id) => handleOpenProject(id, 'render')}
                  onUpdateProject={handleUpdateProject}
                />
              )}
              {route === 'export' && <ExportCenterView key={activeProject.id} project={activeProject} />}
              {route === 'settings' && (
                <SettingsView
                  key={activeProject.id}
                  project={activeProject}
                  onUpdateProject={handleUpdateProject}
                />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
