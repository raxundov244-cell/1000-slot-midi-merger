import { memo } from 'react';
import { CheckCircle2, Download, X } from 'lucide-react';
import { StreamMergeProgress } from '../midi/streaming';
import { formatClockTime } from '../midi/timecode';
import { MergeMode, MergeOptions, MergeResult, OutputFormat, PpqOption } from '../midi/types';

interface MergeInspectorProps {
  options: MergeOptions;
  outputFileName: string;
  mergeResult: MergeResult | null;
  loadedSlotCount?: number;
  mutedSlotCount?: number;
  exportProgress: StreamMergeProgress | null;
  onUpdateOptions: (patch: Partial<MergeOptions>) => void;
  onFileNameChange: (name: string) => void;
  onDownload: () => void;
  onCancelExport: () => void;
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(2).padStart(5, '0');
  return `${m}:${s}`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const MergeInspector = memo(function MergeInspector({
  options,
  outputFileName,
  mergeResult,
  loadedSlotCount = 0,
  mutedSlotCount = 0,
  exportProgress,
  onUpdateOptions,
  onFileNameChange,
  onDownload,
  onCancelExport,
}: MergeInspectorProps) {
  const canDownload = mergeResult !== null;

  return (
    <aside
      id="export"
      aria-label="Merge Configuration and Export"
      className="rounded-md border border-[#DFE3EA] bg-white lg:sticky lg:top-6"
    >
      <div className="border-b border-[#DFE3EA] px-4 py-3">
        <h2 className="font-display text-sm font-semibold text-[#111827]">
          Merge &amp; Export Settings
        </h2>
      </div>

      <div className="divide-y divide-[#EEF0F4] px-4">
        {/* Merge Mode */}
        <div className="py-3.5">
          <span className="block text-xs font-medium text-[#374151] mb-2">
            Combination Mode
          </span>
          <div className="grid grid-cols-2 gap-1 rounded bg-[#F3F4F6] p-1" role="group" aria-label="Combination Mode">
            {(
              [
                { value: 'layer', label: 'Layer (Parallel)' },
                { value: 'chain', label: 'Chain (Sequential)' },
              ] as Array<{ value: MergeMode; label: string }>
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                aria-pressed={options.mode === opt.value}
                onClick={() => onUpdateOptions({ mode: opt.value })}
                className={`rounded px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  options.mode === opt.value
                    ? 'bg-white text-[#111827] shadow-xs'
                    : 'text-[#4B5563] hover:text-[#111827]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <p className="mt-1.5 text-[11px] text-[#6B7280]">
            {options.mode === 'layer'
              ? 'Overlays all active slots simultaneously from 0:00 plus each slot’s Start At time.'
              : 'Appends active slots one after another in order from Slot 001 to Slot 1000.'}
          </p>

          {options.mode === 'chain' && (
            <div className="mt-3 space-y-2.5 border-t border-[#F1F5F9] pt-2.5">
              <div className="flex items-center justify-between gap-3">
                <label htmlFor="chain-gap-beats" className="text-xs text-[#374151]">
                  Gap between slots (beats)
                </label>
                <input
                  id="chain-gap-beats"
                  type="number"
                  min={0}
                  max={32}
                  step={1}
                  value={options.chainGapBeats}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    onUpdateOptions({ chainGapBeats: Number.isFinite(v) ? Math.max(0, v) : 0 });
                  }}
                  className="h-8 w-20 rounded border border-[#D1D5DB] bg-[#F9FAFB] px-2 font-mono text-xs text-[#111827] tabular-nums"
                />
              </div>

              <label className="flex items-center gap-2 text-xs text-[#374151] cursor-pointer">
                <input
                  type="checkbox"
                  checked={options.alignChainToBar}
                  onChange={(e) => onUpdateOptions({ alignChainToBar: e.target.checked })}
                  className="h-4 w-4 rounded border-[#9CA3AF] text-[#1D4ED8]"
                />
                <span>Snap each section start to next bar</span>
              </label>
            </div>
          )}
        </div>

        {/* Output Format */}
        <div className="py-3.5">
          <span className="block text-xs font-medium text-[#374151] mb-2">
            Output MIDI Format
          </span>
          <div className="grid grid-cols-2 gap-1 rounded bg-[#F3F4F6] p-1" role="group" aria-label="Output MIDI Format">
            {(
              [
                { value: 1, label: 'Type 1 (Multi-Track)' },
                { value: 0, label: 'Type 0 (Single Track)' },
              ] as Array<{ value: OutputFormat; label: string }>
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                aria-pressed={options.format === opt.value}
                onClick={() => onUpdateOptions({ format: opt.value })}
                className={`rounded px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                  options.format === opt.value
                    ? 'bg-white text-[#111827] shadow-xs'
                    : 'text-[#4B5563] hover:text-[#111827]'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <p className="mt-1.5 text-[11px] text-[#6B7280]">
            {options.format === 1
              ? 'Preserves each slot as a separate named track plus a Conductor tempo track.'
              : 'Combines all slots into a single unified MIDI track sorted chronologically.'}
          </p>
        </div>

        {/* PPQ & Tempo */}
        <div className="py-3.5 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <label htmlFor="target-ppq" className="text-xs font-medium text-[#374151]">
              Timing Resolution
            </label>
            <select
              id="target-ppq"
              value={String(options.targetPpq)}
              onChange={(e) => {
                const raw = e.target.value;
                const val: PpqOption = raw === 'auto' ? 'auto' : (Number(raw) as 480 | 960);
                onUpdateOptions({ targetPpq: val });
              }}
              className="h-8 w-36 rounded border border-[#D1D5DB] bg-[#F9FAFB] px-2 font-mono text-xs text-[#111827]"
            >
              <option value="480">480 PPQ</option>
              <option value="960">960 PPQ</option>
              <option value="auto">Auto (Max Input)</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-3">
              <label htmlFor="master-bpm-toggle" className="flex items-center gap-2 text-xs font-medium text-[#374151] cursor-pointer">
                <input
                  id="master-bpm-toggle"
                  type="checkbox"
                  checked={options.masterBpmOverride !== null}
                  onChange={(e) =>
                    onUpdateOptions({
                      masterBpmOverride: e.target.checked
                        ? Math.round(mergeResult?.parsed.initialBpm ?? 120)
                        : null,
                    })
                  }
                  className="h-4 w-4 rounded border-[#9CA3AF] text-[#1D4ED8]"
                />
                <span>Override Tempo (BPM)</span>
              </label>

              {options.masterBpmOverride !== null ? (
                <input
                  type="number"
                  aria-label="Master tempo BPM"
                  min={20}
                  max={300}
                  value={options.masterBpmOverride}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    onUpdateOptions({
                      masterBpmOverride: Number.isFinite(v) ? Math.max(20, Math.min(300, v)) : 120,
                    });
                  }}
                  className="h-8 w-20 rounded border border-[#D1D5DB] bg-[#F9FAFB] px-2 font-mono text-xs text-[#111827] tabular-nums"
                />
              ) : (
                <span className="font-mono text-xs text-[#6B7280]">Source Map</span>
              )}
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs text-[#374151] cursor-pointer">
            <input
              type="checkbox"
              checked={options.preserveDrumChannelTranspose}
              onChange={(e) =>
                onUpdateOptions({ preserveDrumChannelTranspose: e.target.checked })
              }
              className="h-4 w-4 rounded border-[#9CA3AF] text-[#1D4ED8]"
            />
            <span>Protect Ch 10 drums from transpose</span>
          </label>
        </div>

        {/* Output File & Summary */}
        <div className="py-3.5 space-y-3">
          <div>
            <label htmlFor="output-filename" className="block text-xs font-medium text-[#374151] mb-1">
              Output Filename
            </label>
            <input
              id="output-filename"
              type="text"
              value={outputFileName}
              onChange={(e) => onFileNameChange(e.target.value)}
              placeholder="merged_output.mid"
              className="h-9 w-full rounded border border-[#D1D5DB] bg-[#F9FAFB] px-2.5 font-mono text-xs text-[#111827] focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
            />
          </div>

          <dl className="grid grid-cols-[auto_1fr] gap-y-2 gap-x-4 border-t border-[#EEF0F4] pt-3 text-xs">
            <dt className="text-[#6B7280] whitespace-nowrap">Active Slots</dt>
            <dd className="text-right font-mono font-medium text-[#111827] tabular-nums whitespace-nowrap">
              {mutedSlotCount > 0
                ? `${mergeResult ? mergeResult.activeSlotCount : 0} / ${loadedSlotCount} (${mutedSlotCount} muted)`
                : mergeResult
                  ? `${mergeResult.activeSlotCount} / 1,000`
                  : '0 / 1,000'}
            </dd>

            <dt className="text-[#6B7280]">Output Tracks</dt>
            <dd className="text-right font-mono font-medium text-[#111827] tabular-nums">
              {mergeResult ? mergeResult.parsed.trackCount : 0}
            </dd>

            <dt className="text-[#6B7280]">Merged Notes</dt>
            <dd className="text-right font-mono font-medium text-[#111827] tabular-nums">
              {mergeResult
                ? mutedSlotCount > 0
                  ? `${mergeResult.parsed.noteCount.toLocaleString()} (${(mergeResult.activeNoteCount ?? 0).toLocaleString()} active)`
                  : mergeResult.parsed.noteCount.toLocaleString()
                : 0}
            </dd>

            <dt className="text-[#6B7280]">Duration</dt>
            <dd className="text-right font-mono font-medium text-[#111827] tabular-nums">
              {mergeResult ? formatDuration(mergeResult.parsed.durationSeconds) : '0:00.00'}
            </dd>

            <dt className="text-[#6B7280]">
              {mergeResult?.isStreamingEstimate ? 'Est. Size' : 'File Size'}
            </dt>
            <dd className="text-right font-mono font-medium text-[#111827] tabular-nums">
              {mergeResult
                ? formatBytes(
                    mergeResult.bytes
                      ? mergeResult.bytes.length
                      : (mergeResult.estimatedOutputBytes ?? 0)
                  )
                : '0 B'}
            </dd>
          </dl>

          {mergeResult && (
            <div className="space-y-1">
              <div className="flex items-center gap-1.5 text-[11px] text-[#047857]">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {mergeResult.isStreamingEstimate
                    ? `Streaming SMF Type ${mergeResult.parsed.format} ready (${mergeResult.parsed.trackCount} tracks${mutedSlotCount > 0 ? `, ${mutedSlotCount} muted` : ''})`
                    : `Binary SMF Type ${mergeResult.parsed.format} verified (${mergeResult.parsed.trackCount} tracks${mutedSlotCount > 0 ? `, ${mutedSlotCount} muted` : ''})`}
                </span>
              </div>
              {options.masterCut?.enabled && (
                <div className="font-mono text-[11px] text-[#1D4ED8] tabular-nums">
                  {options.masterCut.operation === 'keep'
                    ? `Cut Active: Keep ${formatClockTime(options.masterCut.startSec)}–${formatClockTime(options.masterCut.endSec ?? mergeResult.parsed.durationSeconds)}`
                    : `Cut Active: Removed ${formatClockTime(options.masterCut.startSec)}–${formatClockTime(options.masterCut.endSec ?? mergeResult.parsed.durationSeconds)}`}
                </div>
              )}
              {((options.masterLoopCount ?? 1) > 1 ||
                (options.masterLoopEndSec !== undefined && options.masterLoopEndSec !== null)) && (
                <div className="font-mono text-[11px] text-[#1D4ED8] tabular-nums">
                  {options.masterLoopEndSec !== undefined && options.masterLoopEndSec !== null
                    ? `Loop Active: Until ${formatClockTime(options.masterLoopEndSec)}`
                    : `Loop Active: ${options.masterLoopCount}x`}
                  {options.masterLoopTracks !== undefined &&
                  options.masterLoopTracks !== null &&
                  options.masterLoopTracks >= 1
                    ? ` (First ${options.masterLoopTracks} tracks)`
                    : ' (All tracks)'}
                </div>
              )}
            </div>
          )}

          {exportProgress && (
            <div className="space-y-1.5 rounded border border-[#DFE3EA] bg-[#F8FAFC] p-2.5">
              <div className="flex items-center justify-between gap-2 text-[11px] font-mono text-[#111827] tabular-nums">
                <span className="truncate">{exportProgress.stageLabel}</span>
                <span>{Math.round(exportProgress.fraction * 100)}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded bg-[#E5E7EB]">
                <div
                  className="h-full bg-[#1D4ED8] transition-[width] duration-150"
                  style={{ width: `${Math.round(exportProgress.fraction * 100)}%` }}
                />
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px] text-[#6B7280] font-mono tabular-nums">
                <span>{exportProgress.processedEvents.toLocaleString()} events</span>
                <button
                  type="button"
                  onClick={onCancelExport}
                  className="inline-flex items-center gap-0.5 text-red-700 hover:underline font-sans"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                  <span>Cancel</span>
                </button>
              </div>
            </div>
          )}

          <button
            type="button"
            onClick={onDownload}
            disabled={!canDownload || exportProgress !== null}
            className="inline-flex h-10 w-full items-center justify-center gap-2 rounded-md bg-[#1D4ED8] px-4 text-sm font-medium text-white transition-colors hover:bg-[#1E40AF] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1D4ED8] disabled:cursor-not-allowed disabled:bg-[#E5E7EB] disabled:text-[#6B7280]"
          >
            <Download className="h-4 w-4" aria-hidden="true" />
            <span>{exportProgress ? 'Merging Stream...' : 'Merge & Download MIDI'}</span>
          </button>
        </div>
      </div>
    </aside>
  );
});
