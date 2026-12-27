import React, { useRef, useState } from 'react';
import {
  ArrowRight,
  Contrast,
  FileImage,
  RotateCw,
  Sun,
  Upload,
} from 'lucide-react';
import { Project, StudioRoute, UploadedPlanAsset } from '../types/architecture';
import { uploadPlanFile } from '../utils/api';

interface UploadViewProps {
  project: Project;
  onUpdateProject: (p: Project) => void;
  onNavigate: (route: StudioRoute) => void;
}

export const UploadView: React.FC<UploadViewProps> = ({
  project,
  onUpdateProject,
  onNavigate,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [selectedPlanId, setSelectedPlanId] = useState<string>(project.uploadedPlans[0]?.id ?? '');
  const [regionHint, setRegionHint] = useState<'full' | 'left_ground_right_first' | 'top_ground_bottom_first'>(
    project.uploadedPlans[0]?.floorRegionHint ?? 'left_ground_right_first',
  );

  const activePlan: UploadedPlanAsset | undefined =
    project.uploadedPlans.find((p) => p.id === selectedPlanId) ?? project.uploadedPlans[0];

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setError('');
    setUploading(true);
    try {
      for (const file of Array.from(fileList)) {
        if (file.size > 12 * 1024 * 1024) {
          throw new Error(`"${file.name}" exceeds the 12 MB upload limit.`);
        }
        const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
        if (ext === 'dwg') {
          throw new Error('DWG files require conversion to DXF, PDF, or PNG in a future worker stage. Export as PNG/PDF to upload now.');
        }

        const reader = new FileReader();
        const dataUrl: string = await new Promise((resolve, reject) => {
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error('Failed to read selected file.'));
          reader.readAsDataURL(file);
        });
        const base64 = dataUrl.split(',')[1] || '';

        let widthPx = 0;
        let heightPx = 0;
        if (file.type.startsWith('image/')) {
          const dims = await new Promise<{ w: number; h: number }>((resolve) => {
            const img = new Image();
            img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
            img.onerror = () => resolve({ w: 0, h: 0 });
            img.src = dataUrl;
          });
          widthPx = dims.w;
          heightPx = dims.h;
        }

        const res = await uploadPlanFile(project.id, {
          fileName: file.name,
          mimeType: file.type || (ext === 'dxf' ? 'application/dxf' : 'image/png'),
          dataBase64: base64,
          widthPx,
          heightPx,
          assignedFloorIds: project.building.floors.map((f) => f.id),
          floorRegionHint: regionHint,
        });
        onUpdateProject(res.project);
        const latest = res.project.uploadedPlans[res.project.uploadedPlans.length - 1];
        if (latest) setSelectedPlanId(latest.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setUploading(false);
    }
  };

  const patchActivePlan = (patch: Partial<UploadedPlanAsset>) => {
    if (!activePlan) return;
    const updatedPlans = project.uploadedPlans.map((p) => (p.id === activePlan.id ? { ...p, ...patch } : p));
    onUpdateProject({ ...project, uploadedPlans: updatedPlans });
  };

  const resolutionLabel = (plan: UploadedPlanAsset) => {
    if (!plan.widthPx || !plan.heightPx) return 'Resolution not detected';
    const mp = (plan.widthPx * plan.heightPx) / 1_000_000;
    const note = plan.widthPx < 900 ? 'Low resolution — calibrate scale' : 'Good clarity';
    return `${plan.widthPx} × ${plan.heightPx} px (${mp.toFixed(1)} MP) · ${note}`;
  };

  return (
    <div className="mx-auto max-w-[1320px] px-6 py-8">
      <div className="flex flex-col gap-4 border-b border-[#252934] pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[24px] font-semibold tracking-tight text-[#eceae4]">Upload Floor Plan</h1>
          <p className="mt-1 text-[13px] text-[#969ba6]">
            Import PNG, JPG, WebP, PDF, or DXF architectural sheets. Multiple floor sheets can be assigned to individual building levels.
          </p>
        </div>
        <button
          type="button"
          onClick={() => onNavigate('ai_architect')}
          className="inline-flex items-center gap-2 rounded bg-[#c9a25e] px-4 py-2 text-[13px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577] whitespace-nowrap shrink-0"
        >
          Proceed to AI Architect
          <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-12">
        {/* Dropzone & Queue */}
        <div className="space-y-5 lg:col-span-4">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              handleFiles(e.dataTransfer.files);
            }}
            className={`rounded-md border border-dashed p-6 text-center transition-colors ${
              dragOver ? 'border-[#c9a25e] bg-[#1a1812]' : 'border-[#333949] bg-[#12141a]'
            }`}
          >
            <Upload className="mx-auto h-7 w-7 text-[#c9a25e]" aria-hidden="true" />
            <p className="mt-3 text-[13px] font-medium text-[#eceae4]">
              Drag and drop floor plan sheets here
            </p>
            <p className="mt-1 text-[12px] text-[#8c92a0]">
              PNG, JPG, WebP, PDF, or DXF up to 12 MB
            </p>
            <input
              ref={inputRef}
              type="file"
              accept=".png,.jpg,.jpeg,.webp,.pdf,.dxf,.dwg"
              multiple
              onChange={(e) => handleFiles(e.target.files)}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={uploading}
              className="mt-4 rounded border border-[#3a4152] bg-[#191d26] px-4 py-2 text-[12px] font-medium text-[#eceae4] hover:border-[#c9a25e]"
            >
              {uploading ? 'Uploading...' : 'Browse Files'}
            </button>
            {error && <p className="mt-3 text-[12px] text-[#e38b8b]">{error}</p>}
          </div>

          <div className="rounded-md border border-[#252934] bg-[#12141a] p-4">
            <label htmlFor="sheet-layout" className="block text-[12px] font-medium text-[#c5cad3]">
              Multi-floor drawing layout
            </label>
            <select
              id="sheet-layout"
              value={regionHint}
              onChange={(e) => {
                const v = e.target.value as typeof regionHint;
                setRegionHint(v);
                patchActivePlan({ floorRegionHint: v });
              }}
              className="mt-1.5 w-full rounded border border-[#2d323e] bg-[#0e1015] px-3 py-2 text-[12px]"
            >
              <option value="left_ground_right_first">Left = Ground Floor, Right = First Floor</option>
              <option value="top_ground_bottom_first">Top = Ground Floor, Bottom = First Floor</option>
              <option value="full">Single Floor Plan Sheet</option>
            </select>
          </div>

          <div className="rounded-md border border-[#252934] bg-[#12141a]">
            <div className="border-b border-[#252934] px-4 py-3 text-[12px] font-medium text-[#c5cad3]">
              Uploaded Drawings ({project.uploadedPlans.length})
            </div>
            <ul className="divide-y divide-[#1e222b]">
              {project.uploadedPlans.map((plan) => (
                <li key={plan.id}>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedPlanId(plan.id);
                      setRegionHint(plan.floorRegionHint ?? 'full');
                    }}
                    className={`flex w-full items-center gap-3 px-4 py-3 text-left transition-colors ${
                      activePlan?.id === plan.id ? 'bg-[#1a1e28]' : 'hover:bg-[#161922]'
                    }`}
                  >
                    <FileImage className="h-4 w-4 shrink-0 text-[#c9a25e]" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[12px] font-medium text-[#eceae4]">{plan.fileName}</p>
                      <p className="truncate font-mono text-[11px] text-[#8c92a0] tabular-nums">
                        {(plan.fileSizeBytes / 1024).toFixed(0)} KB · {plan.widthPx}×{plan.heightPx}
                      </p>
                    </div>
                  </button>
                </li>
              ))}
              {project.uploadedPlans.length === 0 && (
                <li className="px-4 py-6 text-center text-[12px] text-[#7e8594]">
                  No floor plan uploaded yet.
                </li>
              )}
            </ul>
          </div>
        </div>

        {/* Drawing Preview & Image Enhancement */}
        <div className="flex flex-col rounded-md border border-[#252934] bg-[#12141a] lg:col-span-8">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#252934] px-5 py-3.5">
            <div className="min-w-0">
              <h2 className="truncate text-[14px] font-medium text-[#eceae4]">
                {activePlan ? activePlan.fileName : 'Drawing Preview'}
              </h2>
              {activePlan && (
                <p className="font-mono text-[11px] text-[#8c92a0] tabular-nums">
                  {resolutionLabel(activePlan)}
                </p>
              )}
            </div>
            {activePlan && (
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => patchActivePlan({ rotationDeg: (activePlan.rotationDeg + 90) % 360 })}
                  className="inline-flex items-center gap-1.5 rounded border border-[#2e3442] px-2.5 py-1.5 text-[11px] text-[#eceae4] hover:border-[#c9a25e]"
                >
                  <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                  Rotate 90°
                </button>
                <label className="inline-flex items-center gap-1.5 text-[11px] text-[#969ba6]">
                  <Sun className="h-3.5 w-3.5" aria-hidden="true" />
                  <input
                    type="range"
                    min={60}
                    max={150}
                    value={activePlan.brightness}
                    onChange={(e) => patchActivePlan({ brightness: Number(e.target.value) })}
                    aria-label="Drawing brightness"
                    className="w-20 accent-[#c9a25e]"
                  />
                </label>
                <label className="inline-flex items-center gap-1.5 text-[11px] text-[#969ba6]">
                  <Contrast className="h-3.5 w-3.5" aria-hidden="true" />
                  <input
                    type="range"
                    min={70}
                    max={180}
                    value={activePlan.contrast}
                    onChange={(e) => patchActivePlan({ contrast: Number(e.target.value) })}
                    aria-label="Drawing contrast"
                    className="w-20 accent-[#c9a25e]"
                  />
                </label>
              </div>
            )}
          </div>

          <div className="flex min-h-[420px] flex-1 items-center justify-center overflow-hidden bg-[#0c0e13] p-6">
            {activePlan?.dataUrl && activePlan.mimeType.startsWith('image/') ? (
              <img
                src={activePlan.dataUrl}
                alt={activePlan.fileName}
                referrerPolicy="no-referrer"
                className="max-h-[540px] w-auto max-w-full rounded border border-[#252934] object-contain transition-transform duration-200"
                style={{
                  transform: `rotate(${activePlan.rotationDeg}deg)`,
                  filter: `brightness(${activePlan.brightness}%) contrast(${activePlan.contrast}%)`,
                }}
              />
            ) : (
              <div className="text-center text-[13px] text-[#7e8594]">
                Select or upload a floor plan image to inspect clarity, orientation, and floor regions.
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
