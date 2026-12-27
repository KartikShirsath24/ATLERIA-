import React, { useState } from 'react';
import {
  ArrowRight,
  Box,
  Copy,
  Layers,
  Plus,
  Ruler,
  Trash2,
  Upload,
} from 'lucide-react';
import { Project, ProjectSummary, StudioRoute } from '../types/architecture';
import { formatArea } from '../utils/geometryMath';

interface DashboardViewProps {
  projects: ProjectSummary[];
  activeProject: Project | null;
  onOpenProject: (id: string, route?: StudioRoute) => void;
  onCreateProject: (data: { name: string; description: string; buildingType: string; floors: number }) => Promise<void>;
  onDuplicateProject: (id: string) => Promise<void>;
  onDeleteProject: (id: string) => Promise<void>;
  onNavigate: (route: StudioRoute) => void;
}

const STATUS_LABEL: Record<ProjectSummary['status'], string> = {
  draft: 'Draft',
  analyzed: 'Analyzed',
  needs_calibration: 'Needs scale calibration',
  reconstructed: '3D reconstructed',
  ready: 'Ready',
};

export const DashboardView: React.FC<DashboardViewProps> = ({
  projects,
  activeProject,
  onOpenProject,
  onCreateProject,
  onDuplicateProject,
  onDeleteProject,
  onNavigate,
}) => {
  const [showModal, setShowModal] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [buildingType, setBuildingType] = useState('Two-Floor Residential House');
  const [floors, setFloors] = useState(2);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setFormError('Enter a project name.');
      return;
    }
    setSubmitting(true);
    setFormError('');
    try {
      await onCreateProject({ name: name.trim(), description: description.trim(), buildingType, floors });
      setName('');
      setDescription('');
      setShowModal(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Unable to create project.');
    } finally {
      setSubmitting(false);
    }
  };

  const totalArea = projects.reduce((sum, p) => sum + p.totalAreaSqm, 0);
  const totalFloors = projects.reduce((sum, p) => sum + p.floorCount, 0);
  const calibratedCount = projects.filter((p) => p.isCalibrated).length;

  return (
    <div className="mx-auto max-w-[1320px] px-6 py-8">
      {/* Studio Heading */}
      <div className="flex flex-col gap-5 border-b border-[#252934] pb-7 sm:flex-row sm:items-end sm:justify-between">
        <div className="max-w-2xl">
          <h1 className="text-[28px] font-semibold tracking-tight text-[#eceae4] [text-wrap:balance]">
            Architectural Reconstruction Studio
          </h1>
          <p className="mt-2 text-[14px] leading-relaxed text-[#969ba6]">
            Upload 2D architectural drawings, inspect AI-detected rooms and openings, calibrate real-world scale, and explore furnished multi-floor buildings in real-time 3D.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <button
            type="button"
            onClick={() => onNavigate('upload')}
            className="inline-flex items-center gap-2 rounded-md border border-[#303542] bg-[#151820] px-4 py-2.5 text-[13px] font-medium text-[#eceae4] transition-colors hover:border-[#434a5c] whitespace-nowrap shrink-0"
          >
            <Upload className="h-4 w-4 text-[#c9a25e]" aria-hidden="true" />
            Upload Floor Plan
          </button>
          <button
            type="button"
            onClick={() => setShowModal(true)}
            className="inline-flex items-center gap-2 rounded-md bg-[#c9a25e] px-4 py-2.5 text-[13px] font-semibold text-[#0b0c0f] transition-colors hover:bg-[#d8b577] whitespace-nowrap shrink-0"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            New Project
          </button>
        </div>
      </div>

      {/* Quiet studio summary row */}
      <div className="grid grid-cols-2 gap-6 border-b border-[#252934] py-6 sm:grid-cols-4">
        <div>
          <p className="text-[12px] text-[#7e8594]">Active projects</p>
          <p className="mt-1 font-mono text-[22px] font-medium text-[#eceae4] tabular-nums">{projects.length}</p>
        </div>
        <div>
          <p className="text-[12px] text-[#7e8594]">Reconstructed floors</p>
          <p className="mt-1 font-mono text-[22px] font-medium text-[#eceae4] tabular-nums">{totalFloors}</p>
        </div>
        <div>
          <p className="text-[12px] text-[#7e8594]">Total floor area</p>
          <p className="mt-1 font-mono text-[22px] font-medium text-[#eceae4] tabular-nums">
            {formatArea(totalArea, activeProject?.building.units ?? 'metric')}
          </p>
        </div>
        <div>
          <p className="text-[12px] text-[#7e8594]">Scale calibrated</p>
          <p className="mt-1 font-mono text-[22px] font-medium text-[#eceae4] tabular-nums">
            {calibratedCount} / {projects.length}
          </p>
        </div>
      </div>

      {/* Calibration notice if active project is uncalibrated */}
      {activeProject && !activeProject.building.calibration.isCalibrated && (
        <div className="mt-6 flex flex-col gap-3 rounded-md border border-[#3a3324] bg-[#171510] px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-3">
            <Ruler className="mt-0.5 h-4 w-4 shrink-0 text-[#c9a25e]" aria-hidden="true" />
            <div>
              <p className="text-[13px] font-medium text-[#eceae4]">
                {activeProject.name} is currently reconstructed proportionally
              </p>
              <p className="mt-0.5 text-[12px] text-[#a79f8e]">
                Confirm one known real-world measurement in AI Architect to lock exact dimensions and area schedules.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('ai_architect')}
            className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[#c9a25e] hover:text-[#e0be7e] whitespace-nowrap shrink-0"
          >
            Calibrate Scale
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Recent Projects Grid */}
      <section className="mt-8">
        <div className="mb-5 flex items-center justify-between">
          <h2 className="text-[16px] font-semibold text-[#eceae4]">Recent Projects</h2>
          <button
            type="button"
            onClick={() => onNavigate('projects')}
            className="text-[12px] font-medium text-[#969ba6] hover:text-[#eceae4]"
          >
            View all
          </button>
        </div>

        <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
          {projects.map((p) => (
            <article
              key={p.id}
              className="group flex flex-col overflow-hidden rounded-md border border-[#252934] bg-[#12141a] transition-colors hover:border-[#394050]"
            >
              <div className="relative aspect-[16/10] w-full overflow-hidden bg-[#171a22]">
                {p.thumbnailUrl ? (
                  <img
                    src={p.thumbnailUrl}
                    alt={`${p.name} visualization preview`}
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
                  />
                ) : (
                  <div className="flex h-full w-full flex-col items-center justify-center gap-2 text-[#5f6675]">
                    <Layers className="h-8 w-8" aria-hidden="true" />
                    <span className="text-[12px]">Awaiting floor plan upload</span>
                  </div>
                )}
                <div className="absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t from-black/75 to-transparent" />
                <span className="absolute bottom-2.5 left-3 font-mono text-[11px] text-[#e5e2db] tabular-nums">
                  {p.floorCount} {p.floorCount === 1 ? 'floor' : 'floors'} · {p.totalAreaSqm.toFixed(1)} m²
                </span>
              </div>

              <div className="flex flex-1 flex-col p-5">
                <p className="text-[11px] text-[#c9a25e]">{STATUS_LABEL[p.status]}</p>
                <h3 className="mt-1 truncate text-[15px] font-semibold text-[#eceae4]">{p.name}</h3>
                <p className="mt-1.5 line-clamp-2 text-[12px] leading-relaxed text-[#969ba6]">
                  {p.buildingType} · Modified {new Date(p.lastModified).toLocaleDateString()}
                </p>

                <div className="mt-5 flex items-center justify-between gap-2 border-t border-[#20242e] pt-4">
                  <button
                    type="button"
                    onClick={() => onOpenProject(p.id, 'studio_3d')}
                    className="inline-flex items-center gap-1.5 rounded bg-[#1d212b] px-3 py-1.5 text-[12px] font-medium text-[#eceae4] transition-colors hover:bg-[#c9a25e] hover:text-[#0b0c0f] whitespace-nowrap"
                  >
                    <Box className="h-3.5 w-3.5" aria-hidden="true" />
                    Continue Editing
                  </button>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => onDuplicateProject(p.id)}
                      aria-label={`Duplicate ${p.name}`}
                      className="rounded p-2 text-[#8c92a0] transition-colors hover:bg-[#1c2029] hover:text-[#eceae4]"
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onDeleteProject(p.id)}
                      aria-label={`Delete ${p.name}`}
                      disabled={projects.length <= 1}
                      className="rounded p-2 text-[#8c92a0] transition-colors hover:bg-[#2a1d1d] hover:text-[#e38b8b] disabled:opacity-35"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            </article>
          ))}
        </div>
      </section>

      {/* New Project Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4" role="dialog" aria-modal="true" aria-labelledby="new-project-title">
          <div className="w-full max-w-md rounded-md border border-[#2d323e] bg-[#12141a] p-6">
            <h2 id="new-project-title" className="text-[18px] font-semibold text-[#eceae4]">
              Create New Project
            </h2>
            <p className="mt-1 text-[12px] text-[#969ba6]">
              Initialize a canonical building container before uploading architectural drawings.
            </p>
            <form onSubmit={handleSubmit} className="mt-5 space-y-4">
              <div>
                <label htmlFor="proj-name" className="block text-[12px] font-medium text-[#c5cad3]">
                  Project name
                </label>
                <input
                  id="proj-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g., Courtyard Villa Residence"
                  className="mt-1.5 w-full rounded border border-[#2d323e] bg-[#0e1015] px-3 py-2 text-[13px]"
                />
              </div>
              <div>
                <label htmlFor="proj-type" className="block text-[12px] font-medium text-[#c5cad3]">
                  Building type
                </label>
                <select
                  id="proj-type"
                  value={buildingType}
                  onChange={(e) => setBuildingType(e.target.value)}
                  className="mt-1.5 w-full rounded border border-[#2d323e] bg-[#0e1015] px-3 py-2 text-[13px]"
                >
                  <option>Two-Floor Residential House</option>
                  <option>Single-Floor Residence</option>
                  <option>Contemporary Villa</option>
                  <option>Multi-Unit Apartment Floor</option>
                  <option>Commercial Studio</option>
                </select>
              </div>
              <div>
                <label htmlFor="proj-floors" className="block text-[12px] font-medium text-[#c5cad3]">
                  Initial floor count
                </label>
                <select
                  id="proj-floors"
                  value={floors}
                  onChange={(e) => setFloors(Number(e.target.value))}
                  className="mt-1.5 w-full rounded border border-[#2d323e] bg-[#0e1015] px-3 py-2 text-[13px]"
                >
                  <option value={1}>1 Floor</option>
                  <option value={2}>2 Floors (Ground + First)</option>
                  <option value={3}>3 Floors</option>
                  <option value={4}>4 Floors</option>
                </select>
              </div>
              <div>
                <label htmlFor="proj-desc" className="block text-[12px] font-medium text-[#c5cad3]">
                  Notes (optional)
                </label>
                <textarea
                  id="proj-desc"
                  rows={2}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Site notes, plot orientation, or floor sheet details"
                  className="mt-1.5 w-full rounded border border-[#2d323e] bg-[#0e1015] px-3 py-2 text-[13px]"
                />
              </div>
              {formError && <p className="text-[12px] text-[#e08d8d]">{formError}</p>}
              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setShowModal(false)}
                  className="rounded border border-[#2d323e] px-4 py-2 text-[12px] font-medium text-[#969ba6] hover:text-[#eceae4]"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="rounded bg-[#c9a25e] px-4 py-2 text-[12px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577] disabled:opacity-60"
                >
                  {submitting ? 'Creating...' : 'Create Project'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
