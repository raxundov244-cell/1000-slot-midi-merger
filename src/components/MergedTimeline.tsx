import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  MousePointer,
  Pause,
  Play,
  Repeat,
  RotateCcw,
  Scissors,
  Square,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { CutOperation, MasterCutRange, MergeResult, MergedSlotSpan, MidiSlotConfig, OutputFormat } from '../midi/types';
import { formatClockTime } from '../midi/timecode';
import {
  buildOriginalVelocityMap,
  buildTimelineTrackLanes,
  computeNoteDisplayAlpha,
} from '../midi/timelineView';
import { SLOT_ACCENT_HEX } from './SlotCard';
import { TimecodeInput } from './TimecodeInput';

interface MergedTimelineProps {
  mergeResult: MergeResult | null;
  uncutMergeResult: MergeResult | null;
  visualSlotSpans?: MergedSlotSpan[];
  loadedTimelineSlots?: MidiSlotConfig[];
  outputFormat?: OutputFormat;
  masterCut: MasterCutRange;
  masterLoopCount: number;
  masterLoopEndSec: number | null;
  masterLoopTracks: number | null;
  activeTrackCount: number;
  slotLoopLabels?: Record<number, string>;
  isPlaying: boolean;
  currentTime: number; // mapped onto timeline seconds (when stopped/paused/seeked)
  subscribeTimeUpdate?: (cb: (timelineSeconds: number) => void) => () => void;
  loop: boolean;
  volume: number;
  isMuted: boolean;
  onTogglePlay: () => void;
  onStop: () => void;
  onSeek: (timelineSeconds: number) => void;
  onToggleLoop: () => void;
  onToggleMute: () => void;
  onVolumeChange: (vol: number) => void;
  onLoadDemoKit: () => void;
  onUpdateMasterCut: (patch: Partial<MasterCutRange>) => void;
  onResetMasterCut: () => void;
  onUpdateMasterLoop: (patch: {
    masterLoopCount?: number;
    masterLoopEndSec?: number | null;
    masterLoopTracks?: number | null;
  }) => void;
  onResetMasterLoop: () => void;
}

function formatTimecode(sec: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const rem = safe - mins * 60;
  return `${String(mins).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

function fitCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (maxWidth <= 8) return '';
  if (ctx.measureText(text).width <= maxWidth) return text;
  const ellipsis = '…';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = text.slice(0, mid) + ellipsis;
    if (ctx.measureText(candidate).width <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo > 0 ? text.slice(0, lo) + ellipsis : '';
}

export const MergedTimeline = memo(function MergedTimeline({
  mergeResult,
  uncutMergeResult,
  visualSlotSpans,
  loadedTimelineSlots = [],
  outputFormat = 1,
  masterCut,
  masterLoopCount,
  masterLoopEndSec,
  masterLoopTracks,
  activeTrackCount,
  slotLoopLabels = {},
  isPlaying,
  currentTime,
  subscribeTimeUpdate,
  loop,
  volume,
  isMuted,
  onTogglePlay,
  onStop,
  onSeek,
  onToggleLoop,
  onToggleMute,
  onVolumeChange,
  onLoadDemoKit,
  onUpdateMasterCut,
  onResetMasterCut,
  onUpdateMasterLoop,
  onResetMasterLoop,
}: MergedTimelineProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const liveTimeTextRef = useRef<HTMLSpanElement>(null);
  const liveCurrentTimeRef = useRef<number>(currentTime);

  const [pointerTool, setPointerTool] = useState<'seek' | 'cut'>('seek');
  const [trackView, setTrackView] = useState<'lanes' | 'pitch'>('lanes');
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const dragStateRef = useRef<{
    mode: 'start' | 'end' | 'range';
    anchorSec: number;
  } | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const syncSize = () => {
      const nextW = canvas.clientWidth;
      const nextH = canvas.clientHeight;
      setCanvasSize((prev) =>
        prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH }
      );
    };
    syncSize();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', syncSize);
      return () => window.removeEventListener('resize', syncSize);
    }
    const observer = new ResizeObserver(syncSize);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  const displaySource = masterCut.enabled
    ? (uncutMergeResult ?? mergeResult)
    : (mergeResult ?? uncutMergeResult);
  const hasLoadedTimelineTracks = loadedTimelineSlots.length > 0 || displaySource !== null;
  const fallbackDurationSec =
    loadedTimelineSlots.length > 0
      ? Math.max(0.5, ...loadedTimelineSlots.map((s) => s.parsed?.durationSeconds ?? 1))
      : 0;
  const uncutDuration =
    (displaySource?.parsed.durationSeconds ?? 0) > 0
      ? displaySource!.parsed.durationSeconds
      : fallbackDurationSec;
  const unloopedDuration =
    (uncutMergeResult?.parsed.durationSeconds ?? 0) > 0
      ? uncutMergeResult!.parsed.durationSeconds
      : uncutDuration;
  const outputDuration = mergeResult?.parsed.durationSeconds ?? 0;

  const cutStart = Math.max(0, Math.min(unloopedDuration, masterCut.startSec));
  const cutEnd =
    masterCut.endSec !== null
      ? Math.max(cutStart, Math.min(unloopedDuration, masterCut.endSec))
      : unloopedDuration;

  const isCutEffective =
    masterCut.enabled &&
    unloopedDuration > 0 &&
    (masterCut.operation === 'keep'
      ? cutStart > 0.005 || cutEnd < unloopedDuration - 0.005
      : cutEnd - cutStart > 0.005);

  const singleCycleSec = Math.max(
    0.05,
    isCutEffective
      ? masterCut.operation === 'keep'
        ? cutEnd - cutStart
        : Math.max(0.05, unloopedDuration - (cutEnd - cutStart))
      : unloopedDuration
  );
  const safeMasterReps = Math.max(1, Math.floor(masterLoopCount || 1));
  const hasMasterLoopEnd =
    masterLoopEndSec !== null && Number.isFinite(masterLoopEndSec);
  const effectiveMasterLoopEndSec = hasMasterLoopEnd
    ? Math.max(0.05, masterLoopEndSec!)
    : singleCycleSec * safeMasterReps;
  const isMasterLoopActive =
    hasLoadedTimelineTracks &&
    (safeMasterReps > 1 ||
      (hasMasterLoopEnd && Math.abs(effectiveMasterLoopEndSec - singleCycleSec) > 0.01) ||
      (masterLoopTracks !== null && masterLoopTracks >= 1));

  const effectiveSpans = visualSlotSpans ?? displaySource?.slotSpans ?? [];
  const effectiveFormat = displaySource?.parsed.format ?? outputFormat;

  const trackLanes = useMemo(
    () =>
      buildTimelineTrackLanes({
        slotSpans: effectiveSpans,
        format: effectiveFormat,
        masterLoopCount: safeMasterReps,
        masterLoopEndSec,
        masterLoopTracks,
        totalOutputNotes: displaySource?.parsed.noteCount ?? 0,
        totalDurationTicks: displaySource?.parsed.durationTicks ?? 0,
        slotLoopLabels,
      }),
    [
      effectiveSpans,
      effectiveFormat,
      safeMasterReps,
      masterLoopEndSec,
      masterLoopTracks,
      displaySource,
      slotLoopLabels,
    ]
  );

  const isLanesMode = trackView === 'lanes' && hasLoadedTimelineTracks && trackLanes.lanes.length > 0;
  const lanesKey = useMemo(
    () =>
      `${trackView}:${trackLanes.lanes.map((l) => `${l.slotId ?? 'm'}${l.muted ? 'M' : 'A'}`).join(',')}:${safeMasterReps}:${masterLoopEndSec ?? ''}:${masterLoopTracks ?? ''}:${Object.entries(slotLoopLabels).map(([k, v]) => `${k}=${v}`).join(',')}`,
    [trackView, trackLanes.lanes, safeMasterReps, masterLoopEndSec, masterLoopTracks, slotLoopLabels]
  );

  const canvasHeightClass = !isLanesMode
    ? 'h-44'
    : trackLanes.lanes.length <= 2
      ? 'h-44'
      : trackLanes.lanes.length <= 4
        ? 'h-52'
        : trackLanes.lanes.length <= 6
          ? 'h-64'
          : 'h-80';

  const getGutterWidth = (canvasWidth: number): number => {
    if (!isLanesMode) return 0;
    return canvasWidth < 480 ? 88 : 132;
  };

  // Static piano-roll & lane background canvas (never redraws during playback!)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const bgCtx = canvas.getContext('2d');
    if (!bgCtx) return;

    const dpr = window.devicePixelRatio || 1;
    const width = canvasSize.width || canvas.clientWidth || 720;
    const height = canvasSize.height || canvas.clientHeight || 196;
    const targetW = Math.floor(width * dpr);
    const targetH = Math.floor(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const gutterW = getGutterWidth(width);
    const noteW = Math.max(40, width - gutterW);

    bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bgCtx.fillStyle = '#F8FAFC';
    bgCtx.fillRect(0, 0, width, height);

    if (hasLoadedTimelineTracks && (displaySource || uncutDuration > 0)) {
      const targetPpq = displaySource?.targetPpq ?? 480;
      const fallbackBpm = loadedTimelineSlots[0]?.parsed?.initialBpm ?? 120;
      const estFallbackTicks = Math.max(targetPpq * 4, Math.round(uncutDuration * (fallbackBpm / 60) * targetPpq));
      const parsed = displaySource?.parsed ?? null;
      const totalTicks = Math.max(targetPpq * 4, parsed?.durationTicks ?? estFallbackTicks);
      const lanes = trackLanes.lanes;

          if (isLanesMode && lanes.length > 0) {
            const laneH = height / lanes.length;

            // Draw lane backgrounds and track gutters
            lanes.forEach((lane, idx) => {
              const yTop = idx * laneH;
              const isHighlighted =
                !lane.muted &&
                (trackLanes.hasMasterLoop || trackLanes.tracksLimit !== null) &&
                lane.isSelectedForLoop;

              bgCtx.fillStyle = isHighlighted
                ? '#F0F6FF'
                : lane.isDimmedByTrackLimit
                  ? '#F8FAFC'
                  : idx % 2 === 0
                    ? '#FFFFFF'
                    : '#FAFBFD';
              bgCtx.fillRect(gutterW, yTop, noteW, laneH);

              // Gutter backdrop
              bgCtx.fillStyle = isHighlighted ? '#E8F0FE' : '#F1F5F9';
              bgCtx.fillRect(0, yTop, gutterW, laneH);

              // Track color bar
              const accent = SLOT_ACCENT_HEX[lane.accentIndex % SLOT_ACCENT_HEX.length];
              bgCtx.fillStyle = lane.isDimmedByTrackLimit ? '#94A3B8' : accent;
              bgCtx.fillRect(0, yTop, 4, laneH);

              // Lane divider
              if (idx > 0) {
                bgCtx.strokeStyle = '#E2E8F0';
                bgCtx.lineWidth = 1;
                bgCtx.beginPath();
                bgCtx.moveTo(0, yTop);
                bgCtx.lineTo(width, yTop);
                bgCtx.stroke();
              }

              // Track label text inside gutter (clipped cleanly inside gutter bounds)
              if (laneH >= 15) {
                const centerY = yTop + laneH / 2;
                const cleanName = lane.label.replace(/\.(mid|midi)$/i, '');
                const tagText = lane.loopLabel
                  ? width < 480 && lane.loopLabel.startsWith('-> ')
                    ? lane.loopLabel.slice(3)
                    : lane.loopLabel
                  : '';

                bgCtx.save();
                bgCtx.beginPath();
                bgCtx.rect(4, yTop, Math.max(0, gutterW - 6), laneH);
                bgCtx.clip();

                bgCtx.fillStyle = lane.isDimmedByTrackLimit ? '#94A3B8' : '#111827';
                bgCtx.font =
                  laneH >= 30
                    ? 'bold 10px "JetBrains Mono", monospace'
                    : 'bold 9px "JetBrains Mono", monospace';
                bgCtx.textAlign = 'left';
                const trkLabel = `T${lane.trackNumber}`;
                bgCtx.fillText(trkLabel, 8, laneH >= 30 ? centerY - 2 : centerY + 3);
                const trkWidth = bgCtx.measureText(trkLabel).width;

                let tagReserve = 0;
                if (tagText) {
                  bgCtx.fillStyle = lane.muted
                    ? '#B45309'
                    : lane.isDimmedByTrackLimit
                      ? '#94A3B8'
                      : '#1D4ED8';
                  bgCtx.font = 'bold 9px "JetBrains Mono", monospace';
                  tagReserve = bgCtx.measureText(tagText).width + 6;
                  bgCtx.textAlign = 'right';
                  bgCtx.fillText(tagText, gutterW - 6, laneH >= 30 ? centerY - 2 : centerY + 3);
                  bgCtx.textAlign = 'left';
                }

                if (laneH >= 30) {
                  bgCtx.fillStyle = lane.isDimmedByTrackLimit ? '#94A3B8' : '#475569';
                  bgCtx.font = '10px system-ui, sans-serif';
                  const fittedName = fitCanvasText(bgCtx, cleanName, gutterW - 14);
                  if (fittedName) {
                    bgCtx.fillText(fittedName, 8, centerY + 11);
                  }
                } else if (width >= 480) {
                  const nameX = 8 + trkWidth + 5;
                  const availNameW = gutterW - 6 - tagReserve - nameX;
                  bgCtx.fillStyle = lane.isDimmedByTrackLimit ? '#94A3B8' : '#475569';
                  bgCtx.font = '9px system-ui, sans-serif';
                  const fittedName = fitCanvasText(bgCtx, cleanName, availNameW);
                  if (fittedName) {
                    bgCtx.fillText(fittedName, nameX, centerY + 3);
                  }
                }

                bgCtx.restore();
              }
            });

            // Vertical separator between track gutter and timeline note area
            bgCtx.strokeStyle = '#CBD5E1';
            bgCtx.lineWidth = 1;
            bgCtx.beginPath();
            bgCtx.moveTo(gutterW, 0);
            bgCtx.lineTo(gutterW, height);
            bgCtx.stroke();
          }

          // Beat & bar grid
          const beatTicks = targetPpq;
          const totalBeats = Math.ceil(totalTicks / beatTicks);
          const stepBeats = totalBeats > 64 ? 4 : totalBeats > 32 ? 2 : 1;

          for (let b = 0; b <= totalBeats; b += stepBeats) {
            const x = gutterW + ((b * beatTicks) / totalTicks) * noteW;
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

          // Loop cycle dividers when master sequence loop spans multiple cycles
          if (
            trackLanes.hasMasterLoop &&
            singleCycleSec > 0.05 &&
            uncutDuration > singleCycleSec + 0.05
          ) {
            const numCycles = Math.min(32, Math.ceil(uncutDuration / singleCycleSec));
            bgCtx.save();
            bgCtx.strokeStyle = '#93C5FD';
            bgCtx.lineWidth = 1;
            bgCtx.setLineDash([4, 3]);
            for (let c = 1; c < numCycles; c++) {
              const cx = gutterW + ((c * singleCycleSec) / uncutDuration) * noteW;
              bgCtx.beginPath();
              bgCtx.moveTo(cx, 0);
              bgCtx.lineTo(cx, height);
              bgCtx.stroke();
            }
            bgCtx.restore();
          }

          const originalVelBySlot = buildOriginalVelocityMap(loadedTimelineSlots);

          if (isLanesMode && lanes.length > 0) {
            const laneH = height / lanes.length;
            const padTop = Math.min(4, laneH * 0.14);
            const innerH = Math.max(4, laneH - padTop * 2);

            const noteTrackToLaneIdx = new Map<number, number>();
            const mappedMutedLanes = new Set<number>();
            lanes.forEach((lane, idx) => {
              if (lane.noteTrackIndex >= 0) {
                noteTrackToLaneIdx.set(lane.noteTrackIndex, idx);
                if (lane.muted) {
                  mappedMutedLanes.add(idx);
                }
              }
            });

            if (parsed && parsed.notes.length > 0) {
              const laneMin = new Array<number>(lanes.length).fill(127);
              const laneMax = new Array<number>(lanes.length).fill(0);
              const laneRenderedCounts = new Uint32Array(lanes.length);
              for (const n of parsed.notes) {
                const lIdx =
                  parsed.format === 0
                    ? 0
                    : noteTrackToLaneIdx.get(n.trackIndex || 1);
                if (lIdx === undefined) continue;
                laneRenderedCounts[lIdx]++;
                if (n.pitch < laneMin[lIdx]) laneMin[lIdx] = n.pitch;
                if (n.pitch > laneMax[lIdx]) laneMax[lIdx] = n.pitch;
              }

              const laneNoteCursor = new Uint32Array(lanes.length);
              const stride = Math.max(1, Math.floor(parsed.notes.length / 20000));
              for (let i = 0; i < parsed.notes.length; i += stride) {
                const n = parsed.notes[i];
                const lIdx =
                  parsed.format === 0
                    ? 0
                    : noteTrackToLaneIdx.get(n.trackIndex || 1);
                if (lIdx === undefined) continue;
                const notePosInLane = laneNoteCursor[lIdx];
                laneNoteCursor[lIdx] = notePosInLane + 1;
                const lane = lanes[lIdx];
                const pMin = Math.max(0, laneMin[lIdx] - 2);
                const pMax = Math.min(127, laneMax[lIdx] + 2);
                const pRange = Math.max(12, pMax - pMin);
                const noteH = Math.max(2, Math.min(5, innerH / Math.min(24, pRange)));

                const x = gutterW + (n.startTick / totalTicks) * noteW;
                const w = Math.max(2, (n.durationTick / totalTicks) * noteW);
                const normY = (n.pitch - pMin) / pRange;
                const y = lIdx * laneH + laneH - padTop - normY * (innerH - noteH) - noteH;

                const origInfo =
                  lane.muted && lane.slotId !== null
                    ? originalVelBySlot.get(lane.slotId)
                    : undefined;
                const exactOrigVel =
                  origInfo && stride === 1 && origInfo.velocities.length === laneRenderedCounts[lIdx]
                    ? origInfo.velocities[notePosInLane]
                    : undefined;

                bgCtx.fillStyle = lane.isDimmedByTrackLimit
                  ? '#94A3B8'
                  : SLOT_ACCENT_HEX[lane.accentIndex % SLOT_ACCENT_HEX.length];
                bgCtx.globalAlpha = lane.isDimmedByTrackLimit
                  ? 0.45
                  : computeNoteDisplayAlpha({
                      noteVelocity: n.velocity,
                      isMuted: lane.muted,
                      originalVelocity: exactOrigVel,
                      originalMeanVelocity: origInfo?.meanVelocity,
                      baseAlpha: 0.4,
                    });
                bgCtx.fillRect(x, y, w, noteH);
              }
              bgCtx.globalAlpha = 1;
            }

            // Fallback silhouette bars when muted lanes have no parsed trackIndex notes (e.g. unmerged preview)
            if (loadedTimelineSlots.length > 0 && uncutDuration > 0) {
              const slotMap = new Map<number, MidiSlotConfig>(
                loadedTimelineSlots.map((s) => [s.id, s])
              );
              lanes.forEach((lane, lIdx) => {
                if (!lane.muted || lane.slotId === null) return;
                if (mappedMutedLanes.has(lIdx) && parsed && parsed.notes.length > 0) return;
                const srcSlot = slotMap.get(lane.slotId);
                const srcNotes = srcSlot?.parsed?.notes;
                if (!srcNotes || srcNotes.length === 0) return;

                let pMin = 127;
                let pMax = 0;
                for (const n of srcNotes) {
                  if (n.pitch < pMin) pMin = n.pitch;
                  if (n.pitch > pMax) pMax = n.pitch;
                }
                const pRange = Math.max(12, Math.min(127, pMax + 2) - Math.max(0, pMin - 2));
                const loPitch = Math.max(0, pMin - 2);
                const noteH = Math.max(2, Math.min(5, innerH / Math.min(24, pRange)));
                const stride = Math.max(1, Math.floor(srcNotes.length / 4000));
                const origInfo = originalVelBySlot.get(lane.slotId);

                bgCtx.fillStyle = SLOT_ACCENT_HEX[lane.accentIndex % SLOT_ACCENT_HEX.length];
                for (let i = 0; i < srcNotes.length; i += stride) {
                  const n = srcNotes[i];
                  if (n.startSec > uncutDuration) continue;
                  const x = gutterW + (n.startSec / uncutDuration) * noteW;
                  const w = Math.max(2, (n.durationSec / uncutDuration) * noteW);
                  const normY = (n.pitch - loPitch) / pRange;
                  const y = lIdx * laneH + laneH - padTop - normY * (innerH - noteH) - noteH;
                  const scaledVel = origInfo ? origInfo.velocities[i] : n.velocity;
                  bgCtx.globalAlpha = computeNoteDisplayAlpha({
                    noteVelocity: scaledVel,
                    isMuted: false,
                    baseAlpha: 0.4,
                  });
                  bgCtx.fillRect(x, y, w, noteH);
                }
                bgCtx.globalAlpha = 1;
              });
            }
          } else if (parsed && parsed.notes.length > 0) {
            const noteTrackToLane = new Map<number, (typeof trackLanes.lanes)[number]>();
            const trackNoteCounts = new Map<number, number>();
            const trackNoteCursors = new Map<number, number>();
            trackLanes.lanes.forEach((lane) => {
              if (lane.noteTrackIndex >= 0) {
                noteTrackToLane.set(lane.noteTrackIndex, lane);
              }
            });

            let minPitch = 127;
            let maxPitch = 0;
            for (const n of parsed.notes) {
              if (n.pitch < minPitch) minPitch = n.pitch;
              if (n.pitch > maxPitch) maxPitch = n.pitch;
              if (parsed.format === 1 && n.trackIndex > 0) {
                trackNoteCounts.set(n.trackIndex, (trackNoteCounts.get(n.trackIndex) ?? 0) + 1);
              }
            }
            const padMin = Math.max(0, minPitch - 2);
            const padMax = Math.min(127, maxPitch + 2);
            const pitchRange = Math.max(16, padMax - padMin);

            const noteHeight = Math.max(3, Math.min(7, (height - 20) / pitchRange));
            const stride = Math.max(1, Math.floor(parsed.notes.length / 20000));
            const hasAnyType0Muted = parsed.format === 0 && trackLanes.mutedTrackCount > 0;
            for (let i = 0; i < parsed.notes.length; i += stride) {
              const n = parsed.notes[i];
              const x = (n.startTick / totalTicks) * width;
              const w = Math.max(2.5, (n.durationTick / totalTicks) * width);
              const normY = (n.pitch - padMin) / pitchRange;
              const y = height - 8 - normY * (height - 24) - noteHeight / 2;

              const lane =
                parsed.format === 1 && n.trackIndex > 0
                  ? noteTrackToLane.get(n.trackIndex)
                  : trackLanes.lanes[0];
              const colorIdx =
                parsed.format === 1 && n.trackIndex > 0
                  ? ((lane?.accentIndex ?? (n.trackIndex - 1)) % SLOT_ACCENT_HEX.length)
                  : n.channel % SLOT_ACCENT_HEX.length;

              const isNoteMuted = parsed.format === 1 ? Boolean(lane?.muted) : hasAnyType0Muted;
              const origInfo =
                isNoteMuted && lane?.slotId !== null && lane?.slotId !== undefined
                  ? originalVelBySlot.get(lane.slotId)
                  : undefined;

              let exactOrigVel: number | undefined;
              if (parsed.format === 1 && n.trackIndex > 0) {
                const pos = trackNoteCursors.get(n.trackIndex) ?? 0;
                trackNoteCursors.set(n.trackIndex, pos + 1);
                if (
                  origInfo &&
                  stride === 1 &&
                  origInfo.velocities.length === (trackNoteCounts.get(n.trackIndex) ?? 0)
                ) {
                  exactOrigVel = origInfo.velocities[pos];
                }
              }

              bgCtx.fillStyle = SLOT_ACCENT_HEX[colorIdx];
              bgCtx.globalAlpha = computeNoteDisplayAlpha({
                noteVelocity: n.velocity,
                isMuted: isNoteMuted,
                originalVelocity: exactOrigVel,
                originalMeanVelocity: origInfo?.meanVelocity,
                baseAlpha: 0.35,
              });
              bgCtx.fillRect(x, y, w, noteHeight);
            }
            bgCtx.globalAlpha = 1;
          }
    }
  }, [
    displaySource,
    hasLoadedTimelineTracks,
    loadedTimelineSlots,
    uncutDuration,
    trackView,
    lanesKey,
    isLanesMode,
    trackLanes,
    singleCycleSec,
    canvasSize.width,
    canvasSize.height,
  ]);

  const drawOverlay = useCallback(
    (playSec: number) => {
      const overlay = overlayCanvasRef.current;
      const base = canvasRef.current;
      if (!overlay || !base) return;
      const ctx = overlay.getContext('2d');
      if (!ctx) return;

      const dpr = window.devicePixelRatio || 1;
      const width = canvasSize.width || base.clientWidth || 720;
      const height = canvasSize.height || base.clientHeight || 196;
      const targetW = Math.floor(width * dpr);
      const targetH = Math.floor(height * dpr);
      if (overlay.width !== targetW || overlay.height !== targetH) {
        overlay.width = targetW;
        overlay.height = targetH;
      }

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, targetW, targetH);

      if (!displaySource || !hasLoadedTimelineTracks || uncutDuration <= 0) {
        return;
      }

      const gutterW = getGutterWidth(width);
      const noteW = Math.max(40, width - gutterW);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const startX = gutterW + (cutStart / uncutDuration) * noteW;
      const endX = gutterW + (cutEnd / uncutDuration) * noteW;

      if (masterCut.enabled) {
        if (masterCut.operation === 'keep') {
          ctx.fillStyle = 'rgba(15, 23, 42, 0.38)';
          if (startX > gutterW) ctx.fillRect(gutterW, 0, startX - gutterW, height);
          if (endX < width) ctx.fillRect(endX, 0, width - endX, height);
        } else {
          ctx.fillStyle = 'rgba(220, 38, 38, 0.20)';
          ctx.fillRect(startX, 0, Math.max(2, endX - startX), height);
        }

        const lineColor = masterCut.operation === 'keep' ? '#0F172A' : '#DC2626';
        ctx.strokeStyle = lineColor;
        ctx.lineWidth = 2;

        ctx.beginPath();
        ctx.moveTo(startX, 0);
        ctx.lineTo(startX, height);
        ctx.moveTo(endX, 0);
        ctx.lineTo(endX, height);
        ctx.stroke();

        ctx.fillStyle = lineColor;
        ctx.font = 'bold 9px "JetBrains Mono", monospace';
        const inTabX = Math.min(width - 24, Math.max(gutterW, startX));
        ctx.fillRect(inTabX, 0, 22, 13);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText('IN', inTabX + 5, 10);

        ctx.fillStyle = lineColor;
        const outTabX = Math.max(gutterW, Math.min(width - 26, endX - 26));
        ctx.fillRect(outTabX, height - 13, 26, 13);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillText('OUT', outTabX + 4, height - 3);
      }

      const progress = Math.max(0, Math.min(1, playSec / uncutDuration));
      const playX = gutterW + progress * noteW;
      ctx.strokeStyle = '#1D4ED8';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(playX, 0);
      ctx.lineTo(playX, height);
      ctx.stroke();

      ctx.fillStyle = '#1D4ED8';
      ctx.fillRect(playX - 3, 0, 6, 5);
    },
    [
      displaySource,
      hasLoadedTimelineTracks,
      masterCut.enabled,
      masterCut.operation,
      cutStart,
      cutEnd,
      uncutDuration,
      isLanesMode,
      canvasSize.width,
      canvasSize.height,
    ]
  );

  // Sync live time ref when paused/stopped/seeked, and redraw overlay without flicker during playback
  useEffect(() => {
    if (!isPlaying) {
      liveCurrentTimeRef.current = currentTime;
    }
    const t = isPlaying ? liveCurrentTimeRef.current : currentTime;
    drawOverlay(t);
    if (liveTimeTextRef.current) {
      liveTimeTextRef.current.textContent = formatTimecode(t);
    }
  }, [drawOverlay, currentTime, isPlaying]);

  // Subscribe to 60fps playback updates directly on canvas + timecode text (zero React re-renders!)
  useEffect(() => {
    if (!subscribeTimeUpdate) return;
    let lastTimecodeStr = '';
    return subscribeTimeUpdate((sec) => {
      liveCurrentTimeRef.current = sec;
      drawOverlay(sec);
      if (liveTimeTextRef.current) {
        const nextStr = formatTimecode(sec);
        if (nextStr !== lastTimecodeStr) {
          lastTimecodeStr = nextStr;
          liveTimeTextRef.current.textContent = nextStr;
        }
      }
    });
  }, [subscribeTimeUpdate, drawOverlay]);

  const secFromPointerEvent = (e: React.PointerEvent<HTMLCanvasElement>): number => {
    const rect = e.currentTarget.getBoundingClientRect();
    const gutterW = getGutterWidth(rect.width);
    const noteW = Math.max(1, rect.width - gutterW);
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left - gutterW) / noteW));
    return ratio * uncutDuration;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!displaySource || uncutDuration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const clickX = e.clientX - rect.left;
    const clickY = e.clientY - rect.top;
    const gutterW = getGutterWidth(rect.width);

    // Clicking inside the left track gutter selects how many active tracks to loop
    if (isLanesMode && clickX < gutterW && trackLanes.lanes.length > 0 && effectiveFormat !== 0) {
      const laneIdx = Math.max(
        0,
        Math.min(trackLanes.lanes.length - 1, Math.floor((clickY / Math.max(1, rect.height)) * trackLanes.lanes.length))
      );
      if (trackLanes.lanes[laneIdx]?.muted) {
        return;
      }
      let activeOrder = 0;
      for (let i = 0; i <= laneIdx; i++) {
        if (!trackLanes.lanes[i]?.muted) activeOrder++;
      }
      const chosenTracks = Math.max(1, activeOrder);
      onUpdateMasterLoop({
        masterLoopTracks: masterLoopTracks === chosenTracks ? null : chosenTracks,
      });
      return;
    }

    const noteW = Math.max(1, rect.width - gutterW);
    const sec = secFromPointerEvent(e);

    if (masterCut.enabled) {
      const startX = gutterW + (cutStart / uncutDuration) * noteW;
      const endX = gutterW + (cutEnd / uncutDuration) * noteW;
      if (Math.abs(clickX - startX) <= 10) {
        dragStateRef.current = { mode: 'start', anchorSec: sec };
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }
      if (Math.abs(clickX - endX) <= 10) {
        dragStateRef.current = { mode: 'end', anchorSec: sec };
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }
    }

    if (pointerTool === 'cut') {
      dragStateRef.current = { mode: 'range', anchorSec: sec };
      e.currentTarget.setPointerCapture(e.pointerId);
      const rounded = Math.round(sec * 100) / 100;
      onUpdateMasterCut({
        enabled: true,
        startSec: rounded,
        endSec: Math.min(uncutDuration, Math.round((rounded + 0.1) * 100) / 100),
      });
      return;
    }

    onSeek(sec);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragStateRef.current;
    if (!drag || uncutDuration <= 0) return;
    const sec = secFromPointerEvent(e);

    if (drag.mode === 'start') {
      const nextStart = Math.round(Math.max(0, Math.min(cutEnd - 0.05, sec)) * 100) / 100;
      onUpdateMasterCut({ enabled: true, startSec: nextStart });
    } else if (drag.mode === 'end') {
      const nextEnd = Math.round(Math.min(uncutDuration, Math.max(cutStart + 0.05, sec)) * 100) / 100;
      onUpdateMasterCut({ enabled: true, endSec: nextEnd });
    } else if (drag.mode === 'range') {
      const lo = Math.round(Math.min(drag.anchorSec, sec) * 100) / 100;
      const hi = Math.round(Math.max(drag.anchorSec, sec) * 100) / 100;
      onUpdateMasterCut({
        enabled: true,
        startSec: Math.max(0, lo),
        endSec: Math.min(uncutDuration, Math.max(lo + 0.05, hi)),
      });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (dragStateRef.current) {
      dragStateRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    }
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
            disabled={!mergeResult}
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
            <span ref={liveTimeTextRef}>{formatTimecode(currentTime)}</span>{' '}
            <span className="text-[#9CA3AF]">/</span>{' '}
            {formatTimecode(uncutDuration)}
          </div>

          {displaySource && (
            <div className="flex items-center gap-1 ml-1">
              <label htmlFor="master-seek-time" className="text-[11px] font-medium text-[#4B5563]">
                At
              </label>
              <TimecodeInput
                id="master-seek-time"
                value={currentTime}
                minSec={0}
                maxSec={uncutDuration}
                subscribeLiveValue={subscribeTimeUpdate}
                onCommit={(sec) => onSeek(sec)}
                placeholder="10:55"
                ariaLabel="Jump playhead to time"
                className="h-7 w-[4.5rem] rounded border border-[#D1D5DB] bg-[#F9FAFB] px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
              />
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-pressed={isMuted}
            aria-label="Mute the MIDI"
            title={isMuted ? 'MIDI is muted — click to restore and unmute' : 'Mute all MIDI tracks and preview playback'}
            onClick={onToggleMute}
            className={`inline-flex h-8 items-center gap-1.5 rounded border px-2.5 text-xs font-medium transition-colors whitespace-nowrap focus-visible:outline-2 focus-visible:outline-[#1D4ED8] ${
              isMuted
                ? 'border-amber-600 bg-amber-50 text-amber-800'
                : 'border-[#D1D5DB] bg-white text-[#374151] hover:bg-[#F3F4F6]'
            }`}
          >
            {isMuted ? (
              <VolumeX className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <Volume2 className="h-3.5 w-3.5 shrink-0 text-[#6B7280]" aria-hidden="true" />
            )}
            <span>Mute the MIDI</span>
          </button>
          <label htmlFor="master-volume" className="sr-only">
            Preview volume
          </label>
          <input
            id="master-volume"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={isMuted ? 0 : volume}
            onChange={(e) => onVolumeChange(Number(e.target.value))}
            className={`h-1.5 w-24 cursor-pointer accent-[#1D4ED8] transition-opacity ${
              isMuted ? 'opacity-50' : 'opacity-100'
            }`}
          />
        </div>
      </div>

      {/* Merged Piano Roll Canvas */}
      <div className="relative p-3 space-y-2.5">
        <div className="relative overflow-hidden rounded border border-[#E5E7EB]">
          <canvas
            ref={canvasRef}
            data-testid="merged-timeline-canvas"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            aria-label="Merged MIDI piano roll preview. Click track header to choose loop tracks, click timeline to seek, or drag to cut."
            className={`block ${canvasHeightClass} w-full touch-none ${
              displaySource
                ? pointerTool === 'cut'
                  ? 'cursor-crosshair'
                  : 'cursor-pointer'
                : 'cursor-default'
            }`}
          />
          <canvas
            ref={overlayCanvasRef}
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 h-full w-full"
          />

          {!hasLoadedTimelineTracks && (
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

        {hasLoadedTimelineTracks && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#4B5563]">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono tabular-nums">
                <span>
                  {effectiveFormat === 0 && trackLanes.mutedTrackCount > 0
                    ? `${loadedTimelineSlots.length} ${loadedTimelineSlots.length === 1 ? 'slot' : 'slots'} (${trackLanes.mutedTrackCount} muted)`
                    : `${trackLanes.lanes.length} ${trackLanes.lanes.length === 1 ? 'track' : 'tracks'}${
                        trackLanes.mutedTrackCount > 0 ? ` (${trackLanes.mutedTrackCount} muted)` : ''
                      }`}
                  {trackLanes.tracksLimit !== null && effectiveFormat !== 0
                    ? ` (${trackLanes.tracksLimit} looping)`
                    : ''}
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  {mergeResult
                    ? trackLanes.mutedTrackCount > 0
                      ? `${(mergeResult.activeNoteCount ?? 0).toLocaleString()} active / ${mergeResult.parsed.noteCount.toLocaleString()} total notes`
                      : `${mergeResult.parsed.noteCount.toLocaleString()} output notes`
                    : '0 output notes'}
                </span>
                <span aria-hidden="true">·</span>
                <span>{displaySource?.parsed.initialBpm ?? loadedTimelineSlots[0]?.parsed?.initialBpm ?? 120} BPM</span>
                <span aria-hidden="true">·</span>
                <span>{displaySource?.targetPpq ?? loadedTimelineSlots[0]?.parsed?.ppq ?? 480} PPQ</span>
                {isCutEffective && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-semibold text-[#1D4ED8]">
                      Out: {formatClockTime(outputDuration)}
                    </span>
                  </>
                )}
                {isMasterLoopActive && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-semibold text-[#1D4ED8]">
                      {hasMasterLoopEnd
                        ? `Loop -> ${formatClockTime(effectiveMasterLoopEndSec)}`
                        : safeMasterReps > 1
                          ? `Loop ${safeMasterReps}x`
                          : 'Loop Tracks'}
                      {masterLoopTracks !== null && masterLoopTracks >= 1
                        ? masterLoopTracks <= activeTrackCount
                          ? ` (${masterLoopTracks}/${activeTrackCount} trk)`
                          : ` (up to ${masterLoopTracks} trk)`
                        : ''}
                    </span>
                  </>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div
                  className="inline-flex rounded border border-[#D1D5DB] bg-white p-0.5"
                  role="group"
                  aria-label="Timeline layout view"
                >
                  <button
                    type="button"
                    aria-pressed={trackView === 'lanes'}
                    onClick={() => setTrackView('lanes')}
                    className={`h-6 rounded px-2 text-[11px] font-medium transition-colors whitespace-nowrap ${
                      trackView === 'lanes'
                        ? 'bg-[#111827] text-white'
                        : 'text-[#4B5563] hover:text-[#111827]'
                    }`}
                  >
                    Track Lanes ({trackLanes.lanes.length})
                  </button>
                  <button
                    type="button"
                    aria-pressed={trackView === 'pitch'}
                    onClick={() => setTrackView('pitch')}
                    className={`h-6 rounded px-2 text-[11px] font-medium transition-colors whitespace-nowrap ${
                      trackView === 'pitch'
                        ? 'bg-[#111827] text-white'
                        : 'text-[#4B5563] hover:text-[#111827]'
                    }`}
                  >
                    Pitch Roll
                  </button>
                </div>
                <span className="text-[11px] text-[#6B7280]">
                  {pointerTool === 'cut'
                    ? 'Drag across canvas to select region'
                    : isLanesMode
                      ? 'Click track label to set loop tracks · Click canvas to seek'
                      : 'Click to seek · Drag IN/OUT handles or switch to Drag to Cut'}
                </span>
              </div>
            </div>

            {/* Master MIDI Cut & Trim Toolbar */}
            <div
              role="region"
              aria-label="MIDI Cut and Trim Controls"
              className="flex flex-wrap items-center justify-between gap-2.5 rounded border border-[#DFE3EA] bg-[#F8FAFC] px-3 py-2"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <div className="inline-flex rounded border border-[#D1D5DB] bg-white p-0.5" role="group" aria-label="Timeline click tool">
                  <button
                    type="button"
                    aria-pressed={pointerTool === 'seek'}
                    onClick={() => setPointerTool('seek')}
                    className={`inline-flex h-7 items-center gap-1 rounded px-2 text-xs font-medium transition-colors ${
                      pointerTool === 'seek'
                        ? 'bg-[#1D4ED8] text-white'
                        : 'text-[#4B5563] hover:text-[#111827]'
                    }`}
                  >
                    <MousePointer className="h-3 w-3" aria-hidden="true" />
                    <span>Seek</span>
                  </button>
                  <button
                    type="button"
                    aria-pressed={pointerTool === 'cut'}
                    onClick={() => setPointerTool('cut')}
                    className={`inline-flex h-7 items-center gap-1 rounded px-2 text-xs font-medium transition-colors ${
                      pointerTool === 'cut'
                        ? 'bg-[#1D4ED8] text-white'
                        : 'text-[#4B5563] hover:text-[#111827]'
                    }`}
                  >
                    <Scissors className="h-3 w-3" aria-hidden="true" />
                    <span>Drag to Cut</span>
                  </button>
                </div>

                <div className="inline-flex rounded border border-[#D1D5DB] bg-white p-0.5" role="group" aria-label="Cut mode">
                  {(
                    [
                      { value: 'keep', label: 'Keep Range' },
                      { value: 'remove', label: 'Cut Out' },
                    ] as Array<{ value: CutOperation; label: string }>
                  ).map((m) => (
                    <button
                      key={m.value}
                      type="button"
                      aria-pressed={masterCut.operation === m.value}
                      onClick={() =>
                        onUpdateMasterCut({
                          enabled: true,
                          operation: m.value,
                          startSec: cutStart,
                          endSec: cutEnd,
                        })
                      }
                      className={`h-7 rounded px-2 text-xs font-medium transition-colors whitespace-nowrap ${
                        masterCut.operation === m.value
                          ? m.value === 'remove'
                            ? 'bg-red-600 text-white'
                            : 'bg-[#111827] text-white'
                          : 'text-[#4B5563] hover:text-[#111827]'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const t = Math.round(Math.max(0, Math.min(cutEnd - 0.05, currentTime)) * 100) / 100;
                    onUpdateMasterCut({
                      enabled: true,
                      operation: 'keep',
                      startSec: t,
                      endSec: cutEnd,
                    });
                  }}
                  aria-label="Cut everything before playhead"
                  className="inline-flex h-8 items-center rounded border border-[#D1D5DB] bg-white px-2.5 text-xs font-medium text-[#111827] hover:bg-[#F3F4F6] whitespace-nowrap"
                >
                  Cut Before
                </button>

                <button
                  type="button"
                  onClick={() => {
                    const t = Math.round(Math.min(uncutDuration, Math.max(cutStart + 0.05, currentTime)) * 100) / 100;
                    onUpdateMasterCut({
                      enabled: true,
                      operation: 'keep',
                      startSec: cutStart,
                      endSec: t,
                    });
                  }}
                  aria-label="Cut everything after playhead"
                  className="inline-flex h-8 items-center rounded border border-[#D1D5DB] bg-white px-2.5 text-xs font-medium text-[#111827] hover:bg-[#F3F4F6] whitespace-nowrap"
                >
                  Cut After
                </button>

                <div className="flex items-center gap-1">
                  <label htmlFor="master-cut-in" className="text-[11px] font-medium text-[#4B5563]">
                    In
                  </label>
                  <TimecodeInput
                    id="master-cut-in"
                    value={cutStart}
                    minSec={0}
                    maxSec={Math.max(0, cutEnd - 0.05)}
                    onCommit={(clamped) =>
                      onUpdateMasterCut({
                        enabled: true,
                        startSec: clamped,
                        endSec: cutEnd,
                      })
                    }
                    placeholder="8:18"
                    ariaLabel="Cut start time"
                    className="h-8 w-[4.5rem] rounded border border-[#D1D5DB] bg-white px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                  />
                </div>

                <div className="flex items-center gap-1">
                  <label htmlFor="master-cut-out" className="text-[11px] font-medium text-[#4B5563]">
                    Out
                  </label>
                  <TimecodeInput
                    id="master-cut-out"
                    value={cutEnd}
                    minSec={Math.min(uncutDuration, cutStart + 0.05)}
                    maxSec={uncutDuration}
                    onCommit={(clamped) =>
                      onUpdateMasterCut({
                        enabled: true,
                        startSec: cutStart,
                        endSec: clamped,
                      })
                    }
                    placeholder="10:55"
                    ariaLabel="Cut end time"
                    className="h-8 w-[4.5rem] rounded border border-[#D1D5DB] bg-white px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                  />
                </div>

                <button
                  type="button"
                  disabled={!masterCut.enabled}
                  onClick={onResetMasterCut}
                  aria-label="Reset timeline cut"
                  className="inline-flex h-8 items-center gap-1 rounded border border-[#D1D5DB] bg-white px-2.5 text-xs font-medium text-[#374151] hover:bg-[#F3F4F6] disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  <span>Reset</span>
                </button>
              </div>
            </div>

            {/* Master Whole-Sequence Loop Toolbar */}
            <div
              role="region"
              aria-label="Master Sequence Loop Controls"
              className="rounded border border-[#BFDBFE] bg-[#F8FAFC] px-3 py-2 space-y-2"
            >
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-[#1E3A8A] mr-1">
                    <Repeat className="h-3.5 w-3.5 text-[#1D4ED8]" aria-hidden="true" />
                    <span>Loop Sequence</span>
                  </span>
                  <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Loop output multipliers">
                    {[1, 2, 4, 8, 16, 24].map((mult) => {
                      const isSelected = !hasMasterLoopEnd && safeMasterReps === mult;
                      return (
                        <button
                          key={mult}
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() =>
                            onUpdateMasterLoop({
                              masterLoopCount: mult,
                              masterLoopEndSec: null,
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

                  <div className="flex items-center gap-1 ml-1">
                    <label htmlFor="master-loop-times" className="text-[11px] font-medium text-[#4B5563]">
                      Times
                    </label>
                    <input
                      id="master-loop-times"
                      type="number"
                      min={1}
                      max={1000}
                      step={1}
                      value={safeMasterReps}
                      aria-label="Custom sequence loop count"
                      onChange={(e) => {
                        const v = Math.floor(Number(e.target.value));
                        if (Number.isFinite(v) && v >= 1) {
                          onUpdateMasterLoop({
                            masterLoopCount: Math.min(1000, v),
                            masterLoopEndSec: null,
                          });
                        }
                      }}
                      className="h-7 w-16 rounded border border-[#D1D5DB] bg-white px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-1">
                    <label htmlFor="master-loop-end" className="text-[11px] font-medium text-[#4B5563]">
                      End At
                    </label>
                    <TimecodeInput
                      id="master-loop-end"
                      value={effectiveMasterLoopEndSec}
                      minSec={0.1}
                      onCommit={(sec) => {
                        const reps = Math.max(1, Math.ceil(sec / singleCycleSec));
                        onUpdateMasterLoop({
                          masterLoopEndSec: sec,
                          masterLoopCount: Math.min(1000, reps),
                        });
                      }}
                      placeholder="10:55"
                      ariaLabel="Exact clock time where sequence loop ends"
                      className="h-8 w-[4.75rem] rounded border border-[#D1D5DB] bg-white px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                    />
                  </div>

                  <button
                    type="button"
                    disabled={!isMasterLoopActive}
                    onClick={onResetMasterLoop}
                    aria-label="Reset sequence loop"
                    className="inline-flex h-8 items-center gap-1 rounded border border-[#D1D5DB] bg-white px-2.5 text-xs font-medium text-[#374151] hover:bg-[#F3F4F6] disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                    <span>Reset</span>
                  </button>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#DBEAFE] pt-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <label htmlFor="master-loop-tracks" className="text-xs font-medium text-[#1E3A8A] mr-0.5">
                    Loop Tracks
                  </label>
                  <div className="flex flex-wrap items-center gap-1" role="group" aria-label="How many tracks to loop">
                    <button
                      type="button"
                      aria-pressed={masterLoopTracks === null}
                      onClick={() => onUpdateMasterLoop({ masterLoopTracks: null })}
                      className={`h-7 rounded border px-2 font-mono text-xs font-medium transition-colors whitespace-nowrap ${
                        masterLoopTracks === null
                          ? 'border-[#1D4ED8] bg-[#1D4ED8] text-white'
                          : 'border-[#D1D5DB] bg-white text-[#374151] hover:bg-[#F3F4F6]'
                      }`}
                    >
                      All ({activeTrackCount})
                    </button>
                    {activeTrackCount <= 8 &&
                      Array.from({ length: activeTrackCount }, (_, idx) => idx + 1).map((n) => {
                        const isSelected = masterLoopTracks === n;
                        return (
                          <button
                            key={n}
                            type="button"
                            aria-pressed={isSelected}
                            onClick={() => onUpdateMasterLoop({ masterLoopTracks: n })}
                            className={`h-7 min-w-[2rem] rounded border px-2 font-mono text-xs font-medium transition-colors tabular-nums ${
                              isSelected
                                ? 'border-[#1D4ED8] bg-[#1D4ED8] text-white'
                                : 'border-[#D1D5DB] bg-white text-[#374151] hover:bg-[#F3F4F6]'
                            }`}
                          >
                            {n}
                          </button>
                        );
                      })}
                  </div>

                  <div className="flex items-center gap-1 ml-1">
                    <input
                      id="master-loop-tracks"
                      type="number"
                      min={1}
                      max={1000}
                      step={1}
                      placeholder="All"
                      value={masterLoopTracks ?? ''}
                      aria-label="How many tracks to loop through"
                      title="Type how many tracks to loop (1–1,000, leave blank for all tracks)"
                      onChange={(e) => {
                        const raw = e.target.value.trim();
                        if (raw === '') {
                          onUpdateMasterLoop({ masterLoopTracks: null });
                          return;
                        }
                        const v = Math.floor(Number(raw));
                        if (Number.isFinite(v) && v >= 1) {
                          onUpdateMasterLoop({
                            masterLoopTracks: Math.min(1000, v),
                          });
                        }
                      }}
                      className="h-7 w-16 rounded border border-[#D1D5DB] bg-white px-2 font-mono text-xs text-[#111827] tabular-nums focus-visible:outline-2 focus-visible:outline-[#1D4ED8]"
                    />
                    <span className="font-mono text-[11px] text-[#6B7280] tabular-nums">
                      / 1,000
                    </span>
                  </div>
                </div>

                <span className="text-[11px] text-[#4B5563]">
                  {masterLoopTracks !== null && masterLoopTracks >= 1
                    ? masterLoopTracks <= activeTrackCount
                      ? `First ${masterLoopTracks} ${masterLoopTracks === 1 ? 'track repeats' : 'tracks repeat'}; rest play 1x`
                      : `First ${masterLoopTracks} tracks repeat (all ${activeTrackCount} loaded)`
                    : 'All active tracks repeat together'}
                </span>
              </div>
            </div>
          </>
        )}
      </div>
    </section>
  );
});
