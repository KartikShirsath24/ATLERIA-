import React from 'react';
import {
  Box,
  Building2,
  Camera,
  Download,
  FolderKanban,
  Home,
  LampFloor,
  Layers,
  LayoutDashboard,
  Palette,
  ScanSearch,
  Settings,
  Sofa,
  Upload,
} from 'lucide-react';
import { StudioRoute } from '../types/architecture';

interface SidebarProps {
  activeRoute: StudioRoute;
  onNavigate: (route: StudioRoute) => void;
  activeProjectName?: string;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
}

const NAV_ITEMS: Array<{ id: StudioRoute; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'projects', label: 'My Projects', icon: FolderKanban },
  { id: 'upload', label: 'Upload Floor Plan', icon: Upload },
  { id: 'ai_architect', label: 'AI Architect', icon: ScanSearch },
  { id: 'studio_3d', label: '3D Studio', icon: Box },
  { id: 'interior', label: 'Interior Studio', icon: LampFloor },
  { id: 'exterior', label: 'Exterior Studio', icon: Home },
  { id: 'materials', label: 'Material Library', icon: Palette },
  { id: 'assets', label: 'Asset Library', icon: Sofa },
  { id: 'render', label: 'Render Studio', icon: Camera },
  { id: 'export', label: 'Export Center', icon: Download },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export const Sidebar: React.FC<SidebarProps> = ({
  activeRoute,
  onNavigate,
  activeProjectName,
  mobileOpen = false,
  onCloseMobile,
}) => {
  return (
    <>
      {mobileOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/70 lg:hidden"
          onClick={onCloseMobile}
          aria-hidden="true"
        />
      )}
      <aside
        aria-label="Primary studio navigation"
        className={`fixed inset-y-0 left-0 z-50 flex w-60 shrink-0 flex-col border-r border-[#252934] bg-[#0e1015] transition-transform duration-200 lg:static lg:translate-x-0 ${
          mobileOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="flex h-14 items-center gap-2.5 border-b border-[#252934] px-5">
          <Building2 className="h-5 w-5 text-[#c9a25e]" aria-hidden="true" />
          <span className="text-[15px] font-semibold tracking-[0.14em] text-[#eceae4] whitespace-nowrap shrink-0">
            ALTERIA
          </span>
          <span className="font-mono text-[11px] text-[#969ba6] tabular-nums">2.0</span>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4">
          <ul className="space-y-0.5">
            {NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = activeRoute === item.id;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => {
                      onNavigate(item.id);
                      onCloseMobile?.();
                    }}
                    aria-current={isActive ? 'page' : undefined}
                    className={`flex w-full items-center gap-3 rounded-md px-3 py-2 text-left text-[13px] font-medium transition-colors whitespace-nowrap ${
                      isActive
                        ? 'bg-[#1c2029] text-[#eceae4]'
                        : 'text-[#969ba6] hover:bg-[#151820] hover:text-[#eceae4]'
                    }`}
                  >
                    <Icon
                      className={`h-4 w-4 shrink-0 ${isActive ? 'text-[#c9a25e]' : 'text-[#6c7280]'}`}
                      aria-hidden="true"
                    />
                    <span className="truncate">{item.label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="border-t border-[#252934] px-5 py-3.5">
          <div className="flex items-center gap-2 text-[11px] text-[#7c8290]">
            <Layers className="h-3.5 w-3.5 shrink-0 text-[#c9a25e]" aria-hidden="true" />
            <span className="truncate">{activeProjectName || 'No active project'}</span>
          </div>
        </div>
      </aside>
    </>
  );
};
