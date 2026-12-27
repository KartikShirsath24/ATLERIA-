import React, { useState } from 'react';
import { Box, Copy, Search, Trash2 } from 'lucide-react';
import { ProjectSummary, StudioRoute } from '../types/architecture';

interface ProjectsViewProps {
  projects: ProjectSummary[];
  onOpenProject: (id: string, route?: StudioRoute) => void;
  onDuplicateProject: (id: string) => Promise<void>;
  onDeleteProject: (id: string) => Promise<void>;
}

export const ProjectsView: React.FC<ProjectsViewProps> = ({
  projects,
  onOpenProject,
  onDuplicateProject,
  onDeleteProject,
}) => {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'calibrated' | 'uncalibrated'>('all');

  const filtered = projects.filter((p) => {
    const qMatch =
      p.name.toLowerCase().includes(query.toLowerCase()) ||
      p.buildingType.toLowerCase().includes(query.toLowerCase());
    if (!qMatch) return false;
    if (filter === 'calibrated') return p.isCalibrated;
    if (filter === 'uncalibrated') return !p.isCalibrated;
    return true;
  });

  return (
    <div className="mx-auto max-w-[1320px] px-6 py-8">
      <div className="flex flex-col gap-4 border-b border-[#252934] pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[24px] font-semibold tracking-tight text-[#eceae4]">My Projects</h1>
          <p className="mt-1 text-[13px] text-[#969ba6]">
            Persistent project archive stored on the server.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-[#747b8a]" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search projects..."
              aria-label="Search projects"
              className="w-56 rounded border border-[#2d323e] bg-[#111318] py-1.5 pl-9 pr-3 text-[13px]"
            />
          </div>
          <div className="flex items-center rounded border border-[#252934] bg-[#111318] p-0.5">
            {(['all', 'calibrated', 'uncalibrated'] as const).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => setFilter(f)}
                className={`rounded px-3 py-1 text-[12px] font-medium capitalize transition-colors whitespace-nowrap ${
                  filter === f ? 'bg-[#222631] text-[#eceae4]' : 'text-[#8c92a0] hover:text-[#eceae4]'
                }`}
              >
                {f}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="mt-6 overflow-x-auto rounded-md border border-[#252934] bg-[#12141a]">
        <table className="w-full min-w-[680px] text-left text-[13px]">
          <thead className="border-b border-[#252934] text-[11px] font-medium text-[#7e8594]">
            <tr>
              <th className="px-5 py-3">Project</th>
              <th className="px-4 py-3">Building Type</th>
              <th className="px-4 py-3">Floors</th>
              <th className="px-4 py-3">Area</th>
              <th className="px-4 py-3">Scale</th>
              <th className="px-4 py-3">Modified</th>
              <th className="px-5 py-3 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#1f232c]">
            {filtered.map((p) => (
              <tr key={p.id} className="hover:bg-[#171a22]">
                <td className="px-5 py-3.5 font-medium text-[#eceae4]">{p.name}</td>
                <td className="px-4 py-3.5 text-[#969ba6]">{p.buildingType}</td>
                <td className="px-4 py-3.5 font-mono text-[#eceae4] tabular-nums">{p.floorCount}</td>
                <td className="px-4 py-3.5 font-mono text-[#eceae4] tabular-nums">{p.totalAreaSqm.toFixed(1)} m²</td>
                <td className="px-4 py-3.5 text-[12px] text-[#c9a25e]">
                  {p.isCalibrated ? 'Calibrated' : 'Proportional'}
                </td>
                <td className="px-4 py-3.5 font-mono text-[12px] text-[#8c92a0] tabular-nums">
                  {new Date(p.lastModified).toLocaleDateString()}
                </td>
                <td className="px-5 py-3.5 text-right">
                  <div className="inline-flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => onOpenProject(p.id, 'studio_3d')}
                      className="inline-flex items-center gap-1 rounded bg-[#1d212b] px-2.5 py-1 text-[12px] text-[#eceae4] hover:bg-[#c9a25e] hover:text-[#0b0c0f]"
                    >
                      <Box className="h-3.5 w-3.5" aria-hidden="true" />
                      Open
                    </button>
                    <button
                      type="button"
                      onClick={() => onDuplicateProject(p.id)}
                      aria-label={`Duplicate ${p.name}`}
                      className="rounded p-1.5 text-[#8c92a0] hover:bg-[#1f2430] hover:text-[#eceae4]"
                    >
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onDeleteProject(p.id)}
                      disabled={projects.length <= 1}
                      aria-label={`Delete ${p.name}`}
                      className="rounded p-1.5 text-[#8c92a0] hover:bg-[#2a1d1d] hover:text-[#e38b8b] disabled:opacity-30"
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </td>
              </tr>
            ))}
            {filtered.length === 0 && (
              <tr>
                <td colSpan={7} className="px-5 py-12 text-center text-[13px] text-[#7e8594]">
                  No projects match your current search or filter.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
