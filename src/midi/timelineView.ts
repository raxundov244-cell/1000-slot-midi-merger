import { formatClockTime } from './timecode';
import { MergeResult, MergedSlotSpan, MidiSlotConfig, OutputFormat } from './types';

export interface TrackLaneDescriptor {
  trackNumber: number; // 1-based visual track row
  noteTrackIndex: number; // matches MidiNote.trackIndex (1..N for Type 1, 0 for Type 0, -1 when muted)
  slotId: number | null;
  label: string;
  accentIndex: number;
  muted: boolean;
  isSelectedForLoop: boolean;
  isDimmedByTrackLimit: boolean;
  loopLabel: string | null;
  noteCount: number;
  endTick: number;
}

export interface TimelineTrackLanesResult {
  lanes: TrackLaneDescriptor[];
  activeTrackCount: number;
  mutedTrackCount: number;
  tracksLimit: number | null;
  hasMasterLoop: boolean;
  canvasHeightPx: number;
}

export function buildVisualTimelineSpans(
  slots: MidiSlotConfig[],
  mergeResult: MergeResult | null,
  anySoloActive: boolean
): MergedSlotSpan[] {
  const activeSpanBySlotId = new Map<number, { span: MergedSlotSpan; activeTrackIndex: number }>();
  if (mergeResult) {
    mergeResult.slotSpans.forEach((span, idx) => {
      activeSpanBySlotId.set(span.slotId, { span, activeTrackIndex: idx + 1 });
    });
  }

  const targetPpq = mergeResult?.targetPpq ?? 480;
  const spans: MergedSlotSpan[] = [];

  for (const s of slots) {
    if (!s.parsed || !s.enabled) continue;
    const isMuted = anySoloActive ? !s.solo : s.muted;
    const activeMatch = activeSpanBySlotId.get(s.id);
    if (activeMatch) {
      spans.push({
        ...activeMatch.span,
        muted: isMuted,
        activeTrackIndex: activeMatch.span.activeTrackIndex ?? activeMatch.activeTrackIndex,
      });
    } else {
      const bpm = Math.max(20, s.parsed.initialBpm || 120);
      const estTicks = Math.max(1, Math.round(s.parsed.durationSeconds * (bpm / 60) * targetPpq));
      spans.push({
        slotId: s.id,
        fileName: s.fileName || `Slot ${s.id}`,
        startTick: 0,
        endTick: estTicks,
        noteCount: s.parsed.noteCount,
        channelOverride: s.channelOverride,
        muted: isMuted,
        activeTrackIndex: null,
      });
    }
  }

  return spans;
}

export function buildTimelineTrackLanes(params: {
  slotSpans: MergedSlotSpan[];
  format: OutputFormat | 2;
  masterLoopCount?: number;
  masterLoopEndSec?: number | null;
  masterLoopTracks?: number | null;
  totalOutputNotes?: number;
  totalDurationTicks?: number;
  slotLoopLabels?: Record<number, string>;
}): TimelineTrackLanesResult {
  const {
    slotSpans,
    format,
    masterLoopCount = 1,
    masterLoopEndSec = null,
    masterLoopTracks = null,
    totalOutputNotes = 0,
    totalDurationTicks = 0,
    slotLoopLabels = {},
  } = params;

  const safeReps = Math.max(1, Math.floor(masterLoopCount || 1));
  const hasEnd = masterLoopEndSec !== null && masterLoopEndSec !== undefined && Number.isFinite(masterLoopEndSec);
  const hasMasterLoop = safeReps > 1 || hasEnd;

  const unmutedCount = slotSpans.filter((s) => !s.muted).length;
  const mutedCount = slotSpans.length - unmutedCount;

  const rawLimit =
    masterLoopTracks !== null && masterLoopTracks !== undefined && masterLoopTracks >= 1
      ? Math.min(Math.floor(masterLoopTracks), Math.max(1, unmutedCount || slotSpans.length))
      : null;

  if (format === 0) {
    const loopLabel =
      unmutedCount === 0 && slotSpans.length > 0
        ? 'MUTED'
        : hasMasterLoop
          ? hasEnd
            ? `-> ${formatClockTime(masterLoopEndSec!)}`
            : `${safeReps}x`
          : null;
    const lane: TrackLaneDescriptor = {
      trackNumber: 1,
      noteTrackIndex: unmutedCount === 0 ? -1 : 0,
      slotId: null,
      label: 'Merged Track (Type 0)',
      accentIndex: 0,
      muted: unmutedCount === 0 && slotSpans.length > 0,
      isSelectedForLoop: unmutedCount > 0,
      isDimmedByTrackLimit: false,
      loopLabel,
      noteCount: totalOutputNotes,
      endTick: totalDurationTicks,
    };
    return {
      lanes: slotSpans.length > 0 ? [lane] : [],
      activeTrackCount: unmutedCount > 0 ? 1 : 0,
      mutedTrackCount: mutedCount,
      tracksLimit: rawLimit,
      hasMasterLoop,
      canvasHeightPx: 176,
    };
  }

  const effectiveLimit = rawLimit ?? unmutedCount;
  let nextActiveTrackIndex = 1;
  let activeOrdinal = 0;

  const lanes: TrackLaneDescriptor[] = slotSpans.map((span, idx) => {
    const isMuted = Boolean(span.muted);
    const noteTrackIndex =
      span.activeTrackIndex !== undefined && span.activeTrackIndex !== null
        ? span.activeTrackIndex
        : isMuted
          ? -1
          : nextActiveTrackIndex++;
    const currentActiveOrdinal = isMuted ? -1 : activeOrdinal++;

    const isWithinLimit = !isMuted && currentActiveOrdinal < effectiveLimit;
    const isDimmedByTrackLimit = !isMuted && rawLimit !== null && currentActiveOrdinal >= effectiveLimit;
    const slotLabel = slotLoopLabels[span.slotId] ?? null;

    let loopLabel: string | null = null;
    if (isMuted) {
      loopLabel = 'MUTED';
    } else if (hasMasterLoop) {
      if (isWithinLimit) {
        loopLabel = hasEnd ? `-> ${formatClockTime(masterLoopEndSec!)}` : `${safeReps}x`;
      } else {
        loopLabel = '1x';
      }
    } else if (rawLimit !== null) {
      loopLabel = isWithinLimit ? 'LOOP TRK' : '1x';
    } else if (slotLabel) {
      loopLabel = slotLabel;
    }

    return {
      trackNumber: idx + 1,
      noteTrackIndex,
      slotId: span.slotId,
      label: span.fileName,
      accentIndex: span.slotId >= 1 ? span.slotId - 1 : idx,
      muted: isMuted,
      isSelectedForLoop: isWithinLimit,
      isDimmedByTrackLimit,
      loopLabel,
      noteCount: span.noteCount,
      endTick: span.endTick,
    };
  });

  const count = lanes.length;
  const rowHeight = count <= 4 ? 46 : count <= 8 ? 38 : count <= 16 ? 24 : 18;
  const canvasHeightPx = Math.max(176, Math.min(360, count * rowHeight));

  return {
    lanes,
    activeTrackCount: unmutedCount,
    mutedTrackCount: mutedCount,
    tracksLimit: rawLimit,
    hasMasterLoop,
    canvasHeightPx,
  };
}

export interface VirtualRowWindow {
  startRow: number;
  endRow: number;
  topPaddingPx: number;
  bottomPaddingPx: number;
  totalHeightPx: number;
}

/**
 * Computes the visible row slice + top/bottom spacer heights for a variable-height
 * virtualized grid without allocating O(N) DOM nodes when viewing all 1,000 slots.
 */
export function computeVariableRowWindow(params: {
  rowHeights: ArrayLike<number>;
  gapPx: number;
  containerTopInViewport: number;
  viewportHeight: number;
  overscanPx?: number;
}): VirtualRowWindow {
  const { rowHeights, gapPx, containerTopInViewport, viewportHeight, overscanPx = 700 } = params;
  const rowCount = rowHeights.length;
  if (rowCount === 0) {
    return {
      startRow: 0,
      endRow: -1,
      topPaddingPx: 0,
      bottomPaddingPx: 0,
      totalHeightPx: 0,
    };
  }

  const starts = new Float64Array(rowCount);
  const ends = new Float64Array(rowCount);
  let y = 0;
  for (let i = 0; i < rowCount; i++) {
    starts[i] = y;
    const h = rowHeights[i];
    ends[i] = y + h;
    y += h + (i + 1 < rowCount ? gapPx : 0);
  }
  const totalHeightPx = y;

  const visTop = Math.max(0, -containerTopInViewport - overscanPx);
  const visBottom = Math.min(totalHeightPx, -containerTopInViewport + viewportHeight + overscanPx);

  if (visBottom <= 0) {
    // Container is below viewport; still mount first chunk so top landmarks exist
    let endRow = 0;
    while (endRow + 1 < rowCount && starts[endRow + 1] < overscanPx) {
      endRow++;
    }
    const afterEnd = ends[endRow];
    return {
      startRow: 0,
      endRow,
      topPaddingPx: 0,
      bottomPaddingPx: Math.max(0, totalHeightPx - afterEnd),
      totalHeightPx,
    };
  }

  if (visTop >= totalHeightPx) {
    const startRow = Math.max(0, rowCount - 1);
    return {
      startRow,
      endRow: rowCount - 1,
      topPaddingPx: starts[startRow],
      bottomPaddingPx: 0,
      totalHeightPx,
    };
  }

  // Binary search first row with ends[i] > visTop
  let lo = 0;
  let hi = rowCount - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ends[mid] <= visTop) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const startRow = lo;

  // Binary search last row with starts[i] < visBottom
  let lo2 = startRow;
  let hi2 = rowCount - 1;
  while (lo2 < hi2) {
    const mid = (lo2 + hi2 + 1) >>> 1;
    if (starts[mid] < visBottom) {
      lo2 = mid;
    } else {
      hi2 = mid - 1;
    }
  }
  const endRow = lo2;

  const topPaddingPx = starts[startRow];
  const bottomPaddingPx = Math.max(0, totalHeightPx - ends[endRow]);
  return {
    startRow,
    endRow,
    topPaddingPx,
    bottomPaddingPx,
    totalHeightPx,
  };
}

export interface OriginalSlotVelocityInfo {
  meanVelocity: number;
  velocities: Uint8Array;
}

/**
 * Captures each loaded slot's original (scaled) note velocities so muted MIDI
 * tracks—whose exported note velocity is silenced to 1—still render with their
 * exact original color intensity on the timeline canvas.
 */
export function buildOriginalVelocityMap(
  slots: MidiSlotConfig[]
): Map<number, OriginalSlotVelocityInfo> {
  const map = new Map<number, OriginalSlotVelocityInfo>();
  for (const s of slots) {
    const notes = s.parsed?.notes;
    if (!notes || notes.length === 0) continue;
    const scale = Number.isFinite(s.velocityScale) ? s.velocityScale : 1;
    const velocities = new Uint8Array(notes.length);
    let sum = 0;
    for (let i = 0; i < notes.length; i++) {
      const v = Math.max(1, Math.min(127, Math.round(notes[i].velocity * scale)));
      velocities[i] = v;
      sum += v;
    }
    map.set(s.id, {
      meanVelocity: sum / notes.length,
      velocities,
    });
  }
  return map;
}

export function computeNoteDisplayAlpha(params: {
  noteVelocity: number;
  isMuted: boolean;
  originalVelocity?: number;
  originalMeanVelocity?: number;
  baseAlpha: number;
}): number {
  const { noteVelocity, isMuted, originalVelocity, originalMeanVelocity, baseAlpha } = params;
  const effectiveVel =
    isMuted && noteVelocity <= 1
      ? (originalVelocity ?? originalMeanVelocity ?? 100)
      : noteVelocity;
  const clamped = Math.max(1, Math.min(127, effectiveVel));
  return baseAlpha + (clamped / 127) * (1 - baseAlpha);
}

