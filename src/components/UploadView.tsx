import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Contrast,
  FileImage,
  FileText,
  Loader2,
  RefreshCw,
  RotateCw,
  Sparkles,
  Sun,
  Upload,
} from 'lucide-react';
import {
  AnalysisMode,
  AnalysisProgressEvent,
  AnalysisTimings,
  Project,
  StudioRoute,
  UploadedPlanAsset,
} from '../types/architecture';
import { analyzeFloorPlanWithStream, createProject, uploadPlanFile } from '../utils/api';
import { preprocessImageForAnalysis } from '../utils/imagePreprocess';
import { PROMPT_VERSION } from '../utils/validation';

interface UploadViewProps {
  project: Project;
  onUpdateProject: (p: Project, persist?: boolean) => void;
  onProjectCreated: (p: Project, nextRoute?: StudioRoute) => Promise<void> | void;
  onNavigate: (route: StudioRoute) => void;
}

type UiPipelineStage =
  | 'validating'
  | 'uploading'
  | 'preprocessing'
  | 'checking_cache'
  | 'calling_gemini'
  | 'fallback_gemini'
  | 'parsing_response'
  | 'converting_canonical'
  | 'validating_geometry'
  | 'saving_model'
  | 'completed'
  | 'failed';

const PIPELINE_STEPS: Array<{ key: UiPipelineStage; label: string }> = [
  { key: 'validating', label: 'Validating file' },
  { key: 'uploading', label: 'Uploading original sheet' },
  { key: 'preprocessing', label: 'Preprocessing & hashing' },
  { key: 'checking_cache', label: 'Checking exact-match cache' },
  { key: 'calling_gemini', label: 'Analyzing with Gemini Vision' },
  { key: 'parsing_response', label: 'Parsing architectural JSON' },
  { key: 'converting_canonical', label: 'Reconstructing 3D geometry' },
  { key: 'validating_geometry', label: 'Validating geometry' },
  { key: 'saving_model', label: 'Saving building revision' },
  { key: 'completed', label: 'Completed' },
];

const SUPPORTED_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'pdf', 'dxf']);

function inferMimeType(file: File, ext: string): string {
  if (
    file.type &&
    ['image/png', 'image/jpeg', 'image/webp', 'application/pdf', 'application/dxf'].includes(file.type)
  ) {
    return file.type;
  }
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'pdf') return 'application/pdf';
  if (ext === 'dxf') return 'application/dxf';
  return file.type || '';
}

function getPreviewUrl(plan: UploadedPlanAsset): string {
  if (!plan.dataUrl) return '';
  if (plan.dataUrl.startsWith('/api/uploads/')) {
    const stamp = encodeURIComponent(plan.uploadedAt || plan.id);
    return `${plan.dataUrl}${plan.dataUrl.includes('?') ? '&' : '?'}v=${stamp}`;
  }
  return plan.dataUrl;
}

interface RetryJobPayload {
  projectId: string;
  uploadId: string;
  fileName: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf';
  analysisBase64?: string;
  analysisMimeType?: 'image/png' | 'image/jpeg' | 'image/webp';
  imageTransformKey?: string;
  floorHint: 'full' | 'left_ground_right_first' | 'top_ground_bottom_first';
  pdfPage?: number;
  analysisMode: AnalysisMode;
}

function timeoutForMode(mode: AnalysisMode): number {
  if (mode === 'fast') return 105_000;
  if (mode === 'detailed') return 140_000;
  return 120_000;
}

export const UploadView: React.FC<UploadViewProps> = ({
  project,
  onUpdateProject,
  onProjectCreated,
  onNavigate,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const inFlightKeyRef = useRef<string | null>(null);

  const [dragOver, setDragOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [createNewProject, setCreateNewProject] = useState(true);
  const [autoAnalyze, setAutoAnalyze] = useState(true);
  const [analysisMode, setAnalysisMode] = useState<AnalysisMode>('balanced');
  const [pdfPage, setPdfPage] = useState(1);

  const [pipelineStage, setPipelineStage] = useState<UiPipelineStage | null>(null);
  const [failedStage, setFailedStage] = useState<UiPipelineStage | null>(null);
  const [liveMessage, setLiveMessage] = useState('');
  const [lastTimings, setLastTimings] = useState<AnalysisTimings | null>(null);
  const [preprocessNote, setPreprocessNote] = useState('');
  const [lastSummary, setLastSummary] = useState('');
  const [fallbackWarning, setFallbackWarning] = useState('');
  const [pendingRetry, setPendingRetry] = useState<RetryJobPayload | null>(null);

  const latestPlanId = project.uploadedPlans[project.uploadedPlans.length - 1]?.id ?? '';
  const [selectedPlanId, setSelectedPlanId] = useState<string>(latestPlanId);
  const [regionHint, setRegionHint] = useState<'full' | 'left_ground_right_first' | 'top_ground_bottom_first'>(
    project.uploadedPlans[project.uploadedPlans.length - 1]?.floorRegionHint ?? 'full',
  );

  useEffect(() => {
    const latest = project.uploadedPlans[project.uploadedPlans.length - 1];
    if (latest) {
      setSelectedPlanId(latest.id);
      setRegionHint(latest.floorRegionHint ?? 'full');
    } else {
      setSelectedPlanId('');
    }
  }, [project.id, project.uploadedPlans.length]);

  const activePlan: UploadedPlanAsset | undefined =
    project.uploadedPlans.find((p) => p.id === selectedPlanId) ??
    project.uploadedPlans[project.uploadedPlans.length - 1];

  const runAnalysisPipeline = async (job: RetryJobPayload, forceRefresh = false) => {
    const guardKey = `${job.projectId}:${job.uploadId}`;
    if (inFlightKeyRef.current === guardKey) {
      setError('Analysis is already running for this drawing.');
      return;
    }

    inFlightKeyRef.current = guardKey;
    setPendingRetry(job);
    setFailedStage(null);
    setError('');
    setLastSummary('');
    setFallbackWarning('');
    setLastTimings(null);
    setPipelineStage('preprocessing');
    setLiveMessage('Connecting to real-time analysis stream...');

    const onStreamEvent = (ev: AnalysisProgressEvent) => {
      if (ev.type === 'progress' || ev.type === 'heartbeat') {
        const mappedStage: UiPipelineStage =
          ev.stage === 'fallback_gemini' ? 'calling_gemini' : (ev.stage as UiPipelineStage);
        setPipelineStage(mappedStage);
        setLiveMessage(ev.message);
        if (ev.stage === 'fallback_gemini') {
          setFallbackWarning(ev.message);
        }
      } else if (ev.type === 'error') {
        const mappedFail: UiPipelineStage =
          ev.stage === 'fallback_gemini' ? 'calling_gemini' : (ev.stage as UiPipelineStage);
        setFailedStage(mappedFail);
        setPipelineStage('failed');
        setLiveMessage(ev.message);
      } else if (ev.type === 'complete') {
        setPipelineStage('completed');
        setLiveMessage(ev.message);
      }
    };

    try {
      const result = await analyzeFloorPlanWithStream(
        {
          projectId: job.projectId,
          uploadId: job.uploadId,
          mimeType: job.mimeType,
          analysisBase64: job.analysisBase64,
          analysisMimeType: job.analysisMimeType,
          imageTransformKey: job.imageTransformKey,
          floorHint: job.floorHint,
          pdfPage: job.pdfPage,
          analysisMode: job.analysisMode,
          forceRefresh,
          timeoutMs: timeoutForMode(job.analysisMode),
        },
        onStreamEvent,
      );

      await onProjectCreated(result.project);
      const floorsCount = result.project.building.floors.length;
      const roomsCount = result.project.building.floors.reduce((acc, f) => acc + f.rooms.length, 0);
      setSelectedPlanId(job.uploadId);
      setPipelineStage('completed');
      setLastTimings(result.timings ?? null);
      setPendingRetry(null);
      const usedFallback = Boolean(result.fallbackUsed ?? result.timings?.fallbackUsed);
      if (usedFallback) {
        setFallbackWarning(
          `Primary model was temporarily unavailable; fallback model ${result.timings?.modelUsed ?? 'secondary'} completed this extraction. Re-run in Balanced mode when ready for maximum accuracy.`,
        );
      }
      setLastSummary(
        `Reconstructed ${floorsCount} floor(s), ${roomsCount} room(s) · Project "${result.project.name}" · Building ${result.project.building.id} (${result.revisionId ?? result.project.building.revisionId ?? 'rev'})${result.cacheHit ? ' · Cache hit' : ''}${usedFallback ? ' · Fallback used' : ''}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'AI floor plan analysis failed.';
      setFailedStage((prev) => prev ?? 'calling_gemini');
      setPipelineStage('failed');
      setError(msg);
    } finally {
      inFlightKeyRef.current = null;
    }
  };

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || busy) return;
    setError('');
    setLastSummary('');
    setLastTimings(null);
    setPreprocessNote('');
    setFailedStage(null);
    setPendingRetry(null);
    setBusy(true);

    try {
      const files = Array.from(fileList);
      for (const file of files) {
        setPipelineStage('validating');
        setLiveMessage(`Checking "${file.name}"...`);

        const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
        if (ext === 'dwg') {
          throw new Error(
            'DWG files require conversion to DXF, PDF, or PNG in a future worker stage. Export as PNG, JPG, WebP, or PDF to upload now.',
          );
        }
        if (!SUPPORTED_EXTENSIONS.has(ext)) {
          throw new Error(
            `Unsupported file type "${file.name}". Please upload PNG, JPG, JPEG, WebP, PDF, or DXF.`,
          );
        }
        if (file.size === 0) {
          throw new Error(`"${file.name}" is empty (0 bytes).`);
        }
        if (file.size > 12 * 1024 * 1024) {
          throw new Error(`"${file.name}" exceeds the 12 MB upload limit.`);
        }

        const resolvedMime = inferMimeType(file, ext);
        if (!resolvedMime) {
          throw new Error(`Could not determine file MIME type for "${file.name}".`);
        }

        const reader = new FileReader();
        const dataUrl: string = await new Promise((resolve, reject) => {
          reader.onload = () => resolve(String(reader.result));
          reader.onerror = () => reject(new Error(`Failed to read "${file.name}".`));
          reader.readAsDataURL(file);
        });
        const base64 = dataUrl.split(',')[1] || '';
        if (base64.length < 24) {
          throw new Error(`"${file.name}" could not be encoded for upload.`);
        }

        let widthPx = 0;
        let heightPx = 0;
        let analysisBase64: string | undefined;
        let analysisMimeType: 'image/png' | 'image/jpeg' | 'image/webp' | undefined;
        let imageTransformKey = 'default';

        if (resolvedMime.startsWith('image/')) {
          setPipelineStage('preprocessing');
          setLiveMessage(`Optimizing "${file.name}" for architectural vision analysis...`);
          const pre = await preprocessImageForAnalysis(dataUrl, resolvedMime, file.size, {
            rotationDeg: 0,
            brightness: 100,
            contrast: 100,
          });
          widthPx = pre.widthPx;
          heightPx = pre.heightPx;
          imageTransformKey = pre.transformKey;
          if (pre.wasOptimized) {
            analysisBase64 = pre.analysisBase64;
            analysisMimeType = pre.analysisMimeType;
            setPreprocessNote(
              `Preprocessed in ${pre.durationMs}ms · ${(pre.originalBytes / 1024).toFixed(0)} KB → ${(pre.optimizedBytes / 1024).toFixed(0)} KB (${pre.widthPx}×${pre.heightPx})`,
            );
          } else {
            setPreprocessNote(
              `Ready in ${pre.durationMs}ms · ${(pre.originalBytes / 1024).toFixed(0)} KB (${pre.widthPx}×${pre.heightPx})`,
            );
          }
        }

        setPipelineStage('uploading');
        setLiveMessage(`Uploading original "${file.name}"...`);
        let targetProjectId = project.id;
        let targetAssignedFloors = project.building.floors.map((f) => f.id);

        if (createNewProject) {
          const baseName = file.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim();
          const newProj = await createProject({
            name: baseName || `Uploaded Plan ${new Date().toLocaleDateString()}`,
            description: `Reconstructed from uploaded drawing "${file.name}".`,
            buildingType: 'Residential Building',
            floors: 1,
            emptyForUpload: true,
          });
          targetProjectId = newProj.id;
          targetAssignedFloors = newProj.building.floors.map((f) => f.id);
        }

        const res = await uploadPlanFile(targetProjectId, {
          fileName: file.name,
          mimeType: resolvedMime,
          dataBase64: base64,
          widthPx,
          heightPx,
          assignedFloorIds: targetAssignedFloors,
          floorRegionHint: regionHint,
          pdfPage: resolvedMime === 'application/pdf' ? Math.max(1, pdfPage) : undefined,
        });

        await onProjectCreated(res.project);
        setSelectedPlanId(res.asset.id);

        const canAnalyzeWithGemini =
          resolvedMime === 'image/png' ||
          resolvedMime === 'image/jpeg' ||
          resolvedMime === 'image/webp' ||
          resolvedMime === 'application/pdf';

        if (canAnalyzeWithGemini && autoAnalyze) {
          await runAnalysisPipeline({
            projectId: res.project.id,
            uploadId: res.asset.id,
            fileName: file.name,
            mimeType: resolvedMime as 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf',
            analysisBase64,
            analysisMimeType,
            imageTransformKey,
            floorHint: regionHint,
            pdfPage: resolvedMime === 'application/pdf' ? Math.max(1, pdfPage) : undefined,
            analysisMode,
          });
        } else if (canAnalyzeWithGemini) {
          setPendingRetry({
            projectId: res.project.id,
            uploadId: res.asset.id,
            fileName: file.name,
            mimeType: resolvedMime as 'image/png' | 'image/jpeg' | 'image/webp' | 'application/pdf',
            analysisBase64,
            analysisMimeType,
            imageTransformKey,
            floorHint: regionHint,
            pdfPage: resolvedMime === 'application/pdf' ? Math.max(1, pdfPage) : undefined,
            analysisMode,
          });
          setPipelineStage('preprocessing');
          setLastSummary(
            `Uploaded "${file.name}" (${res.asset.id}) to project "${res.project.name}". Click "Analyze with Gemini" to reconstruct the 3D building.`,
          );
        } else {
          setPipelineStage('preprocessing');
          setLastSummary(
            `Uploaded DXF file "${file.name}" (${res.asset.id}). Convert to PNG/JPG/WebP/PDF for Gemini Vision reconstruction.`,
          );
        }
      }
    } catch (err) {
      setFailedStage((prev) => prev ?? (pipelineStage && pipelineStage !== 'failed' ? pipelineStage : 'validating'));
      setPipelineStage('failed');
      setError(err instanceof Error ? err.message : 'Upload failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleAnalyzeActivePlan = async (forceRefresh = false) => {
    if (!activePlan || busy) return;
    if (
      activePlan.mimeType !== 'image/png' &&
      activePlan.mimeType !== 'image/jpeg' &&
      activePlan.mimeType !== 'image/webp' &&
      activePlan.mimeType !== 'application/pdf'
    ) {
      setError('Only PNG, JPG, WebP, or PDF drawings can be analyzed with Gemini Vision.');
      return;
    }
    setBusy(true);
    try {
      let analysisBase64: string | undefined;
      let analysisMimeType: 'image/png' | 'image/jpeg' | 'image/webp' | undefined;
      let imageTransformKey = 'default';

      if (activePlan.mimeType.startsWith('image/') && activePlan.dataUrl) {
        const rot = activePlan.rotationDeg ?? 0;
        const br = activePlan.brightness ?? 100;
        const ct = activePlan.contrast ?? 100;
        const hasAdjustments = rot !== 0 || br !== 100 || ct !== 100;
        if (hasAdjustments) {
          setPipelineStage('preprocessing');
          setLiveMessage(`Applying image adjustments (rot ${rot}°, bright ${br}%, contrast ${ct}%)...`);
          const blob = await fetch(getPreviewUrl(activePlan)).then((r) => r.blob());
          const dataUrl: string = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(new Error('Failed to read image for preprocessing.'));
            reader.readAsDataURL(blob);
          });
          const pre = await preprocessImageForAnalysis(dataUrl, activePlan.mimeType, blob.size, {
            rotationDeg: rot,
            brightness: br,
            contrast: ct,
          });
          imageTransformKey = pre.transformKey;
          if (pre.wasOptimized) {
            analysisBase64 = pre.analysisBase64;
            analysisMimeType = pre.analysisMimeType;
            setPreprocessNote(
              `Adjusted in ${pre.durationMs}ms · ${(pre.originalBytes / 1024).toFixed(0)} KB → ${(pre.optimizedBytes / 1024).toFixed(0)} KB (${pre.widthPx}×${pre.heightPx})`,
            );
          }
        }
      }

      await runAnalysisPipeline(
        {
          projectId: project.id,
          uploadId: activePlan.id,
          fileName: activePlan.fileName,
          mimeType: activePlan.mimeType,
          analysisBase64,
          analysisMimeType,
          imageTransformKey,
          floorHint: regionHint,
          pdfPage: activePlan.mimeType === 'application/pdf' ? activePlan.pdfPage ?? pdfPage : undefined,
          analysisMode,
        },
        forceRefresh,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to prepare drawing for analysis.');
      setPipelineStage('failed');
    } finally {
      setBusy(false);
    }
  };

  const handleRetry = async () => {
    if (busy) return;
    if (!pendingRetry) {
      await handleAnalyzeActivePlan(false);
      return;
    }
    setBusy(true);
    try {
      await runAnalysisPipeline({ ...pendingRetry, analysisMode }, false);
    } finally {
      setBusy(false);
    }
  };

  const patchActivePlan = (patch: Partial<UploadedPlanAsset>) => {
    if (!activePlan) return;
    const updatedPlans = project.uploadedPlans.map((p) =>
      p.id === activePlan.id ? { ...p, ...patch } : p,
    );
    onUpdateProject({ ...project, uploadedPlans: updatedPlans }, true);
  };

  const resolutionLabel = (plan: UploadedPlanAsset) => {
    if (plan.mimeType === 'application/pdf') {
      return `PDF document · Page ${plan.pdfPage ?? 1} · ${(plan.fileSizeBytes / 1024).toFixed(0)} KB`;
    }
    if (!plan.widthPx || !plan.heightPx) return 'Resolution not detected';
    const mp = (plan.widthPx * plan.heightPx) / 1_000_000;
    const note = plan.widthPx < 900 ? 'Low resolution — calibrate scale' : 'Good clarity';
    return `${plan.widthPx} × ${plan.heightPx} px (${mp.toFixed(1)} MP) · ${note}`;
  };

  const stageIdx = (s: UiPipelineStage | null) =>
    s ? PIPELINE_STEPS.findIndex((st) => st.key === (s === 'fallback_gemini' ? 'calling_gemini' : s)) : -1;

  const currentIdx = stageIdx(pipelineStage);
  const failedIdx = stageIdx(failedStage);

  const canAnalyzeSelected =
    Boolean(activePlan) &&
    ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'].includes(activePlan?.mimeType ?? '');

  const isLegacyPrompt =
    canAnalyzeSelected &&
    ((activePlan?.promptVersion && activePlan.promptVersion !== PROMPT_VERSION) ||
      (project.building.promptVersion !== PROMPT_VERSION));

  return (
    <div className="mx-auto max-w-[1320px] px-6 py-8">
      <div className="flex flex-col gap-4 border-b border-[#252934] pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[24px] font-semibold tracking-tight text-[#eceae4]">Upload Floor Plan</h1>
          <p className="mt-1 text-[13px] text-[#969ba6]">
            Import PNG, JPG, JPEG, WebP, or PDF architectural sheets. Each new upload creates a dedicated project with live backend progress streaming.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {canAnalyzeSelected && (
            <button
              type="button"
              disabled={busy}
              onClick={() => handleAnalyzeActivePlan(false)}
              className="inline-flex items-center gap-2 rounded border border-[#3a4152] bg-[#181c26] px-3.5 py-2 text-[12px] font-medium text-[#eceae4] hover:border-[#c9a25e] disabled:opacity-50 whitespace-nowrap"
            >
              <Sparkles className="h-3.5 w-3.5 text-[#c9a25e]" aria-hidden="true" />
              {busy ? 'Analyzing...' : 'Analyze with Gemini'}
            </button>
          )}
          <button
            type="button"
            onClick={() => onNavigate('ai_architect')}
            className="inline-flex items-center gap-2 rounded bg-[#c9a25e] px-4 py-2 text-[13px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577] whitespace-nowrap shrink-0"
          >
            Proceed to AI Architect
            <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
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
              PNG, JPG, JPEG, WebP, PDF, or DXF up to 12 MB
            </p>
            <input
              ref={inputRef}
              type="file"
              data-testid="floorplan-file-input"
              accept=".png,.jpg,.jpeg,.webp,.pdf,.dxf,.dwg"
              multiple
              onChange={(e) => {
                const selectedFiles = e.target.files;
                handleFiles(selectedFiles);
                e.target.value = '';
              }}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={busy}
              className="mt-4 rounded border border-[#3a4152] bg-[#191d26] px-4 py-2 text-[12px] font-medium text-[#eceae4] hover:border-[#c9a25e] disabled:opacity-50"
            >
              {busy ? 'Processing...' : 'Browse Files'}
            </button>
            {error && (
              <div className="mt-3 rounded border border-[#523030] bg-[#1c1313] p-2.5 text-left text-[12px] text-[#e89d9d]">
                <p>{error}</p>
                {(pendingRetry || canAnalyzeSelected) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleRetry}
                    className="mt-2 inline-flex items-center gap-1.5 rounded border border-[#734242] bg-[#2a1a1a] px-2.5 py-1 text-[11px] font-medium text-[#f2c2c2] hover:border-[#c9a25e]"
                  >
                    <RefreshCw className="h-3 w-3" aria-hidden="true" />
                    Retry Analysis
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="space-y-3 rounded-md border border-[#252934] bg-[#12141a] p-4">
            <label className="flex cursor-pointer items-center justify-between gap-2 text-[12px] text-[#eceae4]">
              <span>Create new project from upload</span>
              <input
                type="checkbox"
                checked={createNewProject}
                onChange={(e) => setCreateNewProject(e.target.checked)}
                className="h-4 w-4 accent-[#c9a25e]"
              />
            </label>
            <label className="flex cursor-pointer items-center justify-between gap-2 text-[12px] text-[#c5cad3]">
              <span>Auto-analyze with Gemini Vision</span>
              <input
                type="checkbox"
                checked={autoAnalyze}
                onChange={(e) => setAutoAnalyze(e.target.checked)}
                className="h-4 w-4 accent-[#c9a25e]"
              />
            </label>

            <div className="border-t border-[#1e222b] pt-3">
              <label htmlFor="analysis-mode" className="block text-[12px] font-medium text-[#c5cad3]">
                Analysis speed &amp; depth
              </label>
              <select
                id="analysis-mode"
                value={analysisMode}
                onChange={(e) => setAnalysisMode(e.target.value as AnalysisMode)}
                className="mt-1.5 w-full rounded border border-[#2d323e] bg-[#0e1015] px-3 py-2 text-[12px]"
              >
                <option value="balanced">Balanced (gemini-helium high + fallback)</option>
                <option value="fast">Fast Draft (gemini-3.5-flash-lite minimal)</option>
                <option value="detailed">Detailed (gemini-helium high, extended timeout)</option>
              </select>
            </div>

            <div>
              <label htmlFor="sheet-layout" className="block text-[12px] font-medium text-[#c5cad3]">
                Drawing layout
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
                <option value="full">Single Floor Plan Sheet</option>
                <option value="left_ground_right_first">Left = Ground Floor, Right = First Floor</option>
                <option value="top_ground_bottom_first">Top = Ground Floor, Bottom = First Floor</option>
              </select>
            </div>

            <div>
              <label htmlFor="pdf-page-num" className="block text-[11px] text-[#8c92a0]">
                PDF page number (for PDF uploads)
              </label>
              <input
                id="pdf-page-num"
                type="number"
                min={1}
                max={100}
                value={pdfPage}
                onChange={(e) => setPdfPage(Math.max(1, Number(e.target.value) || 1))}
                className="mt-1 w-24 rounded border border-[#2d323e] bg-[#0e1015] px-2.5 py-1.5 font-mono text-[12px] tabular-nums"
              />
            </div>
          </div>

          {pipelineStage && (
            <div
              data-testid="upload-pipeline-status"
              className="rounded-md border border-[#252934] bg-[#12141a] p-4"
            >
              <div className="mb-2 flex items-center justify-between text-[12px] font-medium text-[#eceae4]">
                <span>Reconstruction Status</span>
                <span
                  className={`font-mono text-[11px] uppercase ${
                    pipelineStage === 'completed'
                      ? 'text-[#6ea88b]'
                      : pipelineStage === 'failed'
                        ? 'text-[#e38b8b]'
                        : 'text-[#c9a25e]'
                  }`}
                >
                  {pipelineStage === 'failed' ? 'Failed' : pipelineStage === 'completed' ? 'Completed' : 'Running'}
                </span>
              </div>
              {liveMessage && (
                <p className="mb-2.5 font-mono text-[11px] text-[#969ba6]">{liveMessage}</p>
              )}
              <ol className="space-y-1.5 text-[12px]">
                {PIPELINE_STEPS.map((stage, idx) => {
                  const isCompleted =
                    pipelineStage === 'completed' || (currentIdx > idx && pipelineStage !== 'failed');
                  const isFailed = pipelineStage === 'failed' && failedIdx === idx;
                  const isActive =
                    (pipelineStage === stage.key || (pipelineStage === 'fallback_gemini' && stage.key === 'calling_gemini')) &&
                    pipelineStage !== 'completed' &&
                    pipelineStage !== 'failed';
                  return (
                    <li key={stage.key} className="flex items-center gap-2">
                      {isFailed ? (
                        <AlertCircle className="h-3.5 w-3.5 shrink-0 text-[#e38b8b]" aria-hidden="true" />
                      ) : isCompleted ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[#6ea88b]" aria-hidden="true" />
                      ) : isActive ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#c9a25e]" aria-hidden="true" />
                      ) : (
                        <span className="h-3.5 w-3.5 shrink-0 rounded-full border border-[#323846]" aria-hidden="true" />
                      )}
                      <span
                        className={
                          isFailed
                            ? 'text-[#e89d9d]'
                            : isActive
                              ? 'font-medium text-[#eceae4]'
                              : isCompleted
                                ? 'text-[#a5c7b4]'
                                : 'text-[#6f7685]'
                        }
                      >
                        {stage.label}
                      </span>
                    </li>
                  );
                })}
              </ol>
              {preprocessNote && (
                <p className="mt-2.5 font-mono text-[10px] text-[#7e8594]">{preprocessNote}</p>
              )}
              {lastTimings && (
                <div className="mt-2 rounded border border-[#20242e] bg-[#0e1015] p-2 font-mono text-[10px] text-[#8c92a0] tabular-nums">
                  Model: {lastTimings.modelUsed} ({lastTimings.thinkingLevel ?? 'default'})
                  {lastTimings.cacheHit ? ' · CACHE HIT' : ''}
                  {lastTimings.fallbackUsed ? ' · FALLBACK USED' : ''}
                  <br />
                  Total {(lastTimings.totalMs / 1000).toFixed(2)}s · Gemini {(lastTimings.geminiApiMs / 1000).toFixed(2)}s · Parse {lastTimings.parseMs}ms · Convert {lastTimings.canonicalConvertMs}ms · Validate {lastTimings.validateMs}ms
                </div>
              )}
              {fallbackWarning && (
                <div
                  data-testid="upload-fallback-banner"
                  className="mt-2 rounded border border-[#5f4b2a] bg-[#1e1810] p-2 text-[11px] leading-relaxed text-[#e6c585]"
                >
                  {fallbackWarning}
                </div>
              )}
              {lastSummary && pipelineStage !== 'failed' && (
                <div className="mt-3 border-t border-[#20242e] pt-3">
                  <p className="text-[11px] leading-relaxed text-[#a5c7b4]">{lastSummary}</p>
                  {pipelineStage === 'completed' && (
                    <div className="mt-2.5 flex gap-2">
                      <button
                        type="button"
                        onClick={() => onNavigate('studio_3d')}
                        className="rounded bg-[#c9a25e] px-3 py-1.5 text-[11px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577]"
                      >
                        Open 3D Studio
                      </button>
                      <button
                        type="button"
                        onClick={() => onNavigate('ai_architect')}
                        className="rounded border border-[#3a4152] px-3 py-1.5 text-[11px] text-[#eceae4] hover:border-[#c9a25e]"
                      >
                        Inspect Rooms
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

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
                    {plan.mimeType === 'application/pdf' ? (
                      <FileText className="h-4 w-4 shrink-0 text-[#c9a25e]" aria-hidden="true" />
                    ) : (
                      <FileImage className="h-4 w-4 shrink-0 text-[#c9a25e]" aria-hidden="true" />
                    )}
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-[12px] font-medium text-[#eceae4]">{plan.fileName}</p>
                      <p className="truncate font-mono text-[11px] text-[#8c92a0] tabular-nums">
                        {plan.id} · {(plan.fileSizeBytes / 1024).toFixed(0)} KB
                        {plan.processingStatus ? ` · ${plan.processingStatus}` : ''}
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
                  {resolutionLabel(activePlan)} · Upload {activePlan.id} · {activePlan.mimeType}
                </p>
              )}
              {isLegacyPrompt && (
                <div
                  data-testid="upload-legacy-banner"
                  className="mt-2 flex flex-wrap items-center gap-2 rounded border border-[#4a3e25] bg-[#1a160f] px-2.5 py-1.5 text-[11px] text-[#e0c080]"
                >
                  <span>
                    Saved with legacy extraction ({project.building.promptVersion ?? 'pre-v4'}).
                  </span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => handleAnalyzeActivePlan(true)}
                    className="rounded border border-[#c9a25e]/60 bg-[#2a2114] px-2 py-0.5 text-[11px] font-medium text-[#f0d8a8] hover:border-[#c9a25e] disabled:opacity-50"
                  >
                    Re-Analyze with Helium
                  </button>
                </div>
              )}
            </div>
            {activePlan && activePlan.mimeType.startsWith('image/') && (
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
                key={`${activePlan.id}-${activePlan.uploadedAt}`}
                src={getPreviewUrl(activePlan)}
                alt={activePlan.fileName}
                referrerPolicy="no-referrer"
                data-testid="uploaded-plan-preview"
                className="max-h-[540px] w-auto max-w-full rounded border border-[#252934] object-contain transition-transform duration-200"
                style={{
                  transform: `rotate(${activePlan.rotationDeg}deg)`,
                  filter: `brightness(${activePlan.brightness}%) contrast(${activePlan.contrast}%)`,
                }}
              />
            ) : activePlan?.dataUrl && activePlan.mimeType === 'application/pdf' ? (
              <div className="flex h-[520px] w-full flex-col items-center justify-center gap-3">
                <object
                  data={getPreviewUrl(activePlan)}
                  type="application/pdf"
                  className="h-full w-full rounded border border-[#252934]"
                >
                  <div className="flex h-full flex-col items-center justify-center p-6 text-center text-[13px] text-[#969ba6]">
                    <FileText className="mb-2 h-8 w-8 text-[#c9a25e]" aria-hidden="true" />
                    <p className="font-medium text-[#eceae4]">{activePlan.fileName}</p>
                    <p className="mt-1 font-mono text-[11px] text-[#8c92a0]">
                      PDF · Page {activePlan.pdfPage ?? 1} · {(activePlan.fileSizeBytes / 1024).toFixed(0)} KB · {activePlan.id}
                    </p>
                  </div>
                </object>
              </div>
            ) : (
              <div className="text-center text-[13px] text-[#7e8594]">
                Select or upload a floor plan image or PDF to inspect clarity, orientation, and floor regions.
              </div>
            )}
          </div>
          {activePlan && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#252934] px-5 py-2.5 font-mono text-[11px] text-[#8c92a0]">
              <span>Project: {project.id} · Building: {project.building.id}</span>
              <span>
                Uploaded: {new Date(activePlan.uploadedAt).toLocaleString()}
                {activePlan.processingStatus ? ` · Status: ${activePlan.processingStatus}` : ''}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
