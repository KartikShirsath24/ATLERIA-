import React, { useState } from 'react';
import {
  ArrowRight,
  Check,
  Ruler,
  ScanSearch,
  Sparkles,
} from 'lucide-react';
import { Project, ProvenanceSource, StudioRoute } from '../types/architecture';
import { analyzeFloorPlanWithAI } from '../utils/api';
import { applyScaleCalibration, computeRoomBounds, formatArea } from '../utils/geometryMath';
import { FloorPlanMiniPreview } from './FloorPlanMiniPreview';

interface AIArchitectViewProps {
  project: Project;
  onUpdateProject: (p: Project, persist?: boolean) => void;
  onNavigate: (route: StudioRoute) => void;
}

const SOURCE_LABELS: Record<ProvenanceSource, string> = {
  detected: 'Directly detected',
  inferred: 'AI-inferred',
  confirmed: 'User-confirmed',
  unknown: 'Unknown',
};

export const AIArchitectView: React.FC<AIArchitectViewProps> = ({
  project,
  onUpdateProject,
  onNavigate,
}) => {
  const [floorIdx, setFloorIdx] = useState(0);
  const [provenanceFilter, setProvenanceFilter] = useState<ProvenanceSource | 'all'>('all');
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(
    project.building.floors[0]?.rooms[0]?.id ?? null,
  );
  const [refRoomId, setRefRoomId] = useState<string>(project.building.floors[0]?.rooms[0]?.id ?? '');
  const [targetLength, setTargetLength] = useState('4.0');
  const [refAxis, setRefAxis] = useState<'width' | 'depth'>('width');
  const [aiNotesPrompt, setAiNotesPrompt] = useState(
    'Left drawing = Ground Floor. Right drawing = First Floor. Preserve aligned staircase position.',
  );
  const [runningAi, setRunningAi] = useState(false);
  const [aiMessage, setAiMessage] = useState('');
  const [aiError, setAiError] = useState('');

  const floor = project.building.floors[floorIdx] ?? project.building.floors[0];
  const activePlan = project.uploadedPlans[0];
  const allRooms = project.building.floors.flatMap((f) => f.rooms);

  const selectedRoom = floor?.rooms.find((r) => r.id === selectedRoomId) ?? null;

  const provenanceCounts = {
    detected: allRooms.filter((r) => r.source === 'detected').length,
    inferred: allRooms.filter((r) => r.source === 'inferred').length,
    confirmed: allRooms.filter((r) => r.source === 'confirmed').length,
    unknown: allRooms.filter((r) => r.source === 'unknown').length,
  };

  const handleConfirmElement = (roomId: string) => {
    const nextFloors = project.building.floors.map((f) => ({
      ...f,
      rooms: f.rooms.map((r) =>
        r.id === roomId ? { ...r, source: 'confirmed' as ProvenanceSource, confidence: 1 } : r,
      ),
    }));
    onUpdateProject(
      {
        ...project,
        building: { ...project.building, floors: nextFloors },
      },
      true,
    );
  };

  const handleCalibrate = (e: React.FormEvent) => {
    e.preventDefault();
    const targetMeters = Number(targetLength);
    if (!Number.isFinite(targetMeters) || targetMeters <= 0.4 || targetMeters > 40) {
      setAiError('Enter a valid measurement between 0.5 m and 40 m.');
      return;
    }
    const refRoom = allRooms.find((r) => r.id === refRoomId) ?? allRooms[0];
    if (!refRoom) return;
    const b = computeRoomBounds(refRoom.boundary);
    const current = refAxis === 'width' ? b.width : b.depth;
    const calibrated = applyScaleCalibration(
      project.building,
      current,
      targetMeters,
      `${refRoom.name} (${refAxis})`,
    );
    setAiError('');
    setAiMessage(calibrated.calibration.warningMessage);
    onUpdateProject(
      {
        ...project,
        status: 'reconstructed',
        building: calibrated,
      },
      true,
    );
  };

  const handleRunGeminiAnalysis = async () => {
    if (!activePlan?.dataUrl) {
      setAiError('Upload a PNG, JPG, or WebP floor plan sheet first.');
      return;
    }
    setRunningAi(true);
    setAiError('');
    setAiMessage('');
    try {
      const resp = await fetch(activePlan.dataUrl);
      const blob = await resp.blob();
      const dataUrl: string = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('Could not encode floor plan image.'));
        reader.readAsDataURL(blob);
      });
      const base64 = dataUrl.split(',')[1] || '';
      const mimeType =
        blob.type === 'image/png' || blob.type === 'image/webp' ? blob.type : 'image/jpeg';

      const result = await analyzeFloorPlanWithAI({
        projectId: project.id,
        imageBase64: base64,
        mimeType,
        floorHint: activePlan.floorRegionHint ?? 'left_ground_right_first',
        userInstructions: aiNotesPrompt,
      });
      onUpdateProject(result.project, false);
      setAiMessage('AI architectural JSON reconstructed and saved to canonical model. Review scale calibration below.');
    } catch (err) {
      setAiError(err instanceof Error ? err.message : 'AI floor plan interpretation failed.');
    } finally {
      setRunningAi(false);
    }
  };

  return (
    <div className="mx-auto max-w-[1400px] px-6 py-8">
      <div className="flex flex-col gap-4 border-b border-[#252934] pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[24px] font-semibold tracking-tight text-[#eceae4]">AI Architect</h1>
          <p className="mt-1 text-[13px] text-[#969ba6]">
            Inspect detected vs. inferred geometry, confirm uncertain elements, and calibrate real-world scale before exporting schedules.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3 sm:flex-nowrap">
          <button
            type="button"
            onClick={handleRunGeminiAnalysis}
            disabled={runningAi || !activePlan}
            className="inline-flex items-center gap-2 rounded border border-[#3a4152] bg-[#181c26] px-4 py-2 text-[12px] font-medium text-[#eceae4] hover:border-[#c9a25e] disabled:opacity-50 whitespace-nowrap shrink-0"
          >
            <Sparkles className="h-3.5 w-3.5 text-[#c9a25e]" aria-hidden="true" />
            {runningAi ? 'Analyzing Plan...' : 'Re-Run Gemini Vision Analysis'}
          </button>
          <button
            type="button"
            onClick={() => onNavigate('studio_3d')}
            className="inline-flex items-center gap-2 rounded bg-[#c9a25e] px-4 py-2 text-[12px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577] whitespace-nowrap shrink-0"
          >
            Open in 3D Studio
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      {/* Provenance breakdown bar */}
      <div className="mt-5 flex flex-wrap items-center justify-between gap-4 border-b border-[#20242e] pb-4 text-[12px]">
        <div className="flex flex-wrap items-center gap-5 text-[#969ba6]">
          <span>
            Detected: <strong className="font-mono text-[#6ea88b] tabular-nums">{provenanceCounts.detected}</strong>
          </span>
          <span>
            AI-inferred: <strong className="font-mono text-[#c9a25e] tabular-nums">{provenanceCounts.inferred}</strong>
          </span>
          <span>
            Confirmed: <strong className="font-mono text-[#6da2c9] tabular-nums">{provenanceCounts.confirmed}</strong>
          </span>
          <span>
            Unknown: <strong className="font-mono text-[#c97666] tabular-nums">{provenanceCounts.unknown}</strong>
          </span>
        </div>

        <div className="flex items-center gap-1 rounded border border-[#252934] bg-[#111318] p-0.5">
          {(['all', 'detected', 'inferred', 'confirmed', 'unknown'] as const).map((src) => (
            <button
              key={src}
              type="button"
              onClick={() => setProvenanceFilter(src)}
              className={`rounded px-2.5 py-1 text-[11px] font-medium capitalize transition-colors ${
                provenanceFilter === src
                  ? 'bg-[#222631] text-[#eceae4]'
                  : 'text-[#8c92a0] hover:text-[#eceae4]'
              }`}
            >
              {src}
            </button>
          ))}
        </div>
      </div>

      {aiMessage && (
        <div className="mt-4 rounded border border-[#3a3324] bg-[#171510] px-4 py-2.5 text-[12px] text-[#e0c999]">
          {aiMessage}
        </div>
      )}
      {aiError && (
        <div className="mt-4 rounded border border-[#523030] bg-[#1c1313] px-4 py-2.5 text-[12px] text-[#e89d9d]">
          {aiError}
        </div>
      )}

      {/* Side-by-side: Original Sheet vs Reconstructed Canonical Floor */}
      <div className="mt-6 grid gap-6 lg:grid-cols-12">
        {/* Source Drawing */}
        <div className="flex flex-col rounded-md border border-[#252934] bg-[#12141a] lg:col-span-5">
          <div className="flex items-center justify-between border-b border-[#252934] px-4 py-3">
            <h2 className="text-[13px] font-medium text-[#eceae4]">Source Floor Plan Drawing</h2>
            <span className="font-mono text-[11px] text-[#8c92a0]">
              {activePlan?.floorRegionHint === 'left_ground_right_first' ? 'L: Ground · R: First' : 'Single sheet'}
            </span>
          </div>
          <div className="flex min-h-[300px] items-center justify-center bg-[#0c0e13] p-4">
            {activePlan?.dataUrl ? (
              <img
                src={activePlan.dataUrl}
                alt="Uploaded source floor plan"
                referrerPolicy="no-referrer"
                className="max-h-[340px] w-auto max-w-full rounded border border-[#252934] object-contain"
              />
            ) : (
              <div className="text-center text-[12px] text-[#7e8594]">
                <ScanSearch className="mx-auto mb-2 h-6 w-6" aria-hidden="true" />
                No source drawing attached.
              </div>
            )}
          </div>
          <div className="border-t border-[#252934] p-4">
            <label htmlFor="ai-guidance" className="block text-[11px] text-[#8c92a0]">
              Analysis prompt guidance
            </label>
            <textarea
              id="ai-guidance"
              rows={2}
              value={aiNotesPrompt}
              onChange={(e) => setAiNotesPrompt(e.target.value)}
              className="mt-1 w-full rounded border border-[#2d323e] bg-[#0e1015] px-3 py-1.5 text-[12px]"
            />
          </div>
        </div>

        {/* Canonical Vector Reconstruction */}
        <div className="flex flex-col rounded-md border border-[#252934] bg-[#12141a] lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#252934] px-4 py-3">
            <h2 className="text-[13px] font-medium text-[#eceae4]">
              Reconstructed Canonical Geometry
            </h2>
            <div className="flex items-center gap-1 rounded border border-[#252934] bg-[#0e1015] p-0.5">
              {project.building.floors.map((f, idx) => (
                <button
                  key={f.id}
                  type="button"
                  onClick={() => {
                    setFloorIdx(idx);
                    setSelectedRoomId(f.rooms[0]?.id ?? null);
                  }}
                  className={`rounded px-3 py-1 text-[11px] font-medium transition-colors whitespace-nowrap ${
                    floorIdx === idx ? 'bg-[#c9a25e] text-[#0b0c0f]' : 'text-[#969ba6] hover:text-[#eceae4]'
                  }`}
                >
                  {f.name}
                </button>
              ))}
            </div>
          </div>
          <div className="h-[360px] w-full">
            {floor && (
              <FloorPlanMiniPreview
                floor={floor}
                selectedRoomId={selectedRoomId}
                onSelectRoom={setSelectedRoomId}
                highlightProvenance={provenanceFilter}
              />
            )}
          </div>
          {selectedRoom && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#252934] bg-[#151821] px-4 py-3 text-[12px]">
              <div>
                <span className="font-semibold text-[#eceae4]">{selectedRoom.name}</span>
                <span className="mx-2 text-[#565d6e]">·</span>
                <span className="font-mono text-[#969ba6] tabular-nums">
                  {formatArea(selectedRoom.area, project.building.units)}
                </span>
                <span className="mx-2 text-[#565d6e]">·</span>
                <span className="text-[#c9a25e]">
                  {SOURCE_LABELS[selectedRoom.source]} ({Math.round(selectedRoom.confidence * 100)}%)
                </span>
              </div>
              {selectedRoom.source !== 'confirmed' && (
                <button
                  type="button"
                  onClick={() => handleConfirmElement(selectedRoom.id)}
                  className="inline-flex items-center gap-1 rounded bg-[#222b36] px-2.5 py-1 text-[11px] font-medium text-[#d7e6f5] hover:bg-[#314154]"
                >
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  Confirm Detection
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Bottom row: Scale Calibration + AI Interpretation Notes */}
      <div className="mt-6 grid gap-6 lg:grid-cols-12">
        <form
          onSubmit={handleCalibrate}
          className="rounded-md border border-[#3a3324] bg-[#141310] p-5 lg:col-span-6"
        >
          <div className="flex items-center gap-2 text-[14px] font-semibold text-[#eceae4]">
            <Ruler className="h-4 w-4 text-[#c9a25e]" aria-hidden="true" />
            Scale Calibration (One Known Measurement)
          </div>
          <p className="mt-1.5 text-[12px] text-[#a79f8e]">
            {project.building.calibration.warningMessage}
          </p>

          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor="cal-room" className="block text-[11px] text-[#969ba6]">
                Reference space
              </label>
              <select
                id="cal-room"
                value={refRoomId}
                onChange={(e) => setRefRoomId(e.target.value)}
                className="mt-1 w-full rounded border border-[#333842] bg-[#0e1015] px-2.5 py-2 text-[12px]"
              >
                {allRooms.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="cal-axis" className="block text-[11px] text-[#969ba6]">
                Span axis
              </label>
              <select
                id="cal-axis"
                value={refAxis}
                onChange={(e) => setRefAxis(e.target.value as 'width' | 'depth')}
                className="mt-1 w-full rounded border border-[#333842] bg-[#0e1015] px-2.5 py-2 text-[12px]"
              >
                <option value="width">Width (East–West)</option>
                <option value="depth">Depth (North–South)</option>
              </select>
            </div>
            <div>
              <label htmlFor="cal-len" className="block text-[11px] text-[#969ba6]">
                Known length (m)
              </label>
              <input
                id="cal-len"
                type="number"
                step="0.05"
                min="0.5"
                max="40"
                value={targetLength}
                onChange={(e) => setTargetLength(e.target.value)}
                className="mt-1 w-full rounded border border-[#333842] bg-[#0e1015] px-2.5 py-2 font-mono text-[12px] tabular-nums"
              />
            </div>
          </div>
          <div className="mt-4 flex items-center justify-between gap-4">
            <span className="font-mono text-[11px] text-[#a79f8e] tabular-nums">
              Status: {project.building.calibration.isCalibrated ? 'Calibrated' : 'Uncalibrated proportional'} ·{' '}
              {project.building.footprint.width.toFixed(2)}m × {project.building.footprint.depth.toFixed(2)}m
            </span>
            <button
              type="submit"
              className="rounded bg-[#c9a25e] px-4 py-2 text-[12px] font-semibold text-[#0b0c0f] hover:bg-[#d8b577] whitespace-nowrap"
            >
              Apply Scale
            </button>
          </div>
        </form>

        <div className="rounded-md border border-[#252934] bg-[#12141a] p-5 lg:col-span-6">
          <h3 className="text-[14px] font-semibold text-[#eceae4]">Detection &amp; Uncertainty Notes</h3>
          <ul className="mt-3 space-y-2 text-[12px] leading-relaxed text-[#969ba6]">
            {(project.aiNotes ?? []).map((note, idx) => (
              <li key={idx} className="flex gap-2.5">
                <span className="font-mono text-[#c9a25e] tabular-nums">0{idx + 1}.</span>
                <span>{note}</span>
              </li>
            ))}
            {(!project.aiNotes || project.aiNotes.length === 0) && (
              <li className="text-[#7e8594]">Run Gemini Vision analysis to log detection provenance notes.</li>
            )}
          </ul>
        </div>
      </div>
    </div>
  );
};
