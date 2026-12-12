import { useEffect, useRef } from 'react';
import { Pause, Play, Repeat, Square, Volume2 } from 'lucide-react';
import { MergeResult } from '../midi/types';
import { SLOT_ACCENT_HEX } from './SlotCard';

interface MergedTimelineProps {
  mergeResult: MergeResult | null;
  isPlaying: boolean;
  currentTime: number;
  loop: boolean;
  volume: number;
  onTogglePlay: () => void;
  onStop: () => void;
  onSeek: (seconds: number) => void;
  onToggleLoop: () => void;
  onVolumeChange: (vol: number) => void;
  onLoadDemoKit: () => void;
}

function formatTimecode(sec: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

export function MergedTimeline({
  mergeResult,
  isPlaying,
  currentTime,
  loop,
  volume,
  onTogglePlay,
  onStop,
  onSeek,
  onToggleLoop,
  onVolumeChange,
  onLoadDemoKit,
}: MergedTimelineProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bgCacheRef = useRef<{
    canvas: HTMLCanvasElement;
    width: number;
    height: number;
    dpr: number;
    mergeResult: MergeResult | null;
  } | null>(null);

  const totalDuration = mergeResult?.parsed.durationSeconds ?? 0;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvas.clientWidth || 720;
    const height = canvas.clientHeight || 196;
    const targetW = Math.floor(width * dpr);
    const targetH = Math.floor(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const cached = bgCacheRef.current;
    const needsRebuild =
      !cached ||
      cached.mergeResult !== mergeResult ||
      cached.width !== width ||
      cached.height !== height ||
      cached.dpr !== dpr;

    if (needsRebuild) {
      const bg = cached?.canvas ?? document.createElement('canvas');
      bg.width = targetW;
      bg.height = targetH;
      const bgCtx = bg.getContext('2d');
      if (bgCtx) {
        bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        bgCtx.fillStyle = '#F8FAFC';
        bgCtx.fillRect(0, 0, width, height);

        if (mergeResult && mergeResult.parsed.noteCount > 0) {
          const { parsed, targetPpq } = mergeResult;
          const totalTicks = Math.max(targetPpq * 4, parsed.durationTicks);

          const beatTicks = targetPpq;
          const totalBeats = Math.ceil(totalTicks / beatTicks);
          const stepBeats = totalBeats > 64 ? 4 : totalBeats > 32 ? 2 : 1;

          for (let b = 0; b <= totalBeats; b += stepBeats) {
            const x = ((b * beatTicks) / totalTicks) * width;
            const isBar = b % 4 === 0;
            bgCtx.strokeStyle = isBar ? '#CBD5E1' : '#E2E8F0';
            bgCtx.lineWidth = isBar ? 1 : 0.75;
            bgCtx.beginPath();
            bgCtx.moveTo(x, 0);
            bgCtx.lineTo(x, height);
            bgCtx.stroke();

            if (isBar && b > 0 && x < width - 24) {
              bgCtx.fillStyle = '#64748B';
              bgCtx.font = '10px "JetBrains Mono", monospace';
              bgCtx.fillText(`${b / 4 + 1}`, x + 3, 11);
            }
          }

          let minPitch = 127;
          let maxPitch = 0;
          for (const n of parsed.notes) {
            if (n.pitch < minPitch) minPitch = n.pitch;
            if (n.pitch > maxPitch) maxPitch = n.pitch;
          }
          const padMin = Math.max(0, minPitch - 2);
          const padMax = Math.min(127, maxPitch + 2);
          const pitchRange = Math.max(16, padMax - padMin);

          const noteHeight = Math.max(3, Math.min(7, (height - 20) / pitchRange));
          const stride = Math.max(1, Math.floor(parsed.notes.length / 20000));
          for (let i = 0; i < parsed.notes.length; i += stride) {
            const n = parsed.notes[i];
            const x = (n.startTick / totalTicks) * width;
            const w = Math.max(2.5, (n.durationTick / totalTicks) * width);
            const normY = (n.pitch - padMin) / pitchRange;
            const y = height - 8 - normY * (height - 24) - noteHeight / 2;

            const colorIdx =
              parsed.format === 1 && n.trackIndex > 0
                ? (n.trackIndex - 1) % SLOT_ACCENT_HEX.length
                : n.channel % SLOT_ACCENT_HEX.length;

            bgCtx.fillStyle = SLOT_ACCENT_HEX[colorIdx];
            bgCtx.globalAlpha = 0.35 + (n.velocity / 127) * 0.65;
            bgCtx.fillRect(x, y, w, noteHeight);
          }
          bgCtx.globalAlpha = 1;
        }
      }
      bgCacheRef.current = { canvas: bg, width, height, dpr, mergeResult };
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (bgCacheRef.current) {
      ctx.drawImage(bgCacheRef.current.canvas, 0, 0);
    }

    if (mergeResult && mergeResult.parsed.noteCount > 0 && totalDuration > 0) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const progress = Math.max(0, Math.min(1, currentTime / totalDuration));
      const playX = progress * width;
      ctx.strokeStyle = '#1D4ED8';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(playX, 0);
      ctx.lineTo(playX, height);
      ctx.stroke();

      ctx.fillStyle = '#1D4ED8';
      ctx.fillRect(playX - 3, 0, 6, 5);
    }
  }, [mergeResult, currentTime, totalDuration]);

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!mergeResult || totalDuration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    onSeek(ratio * totalDuration);
  };

  return (
    <section
      id="timeline"
      aria-label="Merged Timeline and Playback"
      className="rounded-md border border-[#DFE3EA] bg-white"
    >
      {/* Transport Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#DFE3EA] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onTogglePlay}
            disabled={!mergeResult || mergeResult.parsed.noteCount === 0}
            aria-label={isPlaying ? 'Pause preview' : 'Play preview'}
            className="inline-flex h-9 items-center gap-1.5 rounded border border-[#1D4ED8] bg-[#1D4ED8] px-3.5 text-xs font-medium text-white transition-colors hover:bg-[#1E40AF] disabled:border-[#E5E7EB] disabled:bg-[#F3F4F6] disabled:text-[#9CA3AF] disabled:cursor-not-allowed whitespace-nowrap"
          >
            {isPlaying ? (
              <>
                <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Pause</span>
              </>
            ) : (
              <>
                <Play className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Play</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={onStop}
            disabled={!mergeResult}
            aria-label="Stop preview"
            className="inline-flex h-9 items-center gap-1.5 rounded border border-[#D1D5DB] bg-white px-3 text-xs font-medium text-[#374151] hover:bg-[#F3F4F6] disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
          >
            <Square className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Stop</span>
          </button>

          <button
            type="button"
            aria-pressed={loop}
            onClick={onToggleLoop}
            aria-label="Loop playback"
            className={`inline-flex h-9 items-center gap-1.5 rounded border px-3 text-xs font-medium transition-colors whitespace-nowrap ${
              loop
                ? 'border-[#1D4ED8] bg-blue-50 text-[#1D4ED8]'
                : 'border-[#D1D5DB] bg-white text-[#4B5563] hover:bg-[#F3F4F6]'
            }`}
          >
            <Repeat className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Loop</span>
          </button>

          <div
            className="ml-2 font-mono text-xs font-medium text-[#111827] tabular-nums whitespace-nowrap"
            aria-label="Playback timecode"
          >
            {formatTimecode(currentTime)} <span className="text-[#9CA3AF]">/</span>{' '}
            {formatTimecode(totalDuration)}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Volume2 className="h-4 w-4 text-[#6B7280]" aria-hidden="true" />
          <label htmlFor="master-volume" className="sr-only">
            Preview volume
          </label>
          <input
            id="master-volume"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={volume}
            onChange={(e) => onVolumeChange(Number(e.target.value))}
            className="h-1.5 w-24 cursor-pointer accent-[#1D4ED8]"
          />
        </div>
      </div>

      {/* Merged Piano Roll Canvas */}
      <div className="relative p-3">
        <div className="relative overflow-hidden rounded border border-[#E5E7EB]">
          <canvas
            ref={canvasRef}
            data-testid="merged-timeline-canvas"
            onClick={handleCanvasClick}
            aria-label="Merged MIDI piano roll preview. Click anywhere to seek."
            className={`block h-44 w-full ${mergeResult ? 'cursor-pointer' : 'cursor-default'}`}
          />

          {!mergeResult && (
            <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#F8FAFC]/90 px-4 text-center">
              <p className="text-sm font-medium text-[#111827]">
                Load one or more MIDI files into slots 001–1000 to preview the combined sequence
              </p>
              <p className="mt-1 text-xs text-[#6B7280]">
                Supports Standard MIDI Type 0, Type 1, and Type 2 files with automatic PPQ normalization.
              </p>
              <button
                type="button"
                onClick={onLoadDemoKit}
                className="mt-3 inline-flex h-9 items-center rounded border border-[#D1D5DB] bg-white px-3.5 text-xs font-medium text-[#111827] hover:bg-[#F3F4F6] focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
              >
                Load 4-Part Demo Kit
              </button>
            </div>
          )}
        </div>

        {mergeResult && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-[#4B5563]">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono tabular-nums">
              <span>{mergeResult.activeSlotCount} active slots</span>
              <span aria-hidden="true">·</span>
              <span>{mergeResult.parsed.noteCount.toLocaleString()} total notes</span>
              <span aria-hidden="true">·</span>
              <span>{mergeResult.parsed.initialBpm} BPM</span>
              <span aria-hidden="true">·</span>
              <span>{mergeResult.targetPpq} PPQ</span>
            </div>
            <span className="text-[11px] text-[#6B7280]">Click timeline to seek playhead</span>
          </div>
        )}
      </div>
    </section>
  );
}
