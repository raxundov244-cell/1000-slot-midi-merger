import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, FileAudio, Repeat, Scissors, Upload, Volume2, VolumeX, X } from 'lucide-react';
import { DEMO_PRESETS } from '../midi/demoTracks';
import { buildCumTempoSeconds, tickToSecondsFast } from '../midi/parser';
import { formatClockTime, parseClockTime } from '../midi/timecode';
import { MergeMode, MidiSlotConfig, SlotChannelOverride } from '../midi/types';
import { TimecodeInput } from './TimecodeInput';

export const SLOT_ACCENT_HEX = [
  '#2563EB', // 01 Cobalt
  '#0F766E', // 02 Deep Teal
  '#B45309', // 03 Ochre
  '#4338CA', // 04 Indigo
  '#374151', // 05 Slate
  '#0369A1', // 06 Steel Blue
  '#6D28D9', // 07 Muted Violet
  '#047857', // 08 Forest
  '#9A3412', // 09 Rust
  '#475569', // 10 Graphite
];

interface SlotCardProps {
  slot: MidiSlotConfig;
  index: number;
  totalSlots: number;
  mergeMode: MergeMode;
  anySoloActive: boolean;
  activeTrackNumber?: number | null;
  isIncludedInMasterLoop?: boolean;
  isExcludedFromMasterLoop?: boolean;
  onLoadFiles: (slotIndex: number, files: FileList | File[]) => void;
  onLoadPreset: (slotIndex: number, presetId: string) => void;
  onUpdate: (slotIndex: number, patch: Partial<MidiSlotConfig>) => void;
  onClear: (slotIndex: number) => void;
  onMove: (slotIndex: number, direction: -1 | 1) => void;
  onSplit: (slotIndex: number, splitBeat: number) => void;
}

function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(1).padStart(4, '0');
  return `${m}:${s}`;
}

export const SlotCard = memo(function SlotCard({
  slot,
  index,
  totalSlots,
  mergeMode,
  anySoloActive,
  activeTrackNumber = null,
  isIncludedInMasterLoop = false,
  isExcludedFromMasterLoop = false,
  onLoadFiles,
  onLoadPreset,
  onUpdate,
  onClear,
  onMove,
  onSplit,
}: SlotCardProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [cutOpen, setCutOpen] = useState(false);
  const [loopOpen, setLoopOpen] = useState(false);
  const [splitTimeDraft, setSplitTimeDraft] = useState<string>('');

  const needsBeatTempoMap =
    slot.parsed !== null &&
    ((slot.cutStartSec === undefined && slot.cutStartBeats > 0) ||
      (slot.cutEndSec === undefined && slot.cutEndBeats !== null));

  const slotTempoCumSec = useMemo(
    () => (needsBeatTempoMap && slot.parsed ? buildCumTempoSeconds(slot.parsed.ppq, slot.parsed.tempoMap) : null),
    [needsBeatTempoMap, slot.parsed]
  );

  const totalSlotSec = slot.parsed ? Math.max(0.05, slot.parsed.durationSeconds) : 0;

  const effectiveCutStartSec = useMemo(() => {
    if (!slot.parsed) return 0;
    if (slot.cutStartSec !== undefined) {
      return Math.max(0, Math.min(totalSlotSec, slot.cutStartSec));
    }
    if (slot.cutStartBeats > 0 && slotTempoCumSec) {
      const tick = Math.round(slot.cutStartBeats * slot.parsed.ppq);
      return Math.max(0, Math.min(totalSlotSec, tickToSecondsFast(tick, slot.parsed.ppq, slot.parsed.tempoMap, slotTempoCumSec)));
    }
    return 0;
  }, [slot.parsed, slot.cutStartSec, slot.cutStartBeats, slotTempoCumSec, totalSlotSec]);

  const effectiveCutEndSec = useMemo(() => {
    if (!slot.parsed) return 0;
    if (slot.cutEndSec !== undefined) {
      return slot.cutEndSec === null
        ? totalSlotSec
        : Math.max(effectiveCutStartSec, Math.min(totalSlotSec, slot.cutEndSec));
    }
    if (slot.cutEndBeats !== null && slotTempoCumSec) {
      const tick = Math.round(slot.cutEndBeats * slot.parsed.ppq);
      return Math.max(
        effectiveCutStartSec,
        Math.min(totalSlotSec, tickToSecondsFast(tick, slot.parsed.ppq, slot.parsed.tempoMap, slotTempoCumSec))
      );
    }
    return totalSlotSec;
  }, [slot.parsed, slot.cutEndSec, slot.cutEndBeats, slotTempoCumSec, totalSlotSec, effectiveCutStartSec]);

  const effectiveOffsetSec = useMemo(() => {
    if (slot.offsetSec !== undefined) return Math.max(0, slot.offsetSec);
    if (slot.offsetBeats > 0) {
      const bpm = slot.parsed?.initialBpm ?? 120;
      return Math.round(((slot.offsetBeats * 60) / Math.max(20, bpm)) * 100) / 100;
    }
    return 0;
  }, [slot.offsetSec, slot.offsetBeats, slot.parsed]);

  const isSlotTrimmed =
    slot.parsed !== null &&
    (effectiveCutStartSec > 0.005 || effectiveCutEndSec < totalSlotSec - 0.005);

  const singleCycleSec = Math.max(0.05, effectiveCutEndSec - effectiveCutStartSec);
  const slotLoopReps = Math.max(1, Math.floor(slot.loopCount ?? 1));
  const hasLoopEndSec =
    slot.loopEndSec !== undefined && slot.loopEndSec !== null && Number.isFinite(slot.loopEndSec);
  const effectiveLoopEndSec = hasLoopEndSec
    ? Math.max(0.05, slot.loopEndSec!)
    : singleCycleSec * slotLoopReps;
  const effectiveLoopCycles = hasLoopEndSec
    ? Math.max(1, Math.ceil(effectiveLoopEndSec / singleCycleSec))
    : slotLoopReps;
  const isSlotLooped =
    slot.parsed !== null &&
    (slotLoopReps > 1 || (hasLoopEndSec && Math.abs(effectiveLoopEndSec - singleCycleSec) > 0.01));

  const padLen = totalSlots >= 1000 ? 3 : 2;
  const slotLabel = String(slot.id).padStart(padLen, '0');
  const accentColor = SLOT_ACCENT_HEX[index % SLOT_ACCENT_HEX.length];
  const isColorActive = slot.parsed !== null && slot.enabled;
  void anySoloActive;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !slot.parsed) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 320;
    const height = canvas.clientHeight || 28;
    canvas.width = Math.floor(width * dpr);
    canvas.height = Math.floor(height * dpr);
    ctx.scale(dpr, dpr);

    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, 0, width, height);

    const { notes, durationTicks, densityGrid } = slot.parsed;
    ctx.fillStyle = isColorActive ? accentColor : '#9CA3AF';

    if (densityGrid && densityGrid.length > 0) {
      const cols = 256;
      const rows = 64;
      const cellW = Math.max(1.5, width / cols);
      const cellH = Math.max(1.5, (height - 4) / rows);
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const count = densityGrid[r * cols + c];
          if (count === 0) continue;
          ctx.globalAlpha = Math.min(1, 0.35 + (count / 8) * 0.65);
          const x = (c / cols) * width;
          const y = height - 2 - ((r + 1) / rows) * (height - 4);
          ctx.fillRect(x, y, cellW, cellH);
        }
      }
      ctx.globalAlpha = 1;
    } else if (notes.length > 0 && durationTicks > 0) {
      let minPitch = 127;
      let maxPitch = 0;
      for (const n of notes) {
        if (n.pitch < minPitch) minPitch = n.pitch;
        if (n.pitch > maxPitch) maxPitch = n.pitch;
      }
      const pitchSpan = Math.max(12, maxPitch - minPitch + 2);

      const stride = Math.max(1, Math.floor(notes.length / 8000));
      for (let i = 0; i < notes.length; i += stride) {
        const n = notes[i];
        const x = (n.startTick / durationTicks) * width;
        const w = Math.max(2, (n.durationTick / durationTicks) * width);
        const normY = (n.pitch - minPitch) / pitchSpan;
        const y = height - 4 - normY * (height - 8);
        ctx.fillRect(x, y, w, 2.5);
      }
    }

    // Dim trimmed-off prefix/suffix regions when per-slot cut is active
    if (isSlotTrimmed && totalSlotSec > 0) {
      const startX = Math.max(0, Math.min(width, (effectiveCutStartSec / totalSlotSec) * width));
      const endX = Math.max(startX, Math.min(width, (effectiveCutEndSec / totalSlotSec) * width));
      ctx.fillStyle = 'rgba(15, 23, 42, 0.35)';
      if (startX > 0) ctx.fillRect(0, 0, startX, height);
      if (endX < width) ctx.fillRect(endX, 0, width - endX, height);
      ctx.strokeStyle = '#1D4ED8';
      ctx.lineWidth = 1.5;
      if (startX > 0) {
        ctx.beginPath();
        ctx.moveTo(startX, 0);
        ctx.lineTo(startX, height);
        ctx.stroke();
      }
      if (endX < width) {
        ctx.beginPath();
        ctx.moveTo(endX, 0);
        ctx.lineTo(endX, height);
        ctx.stroke();
      }
    }

    // Subtle cycle ticks at bottom of mini preview strip when this slot is looped
    if (isSlotLooped && effectiveLoopCycles > 1) {
      const markerCount = Math.min(effectiveLoopCycles, 24);
      ctx.strokeStyle = 'rgba(29, 78, 216, 0.55)';
      ctx.lineWidth = 1;
      for (let rep = 1; rep < markerCount; rep++) {
        const mx = (rep / markerCount) * width;
        ctx.beginPath();
        ctx.moveTo(mx, height - 6);
        ctx.lineTo(mx, height);
        ctx.stroke();
      }
    }
  }, [
    slot.parsed,
    effectiveCutStartSec,
    effectiveCutEndSec,
    isSlotTrimmed,
    isSlotLooped,
    effectiveLoopCycles,
    totalSlotSec,
    isColorActive,
    accentColor,
  ]);

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      onLoadFiles(index, e.dataTransfer.files);
    }
  };

  const handleChannelChange = (val: string) => {
    const channelOverride: SlotChannelOverride = val === 'original' ? 'original' : Number(val);
    onUpdate(index, { channelOverride });
  };

  return (
    <section
      aria-label={`MIDI Slot ${slotLabel}`}
      data-testid={`midi-slot-${slot.id}`}
      onDragEnter={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragOver={(e) => {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        if (!isDragging) setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={handleDrop}
      className={`slot-optimize rounded-md border transition-colors ${
        isDragging
          ? 'border-[#2563EB] bg-blue-50/40'
          : slot.error
            ? 'border-red-300 bg-white'
            : isIncludedInMasterLoop
              ? 'border-[#93C5FD] bg-white'
              : isColorActive
                ? 'border-[#CBD5E1] bg-white'
                : 'border-[#DFE3EA] bg-white'
      }`}
    >
      <input
        ref={inputRef}
        type="file"
        accept=".mid,.midi,audio/midi,audio/x-midi"
        multiple
        aria-label={`Upload MIDI file for Slot ${slotLabel}`}
        className="sr-only"
        onChange={(e) => {
          if (e.target.files && e.target.files.length > 0) {
            const files = Array.from(e.target.files);
            e.target.value = '';
            onLoadFiles(index, files);
          }
        }}
      />

      {!slot.parsed ? (
        <div className="px-3.5 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="w-7 font-mono text-xs font-semibold text-[#4B5563] tabular-nums shrink-0">
                {slotLabel}
              </span>
              <span className="text-xs text-[#6B7280] truncate">
                Drop .mid file
              </span>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <select
                aria-label={`Load preset into Slot ${slotLabel}`}
                defaultValue=""
                onChange={(e) => {
                  if (e.target.value) {
                    onLoadPreset(index, e.target.value);
                    e.target.value = '';
                  }
                }}
                className="h-8 w-28 rounded border border-[#D1D5DB] bg-[#F9FAFB] px-2 text-xs font-medium text-[#374151] hover:border-[#9CA3AF] focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
              >
                <option value="" disabled>
                  Preset...
                </option>
                {DEMO_PRESETS.map((preset) => (
                  <option key={preset.id} value={preset.id}>
                    {preset.label}
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                className="inline-flex h-8 items-center gap-1.5 rounded border border-[#D1D5DB] bg-white px-2.5 text-xs font-medium text-[#111827] hover:bg-[#F3F4F6] focus-visible:outline-2 focus-visible:outline-[#1D4ED8] whitespace-nowrap"
              >
                <Upload className="h-3.5 w-3.5 text-[#4B5563]" aria-hidden="true" />
                <span>Browse</span>
              </button>
            </div>
          </div>

          {slot.scanProgress !== null && slot.scanProgress !== undefined && (
            <div className="mt-2.5 space-y-1">
              <div className="flex items-center justify-between text-[11px] font-mono text-[#374151] tabular-nums">
                <span>Scanning stream...</span>
                <span>{Math.round(slot.scanProgress * 100)}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded bg-[#E5E7EB]">
                <div
                  className="h-full bg-[#1D4ED8] transition-[width] duration-150"
                  style={{ width: `${Math.round(slot.scanProgress * 100)}%` }}
                />
              </div>
            </div>
          )}

          {slot.error && (
            <div
              role="alert"
              className="mt-2.5 flex items-center justify-between gap-2 rounded border border-red-200 bg-red-50 px-2.5 py-1.5 text-xs text-red-800"
            >
              <span>{slot.error}</span>
              <button
                type="button"
                onClick={() => onUpdate(index, { error: null })}
                aria-label={`Dismiss error for Slot ${slotLabel}`}
                className="font-medium underline hover:no-underline shrink-0"
              >
                Dismiss
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="p-3.5 space-y-2.5">
          {/* Header Row */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0 flex-1 basis-40">
              <label className="inline-flex items-center gap-2 cursor-pointer shrink-0">
                <input
                  type="checkbox"
                  checked={slot.enabled}
                  onChange={(e) => onUpdate(index, { enabled: e.target.checked })}
                  aria-label={`Include Slot ${slotLabel} in merge`}
                  className="h-4 w-4 rounded border-[#9CA3AF] text-[#1D4ED8] focus:ring-[#1D4ED8]"
                />
                <span
                  className="font-mono text-xs font-semibold tabular-nums"
                  style={{ color: isColorActive ? accentColor : '#6B7280' }}
                >
                  {slotLabel}
                </span>
              </label>

              <FileAudio className="h-3.5 w-3.5 text-[#6B7280] shrink-0" aria-hidden="true" />
              <span
                title={slot.fileName ?? undefined}
                className={`truncate text-sm font-medium ${
                  isColorActive
                    ? 'text-[#111827]'
                    : 'text-[#6B7280] line-through'
                }`}
              >
                {slot.fileName}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1">
              <button
                type="button"
                aria-pressed={slot.muted}
                aria-label={`Mute the MIDI in Slot ${slotLabel}`}
                title={slot.muted ? 'MIDI is muted — click to unmute this slot' : 'Mute the MIDI in this slot only'}
                onClick={() => onUpdate(index, { muted: !slot.muted })}
                className={`inline-flex h-8 items-center gap-1 rounded border px-2 text-xs font-medium transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-[#1D4ED8] ${
                  slot.muted
                    ? 'border-amber-600 bg-amber-50 text-amber-800'
                    : 'border-[#D1D5DB] bg-white text-[#374151] hover:bg-[#F3F4F6]'
                }`}
              >
                {slot.muted ? (
                  <VolumeX className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <Volume2 className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" aria-hidden="true" />
                )}
                <span>Mute the MIDI</span>
              </button>
              <button
                type="button"
                aria-pressed={slot.solo}
                aria-label={`Solo Slot ${slotLabel}`}
                onClick={() => onUpdate(index, { solo: !slot.solo })}
                className={`h-8 w-8 rounded border text-xs font-mono font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-[#1D4ED8] ${
                  slot.solo
                    ? 'border-[#1D4ED8] bg-blue-50 text-[#1D4ED8]'
                    : 'border-[#D1D5DB] bg-white text-[#4B5563] hover:bg-[#F3F4F6]'
                }`}
              >
                S
              </button>
              <button
                type="button"
                disabled={index === 0}
                aria-label={`Move Slot ${slotLabel} up`}
                onClick={() => onMove(index, -1)}
                className="inline-flex h-8 w-8 items-center justify-center rounded border border-[#D1D5DB] bg-white text-[#4B5563] hover:bg-[#F3F4F6] disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                disabled={index === totalSlots - 1}
                aria-label={`Move Slot ${slotLabel} down`}
                onClick={() => onMove(index, 1)}
                className="inline-flex h-8 w-8 items-center justify-center rounded border border-[#D1D5DB] bg-white text-[#4B5563] hover:bg-[#F3F4F6] disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-pressed={cutOpen || isSlotTrimmed}
                aria-label={`Cut or split Slot ${slotLabel}`}
                onClick={() => {
                  const nextOpen = !cutOpen;
                  setCutOpen(nextOpen);
                  if (nextOpen && splitTimeDraft === '') {
                    const mid = (effectiveCutStartSec + effectiveCutEndSec) / 2;
                    setSplitTimeDraft(formatClockTime(mid));
                  }
                }}
                className={`inline-flex h-8 items-center gap-1 rounded border px-2 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-[#1D4ED8] ${
                  cutOpen || isSlotTrimmed
                    ? 'border-[#1D4ED8] bg-blue-50 text-[#1D4ED8]'
                    : 'border-[#D1D5DB] bg-white text-[#374151] hover:bg-[#F3F4F6]'
                }`}
              >
                <Scissors className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Cut</span>
              </button>
              <button
                type="button"
                aria-pressed={loopOpen || isSlotLooped}
                aria-label={`Loop Slot ${slotLabel}`}
                onClick={() => setLoopOpen((v) => !v)}
                className={`inline-flex h-8 items-center gap-1 rounded border px-2 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-[#1D4ED8] ${
                  loopOpen || isSlotLooped
                    ? 'border-[#1D4ED8] bg-blue-50 text-[#1D4ED8]'
                    : 'border-[#D1D5DB] bg-white text-[#374151] hover:bg-[#F3F4F6]'
                }`}
              >
                <Repeat className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {hasLoopEndSec
                    ? `Loop ${formatClockTime(effectiveLoopEndSec)}`
                    : slotLoopReps > 1
                      ? `Loop ${slotLoopReps}x`
                      : 'Loop'}
                </span>
              </button>
              <button
                type="button"
                aria-label={`Replace file in Slot ${slotLabel}`}
                onClick={() => inputRef.current?.click()}
                className="inline-flex h-8 items-center justify-center rounded border border-[#D1D5DB] bg-white px-2 text-xs font-medium text-[#374151] hover:bg-[#F3F4F6]"
              >
                Replace
              </button>
              <button
                type="button"
                aria-label={`Clear Slot ${slotLabel}`}
                onClick={() => onClear(index)}
                className="inline-flex h-8 w-8 items-center justify-center rounded border border-[#D1D5DB] bg-white text-[#4B5563] hover:border-red-300 hover:bg-red-50 hover:text-red-700"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Unboxed Tabular Metadata */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-xs text-[#4B5563] tabular-nums">
            {slot.muted && (
              <>
                <span className="font-semibold text-amber-800">
                  Muted
                </span>
                <span aria-hidden="true">·</span>
              </>
            )}
            {activeTrackNumber !== null && (
              <>
                <span className="font-semibold text-[#111827]">
                  Track {activeTrackNumber}
                </span>
                <span aria-hidden="true">·</span>
              </>
            )}
            <span>{slot.parsed.trackCount} trk</span>
            <span aria-hidden="true">·</span>
            <span>{slot.parsed.noteCount.toLocaleString()} notes</span>
            <span aria-hidden="true">·</span>
            <span>{slot.parsed.initialBpm} BPM</span>
            <span aria-hidden="true">·</span>
            <span>{formatDuration(slot.parsed.durationSeconds)}</span>
            <span aria-hidden="true">·</span>
            <span>{slot.parsed.ppq} PPQ</span>
            <span aria-hidden="true">·</span>
            <span>
              Ch{' '}
              {slot.parsed.channelsUsed.length > 0
                ? slot.parsed.channelsUsed.map((c) => c + 1).join(',')
                : '—'}
            </span>
            {isSlotTrimmed && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[#1D4ED8] font-medium">
                  Cut {formatClockTime(effectiveCutStartSec)}–{formatClockTime(effectiveCutEndSec)}
                </span>
              </>
            )}
            {isSlotLooped && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[#1D4ED8] font-medium">
                  {hasLoopEndSec
                    ? `Loop to ${formatClockTime(effectiveLoopEndSec)}`
                    : `Loop ${slotLoopReps}x (${formatClockTime(effectiveLoopEndSec)})`}
                </span>
              </>
            )}
            {isIncludedInMasterLoop && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[#1D4ED8] font-medium">Seq Loop</span>
              </>
            )}
            {isExcludedFromMasterLoop && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[#6B7280]">1x Only</span>
              </>
            )}
            {slot.parsed.isStreaming && (
              <>
                <span aria-hidden="true">·</span>
                <span>Streaming</span>
              </>
            )}
          </div>

          {/* Mini Piano Roll Strip */}
          <div className="overflow-hidden rounded border border-[#E5E7EB]">
            <canvas
              ref={canvasRef}
              aria-label={`Note pattern preview for Slot ${slotLabel}`}
              className="block h-7 w-full"
            />
          </div>

          {/* Parameter Controls Row */}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div>
              <label
                htmlFor={`slot-${slot.id}-channel`}
                className="block text-[11px] font-medium text-[#4B5563] mb-1"
              >
                Channel
              </label>
              <select
                id={`slot-${slot.id}-channel`}
                value={slot.channelOverride === 'original' ? 'original' : String(slot.channelOverride)}
                onChange={(e) => handleChannelChange(e.target.value)}
                className="h-8 w-full rounded border border-[#D1D5DB] bg-[#F9FAFB] px-2 font-mono text-xs text-[#111827] focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
              >
                <option value="original">Original</option>
                {Array.from({ length: 16 }, (_, ch) => (
                  <option key={ch} value={String(ch)}>
                    Ch {ch + 1}{ch === 9 ? ' (Drums)' : ''}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor={`slot-${slot.id}-transpose`}
                className="block text-[11px] font-medium text-[#4B5563] mb-1"
              >
                Transpose
              </label>
              <select
                id={`slot-${slot.id}-transpose`}
                value={slot.transpose}
                onChange={(e) => onUpdate(index, { transpose: Number(e.target.value) })}
                className="h-8 w-full rounded border border-[#D1D5DB] bg-[#F9FAFB] px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
              >
                {Array.from({ length: 49 }, (_, idx) => idx - 24).map((st) => (
                  <option key={st} value={st}>
                    {st > 0 ? `+${st} st` : `${st} st`}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor={`slot-${slot.id}-velocity`}
                className="block text-[11px] font-medium text-[#4B5563] mb-1"
              >
                Velocity
              </label>
              <select
                id={`slot-${slot.id}-velocity`}
                value={String(slot.velocityScale)}
                onChange={(e) => onUpdate(index, { velocityScale: Number(e.target.value) })}
                className="h-8 w-full rounded border border-[#D1D5DB] bg-[#F9FAFB] px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
              >
                {[0.25, 0.5, 0.75, 0.9, 1, 1.15, 1.25, 1.5, 1.75, 2].map((scale) => (
                  <option key={scale} value={String(scale)}>
                    {Math.round(scale * 100)}%
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label
                htmlFor={`slot-${slot.id}-offset`}
                className="block text-[11px] font-medium text-[#4B5563] mb-1"
              >
                {mergeMode === 'chain' ? 'Start Order' : 'Start At'}
              </label>
              {mergeMode === 'chain' ? (
                <div className="flex h-8 items-center rounded border border-[#E5E7EB] bg-[#F3F4F6] px-2 font-mono text-xs text-[#6B7280] tabular-nums">
                  Chained
                </div>
              ) : (
                <TimecodeInput
                  id={`slot-${slot.id}-offset`}
                  value={effectiveOffsetSec}
                  minSec={0}
                  onCommit={(sec) => onUpdate(index, { offsetSec: sec })}
                  placeholder="0:00"
                  ariaLabel={`Start time for Slot ${slotLabel}`}
                  className="h-8 w-full rounded border border-[#D1D5DB] bg-[#F9FAFB] px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                />
              )}
            </div>
          </div>

          {(cutOpen || isSlotTrimmed) && (
            <div className="rounded border border-[#DFE3EA] bg-[#F8FAFC] p-2.5 space-y-2">
              <div className="grid grid-cols-12 gap-2 items-end">
                <div className="col-span-6 sm:col-span-3">
                  <label
                    htmlFor={`slot-${slot.id}-cut-start`}
                    className="block text-[11px] font-medium text-[#4B5563] mb-1"
                  >
                    Cut Start
                  </label>
                  <TimecodeInput
                    id={`slot-${slot.id}-cut-start`}
                    value={effectiveCutStartSec}
                    minSec={0}
                    maxSec={Math.max(0, effectiveCutEndSec - 0.05)}
                    onCommit={(sec) => onUpdate(index, { cutStartSec: sec })}
                    placeholder="0:00"
                    ariaLabel={`Cut start time for Slot ${slotLabel}`}
                    className="h-8 w-full rounded border border-[#D1D5DB] bg-white px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                  />
                </div>

                <div className="col-span-6 sm:col-span-3">
                  <label
                    htmlFor={`slot-${slot.id}-cut-end`}
                    className="block text-[11px] font-medium text-[#4B5563] mb-1"
                  >
                    Cut End
                  </label>
                  <TimecodeInput
                    id={`slot-${slot.id}-cut-end`}
                    value={effectiveCutEndSec}
                    minSec={Math.min(totalSlotSec, effectiveCutStartSec + 0.05)}
                    maxSec={totalSlotSec}
                    onCommit={(sec) => {
                      if (sec >= totalSlotSec - 0.01) {
                        onUpdate(index, { cutEndSec: null, cutEndBeats: null });
                      } else {
                        onUpdate(index, { cutEndSec: sec });
                      }
                    }}
                    placeholder="10:55"
                    ariaLabel={`Cut end time for Slot ${slotLabel}`}
                    className="h-8 w-full rounded border border-[#D1D5DB] bg-white px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                  />
                </div>

                <div className="col-span-8 sm:col-span-4">
                  <label
                    htmlFor={`slot-${slot.id}-split-at`}
                    className="block text-[11px] font-medium text-[#4B5563] mb-1"
                  >
                    Split at
                  </label>
                  <div className="flex gap-1">
                    <input
                      id={`slot-${slot.id}-split-at`}
                      type="text"
                      inputMode="decimal"
                      placeholder="8:18"
                      title="Enter time as M:SS, MM:SS, H:MM:SS, or seconds (e.g. 8:18)"
                      value={
                        splitTimeDraft !== ''
                          ? splitTimeDraft
                          : formatClockTime((effectiveCutStartSec + effectiveCutEndSec) / 2)
                      }
                      onChange={(e) => setSplitTimeDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          const parsedSec =
                            parseClockTime(splitTimeDraft) ??
                            (effectiveCutStartSec + effectiveCutEndSec) / 2;
                          onSplit(index, parsedSec);
                        }
                      }}
                      className="h-8 w-full min-w-[4.25rem] rounded border border-[#D1D5DB] bg-white px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                    />
                    <button
                      type="button"
                      aria-label={`Split Slot ${slotLabel} at time`}
                      onClick={() => {
                        const raw =
                          splitTimeDraft !== ''
                            ? parseClockTime(splitTimeDraft)
                            : (effectiveCutStartSec + effectiveCutEndSec) / 2;
                        if (raw !== null) {
                          onSplit(index, raw);
                        }
                      }}
                      className="h-8 shrink-0 rounded border border-[#1D4ED8] bg-[#1D4ED8] px-2.5 text-xs font-medium text-white hover:bg-[#1E40AF]"
                    >
                      Split
                    </button>
                  </div>
                </div>

                <div className="col-span-4 sm:col-span-2 flex justify-end">
                  <button
                    type="button"
                    disabled={!isSlotTrimmed}
                    aria-label={`Reset cut for Slot ${slotLabel}`}
                    onClick={() => {
                      onUpdate(index, {
                        cutStartBeats: 0,
                        cutEndBeats: null,
                        cutStartSec: undefined,
                        cutEndSec: undefined,
                      });
                    }}
                    className="h-8 w-full rounded border border-[#D1D5DB] bg-white px-2 text-xs font-medium text-[#374151] hover:bg-[#F3F4F6] disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    Reset
                  </button>
                </div>
              </div>
            </div>
          )}

          {(loopOpen || isSlotLooped) && (
            <div
              role="region"
              aria-label={`Loop Controls for Slot ${slotLabel}`}
              className="rounded border border-[#BFDBFE] bg-[#F8FAFC] p-2.5 space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1" role="group" aria-label={`Loop multiplier presets for Slot ${slotLabel}`}>
                  <span className="mr-1 text-[11px] font-medium text-[#374151]">Loop</span>
                  {[1, 2, 4, 8, 16, 24].map((mult) => {
                    const isSelected = !hasLoopEndSec && slotLoopReps === mult;
                    return (
                      <button
                        key={mult}
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() =>
                          onUpdate(index, {
                            loopCount: mult,
                            loopEndSec: null,
                          })
                        }
                        className={`h-7 min-w-[2.1rem] rounded border px-2 font-mono text-xs font-medium transition-colors tabular-nums ${
                          isSelected
                            ? 'border-[#1D4ED8] bg-[#1D4ED8] text-white'
                            : 'border-[#D1D5DB] bg-white text-[#374151] hover:bg-[#F3F4F6]'
                        }`}
                      >
                        {mult}x
                      </button>
                    );
                  })}
                </div>

                <div className="flex items-center gap-1.5">
                  <label
                    htmlFor={`slot-${slot.id}-loop-times`}
                    className="text-[11px] font-medium text-[#4B5563]"
                  >
                    Times
                  </label>
                  <input
                    id={`slot-${slot.id}-loop-times`}
                    type="number"
                    min={1}
                    max={1000}
                    step={1}
                    value={slotLoopReps}
                    aria-label={`Custom loop times for Slot ${slotLabel}`}
                    onChange={(e) => {
                      const v = Math.floor(Number(e.target.value));
                      if (Number.isFinite(v) && v >= 1) {
                        onUpdate(index, {
                          loopCount: Math.min(1000, v),
                          loopEndSec: null,
                        });
                      }
                    }}
                    className="h-7 w-16 rounded border border-[#D1D5DB] bg-white px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                  />
                </div>
              </div>

              <div className="grid grid-cols-12 gap-2 items-end">
                <div className="col-span-6 sm:col-span-3">
                  <label
                    htmlFor={`slot-${slot.id}-loop-from`}
                    className="block text-[11px] font-medium text-[#4B5563] mb-1"
                  >
                    Loop From
                  </label>
                  <TimecodeInput
                    id={`slot-${slot.id}-loop-from`}
                    value={effectiveCutStartSec}
                    minSec={0}
                    maxSec={Math.max(0, effectiveCutEndSec - 0.05)}
                    onCommit={(sec) => onUpdate(index, { cutStartSec: sec })}
                    placeholder="0:00"
                    ariaLabel={`Loop section start time for Slot ${slotLabel}`}
                    className="h-8 w-full rounded border border-[#D1D5DB] bg-white px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                  />
                </div>

                <div className="col-span-6 sm:col-span-3">
                  <label
                    htmlFor={`slot-${slot.id}-loop-until`}
                    className="block text-[11px] font-medium text-[#4B5563] mb-1"
                  >
                    Cycle End
                  </label>
                  <TimecodeInput
                    id={`slot-${slot.id}-loop-until`}
                    value={effectiveCutEndSec}
                    minSec={Math.min(totalSlotSec, effectiveCutStartSec + 0.05)}
                    maxSec={totalSlotSec}
                    onCommit={(sec) => {
                      if (sec >= totalSlotSec - 0.01) {
                        onUpdate(index, { cutEndSec: null, cutEndBeats: null });
                      } else {
                        onUpdate(index, { cutEndSec: sec });
                      }
                    }}
                    placeholder="0:16"
                    ariaLabel={`Loop cycle end time for Slot ${slotLabel}`}
                    className="h-8 w-full rounded border border-[#D1D5DB] bg-white px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                  />
                </div>

                <div className="col-span-7 sm:col-span-4">
                  <label
                    htmlFor={`slot-${slot.id}-loop-end-at`}
                    className="block text-[11px] font-medium text-[#4B5563] mb-1"
                  >
                    End At (Slot Only)
                  </label>
                  <TimecodeInput
                    id={`slot-${slot.id}-loop-end-at`}
                    value={effectiveLoopEndSec}
                    minSec={0.1}
                    onCommit={(sec) => {
                      const reps = Math.max(1, Math.ceil(sec / singleCycleSec));
                      onUpdate(index, {
                        loopEndSec: sec,
                        loopCount: Math.min(1000, reps),
                      });
                    }}
                    placeholder="8:18"
                    ariaLabel={`Exact clock time where Slot ${slotLabel} loop ends`}
                    className="h-8 w-full rounded border border-[#D1D5DB] bg-white px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                  />
                </div>

                <div className="col-span-5 sm:col-span-2 flex justify-end">
                  <button
                    type="button"
                    disabled={!isSlotLooped}
                    aria-label={`Reset loop for Slot ${slotLabel}`}
                    onClick={() =>
                      onUpdate(index, {
                        loopCount: 1,
                        loopEndSec: null,
                      })
                    }
                    className="h-8 w-full rounded border border-[#D1D5DB] bg-white px-2 text-xs font-medium text-[#374151] hover:bg-[#F3F4F6] disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    Reset
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
});
