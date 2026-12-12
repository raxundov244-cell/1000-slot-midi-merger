import { memo, useEffect, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, FileAudio, Upload, X } from 'lucide-react';
import { DEMO_PRESETS } from '../midi/demoTracks';
import { MergeMode, MidiSlotConfig, SlotChannelOverride } from '../midi/types';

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
  onLoadFiles: (slotIndex: number, files: FileList | File[]) => void;
  onLoadPreset: (slotIndex: number, presetId: string) => void;
  onUpdate: (slotIndex: number, patch: Partial<MidiSlotConfig>) => void;
  onClear: (slotIndex: number) => void;
  onMove: (slotIndex: number, direction: -1 | 1) => void;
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
  onLoadFiles,
  onLoadPreset,
  onUpdate,
  onClear,
  onMove,
}: SlotCardProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [isDragging, setIsDragging] = useState(false);

  const padLen = totalSlots >= 1000 ? 3 : 2;
  const slotLabel = String(slot.id).padStart(padLen, '0');
  const accentColor = SLOT_ACCENT_HEX[index % SLOT_ACCENT_HEX.length];
  const isEffectivelyActive =
    slot.parsed !== null && slot.enabled && (anySoloActive ? slot.solo : !slot.muted);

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
    ctx.fillStyle = isEffectivelyActive ? accentColor : '#9CA3AF';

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
      return;
    }

    if (notes.length === 0 || durationTicks <= 0) return;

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
  }, [slot.parsed, isEffectivelyActive, accentColor]);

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
            : isEffectivelyActive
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
                  style={{ color: isEffectivelyActive ? accentColor : '#6B7280' }}
                >
                  {slotLabel}
                </span>
              </label>

              <FileAudio className="h-3.5 w-3.5 text-[#6B7280] shrink-0" aria-hidden="true" />
              <span
                title={slot.fileName ?? undefined}
                className={`truncate text-sm font-medium ${
                  isEffectivelyActive ? 'text-[#111827]' : 'text-[#6B7280] line-through'
                }`}
              >
                {slot.fileName}
              </span>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                aria-pressed={slot.muted}
                aria-label={`Mute Slot ${slotLabel}`}
                onClick={() => onUpdate(index, { muted: !slot.muted })}
                className={`h-8 w-8 rounded border text-xs font-mono font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-[#1D4ED8] ${
                  slot.muted
                    ? 'border-amber-600 bg-amber-50 text-amber-800'
                    : 'border-[#D1D5DB] bg-white text-[#4B5563] hover:bg-[#F3F4F6]'
                }`}
              >
                M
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
                {mergeMode === 'chain' ? 'Start Order' : 'Offset (beats)'}
              </label>
              {mergeMode === 'chain' ? (
                <div className="flex h-8 items-center rounded border border-[#E5E7EB] bg-[#F3F4F6] px-2 font-mono text-xs text-[#6B7280] tabular-nums">
                  Chained
                </div>
              ) : (
                <input
                  id={`slot-${slot.id}-offset`}
                  type="number"
                  min={0}
                  max={256}
                  step={0.5}
                  value={slot.offsetBeats}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    onUpdate(index, { offsetBeats: Number.isFinite(val) ? Math.max(0, val) : 0 });
                  }}
                  className="h-8 w-full rounded border border-[#D1D5DB] bg-[#F9FAFB] px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                />
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
});
