import { buildCumTempoSeconds } from './parser';
import {
  CutOperation,
  MasterCutRange,
  MergeOptions,
  MidiChannelEvent,
  MidiEvent,
  MidiMetaEvent,
  MidiSlotConfig,
  TempoPoint,
} from './types';

/**
 * Inverse of tickToSecondsFast: converts timeline seconds into exact MIDI ticks
 * using piecewise-linear binary search over precomputed cumulative tempo times.
 */
export function secondsToTickFast(
  sec: number,
  ppq: number,
  tempoMap: TempoPoint[],
  cumSec: Float64Array
): number {
  if (sec <= 0 || ppq <= 0 || tempoMap.length === 0) return 0;

  let lo = 0;
  let hi = tempoMap.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cumSec[mid] <= sec) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const pt = tempoMap[lo];
  const secAfterPt = sec - cumSec[lo];
  const secPerTick = pt.mpqn / 1_000_000 / ppq;
  if (secPerTick <= 0) return pt.absTick;
  return Math.max(0, Math.round(pt.absTick + secAfterPt / secPerTick));
}

export function resolveSlotCutTicks(
  slot: MidiSlotConfig,
  scaleFactor: number,
  targetPpq: number
): { hasCut: boolean; startTick: number; endTick: number | null; durationTicks: number } {
  const parsed = slot.parsed!;
  const fullDur = Math.max(0, Math.round(parsed.durationTicks * scaleFactor));
  const useSecStart = slot.cutStartSec !== undefined;
  const useSecEnd = slot.cutEndSec !== undefined;
  const cumSec =
    useSecStart || (useSecEnd && slot.cutEndSec !== null)
      ? buildCumTempoSeconds(parsed.ppq, parsed.tempoMap)
      : null;

  const rawStart = useSecStart
    ? Math.max(
        0,
        Math.round(
          secondsToTickFast(slot.cutStartSec!, parsed.ppq, parsed.tempoMap, cumSec!) * scaleFactor
        )
      )
    : Math.max(0, Math.round((slot.cutStartBeats || 0) * targetPpq));

  const startTick = Math.min(rawStart, fullDur);

  let rawEnd: number | null = null;
  if (useSecEnd) {
    if (slot.cutEndSec !== null && slot.cutEndSec !== undefined) {
      rawEnd = Math.max(
        startTick,
        Math.round(
          secondsToTickFast(slot.cutEndSec, parsed.ppq, parsed.tempoMap, cumSec!) * scaleFactor
        )
      );
    }
  } else if (slot.cutEndBeats !== null && slot.cutEndBeats !== undefined) {
    rawEnd = Math.max(startTick, Math.round(slot.cutEndBeats * targetPpq));
  }

  const endTick = rawEnd !== null ? Math.min(rawEnd, fullDur) : null;
  const hasCut = startTick > 0 || (endTick !== null && endTick < fullDur);
  const effectiveEnd = endTick ?? fullDur;
  return {
    hasCut,
    startTick,
    endTick: hasCut ? effectiveEnd : null,
    durationTicks: Math.max(0, effectiveEnd - startTick),
  };
}

export function resolveSlotLayerOffsetTicks(
  slot: MidiSlotConfig,
  targetPpq: number,
  conductorTempoMap: TempoPoint[],
  conductorCumSec: Float64Array
): number {
  if (slot.offsetSec !== undefined) {
    if (slot.offsetSec <= 0) return 0;
    return Math.max(0, secondsToTickFast(slot.offsetSec, targetPpq, conductorTempoMap, conductorCumSec));
  }
  return Math.max(0, Math.round(slot.offsetBeats * targetPpq));
}

export function buildLayerConductorTempoMap(
  activeSlots: MidiSlotConfig[],
  targetPpq: number,
  masterBpmOverride: number | null
): { tempoMap: TempoPoint[]; cumSec: Float64Array } {
  let tempoMap: TempoPoint[];
  if (masterBpmOverride !== null) {
    const bpm = Math.max(20, Math.min(300, masterBpmOverride));
    tempoMap = [{ absTick: 0, mpqn: Math.round(60_000_000 / bpm), bpm }];
  } else {
    const first = activeSlots[0]?.parsed;
    if (first && first.tempoMap.length > 0) {
      const scale = targetPpq / Math.max(1, first.ppq);
      tempoMap = first.tempoMap.map((tp) => ({
        absTick: Math.round(tp.absTick * scale),
        mpqn: tp.mpqn,
        bpm: tp.bpm,
      }));
      if (tempoMap[0].absTick > 0) {
        tempoMap.unshift({
          absTick: 0,
          mpqn: tempoMap[0].mpqn,
          bpm: tempoMap[0].bpm,
        });
      }
    } else {
      tempoMap = [{ absTick: 0, mpqn: 500_000, bpm: 120 }];
    }
  }
  return {
    tempoMap,
    cumSec: buildCumTempoSeconds(targetPpq, tempoMap),
  };
}

export function resolveMasterCutTicks(
  masterCut: MasterCutRange | undefined,
  ppq: number,
  tempoMap: TempoPoint[],
  uncutDurationTicks: number
): { hasCut: boolean; operation: CutOperation; startTick: number; endTick: number; uncutTicks: number } {
  const uncutTicks = Math.max(0, Math.round(uncutDurationTicks));
  if (!masterCut || !masterCut.enabled || uncutTicks <= 0) {
    return {
      hasCut: false,
      operation: 'keep',
      startTick: 0,
      endTick: uncutTicks,
      uncutTicks,
    };
  }

  const cumSec = buildCumTempoSeconds(ppq, tempoMap);
  const sTick = Math.min(uncutTicks, secondsToTickFast(masterCut.startSec, ppq, tempoMap, cumSec));
  const eTickRaw =
    masterCut.endSec !== null && masterCut.endSec !== undefined
      ? secondsToTickFast(masterCut.endSec, ppq, tempoMap, cumSec)
      : uncutTicks;
  const eTick = Math.max(sTick, Math.min(uncutTicks, eTickRaw));

  const hasCut =
    masterCut.operation === 'keep'
      ? sTick > 0 || eTick < uncutTicks
      : eTick > sTick;

  return {
    hasCut,
    operation: masterCut.operation,
    startTick: sTick,
    endTick: eTick,
    uncutTicks,
  };
}

/**
 * Maps a playback timestamp (in the already-cut output timeline) back to the
 * corresponding visual position on the uncut timeline canvas.
 */
export function mapCutPlayerTimeToTimelineTime(
  playerSec: number,
  masterCut: MasterCutRange | undefined,
  uncutTotalSec: number
): number {
  if (!masterCut || !masterCut.enabled || uncutTotalSec <= 0) {
    return Math.max(0, Math.min(uncutTotalSec, playerSec));
  }
  const start = Math.max(0, Math.min(uncutTotalSec, masterCut.startSec));
  const end =
    masterCut.endSec !== null
      ? Math.max(start, Math.min(uncutTotalSec, masterCut.endSec))
      : uncutTotalSec;

  if (masterCut.operation === 'keep') {
    return Math.min(end, start + Math.max(0, playerSec));
  }

  // 'remove': [0..start] then [end..uncutTotalSec]
  if (playerSec < start) {
    return Math.max(0, playerSec);
  }
  return Math.min(uncutTotalSec, playerSec + (end - start));
}

/**
 * Maps a click position on the visual uncut timeline to a seek time in the
 * cut audio sequence.
 */
export function mapTimelineTimeToCutPlayerTime(
  timelineSec: number,
  masterCut: MasterCutRange | undefined,
  uncutTotalSec: number
): number {
  if (!masterCut || !masterCut.enabled || uncutTotalSec <= 0) {
    return Math.max(0, Math.min(uncutTotalSec, timelineSec));
  }
  const start = Math.max(0, Math.min(uncutTotalSec, masterCut.startSec));
  const end =
    masterCut.endSec !== null
      ? Math.max(start, Math.min(uncutTotalSec, masterCut.endSec))
      : uncutTotalSec;

  if (masterCut.operation === 'keep') {
    const clamped = Math.max(start, Math.min(end, timelineSec));
    return clamped - start;
  }

  // 'remove': clicking inside [start..end] jumps to the stitch point (= start)
  if (timelineSec <= start) return Math.max(0, timelineSec);
  if (timelineSec <= end) return start;
  return timelineSec - (end - start);
}

/**
 * Cuts an in-memory array of tick-sorted MIDI events with zero-hanging-note
 * guarantees and automatic Tempo/Program-Change state preservation across cut boundaries.
 */
export function cutEventsList(
  events: MidiEvent[],
  startTick: number,
  endTick: number | null,
  operation: CutOperation = 'keep',
  totalSourceTicks = 0
): { events: MidiEvent[]; durationTicks: number; noteCount: number } {
  const s = Math.max(0, Math.round(startTick));
  const hasFiniteEnd = endTick !== null && Number.isFinite(endTick);
  const e = hasFiniteEnd ? Math.max(s, Math.round(endTick)) : Number.POSITIVE_INFINITY;

  if (operation === 'keep') {
    if (s === 0 && !hasFiniteEnd) {
      let noteCount = 0;
      let maxT = totalSourceTicks;
      const out: MidiEvent[] = [];
      for (const ev of events) {
        if (ev.kind === 'meta' && ev.metaType === 0x2f) continue;
        if (ev.absTick > maxT) maxT = ev.absTick;
        if (ev.kind === 'channel' && ev.statusType === 0x90 && (ev.data2 ?? 0) > 0) {
          noteCount++;
        }
        out.push(ev);
      }
      return { events: out, durationTicks: maxT, noteCount };
    }

    const openNotes = new Uint8Array(2048); // 16 channels * 128 pitches
    const lastPrograms = new Int16Array(16).fill(-1);
    let lastTrackName: MidiMetaEvent | null = null;
    let lastTempo: MidiMetaEvent | null = null;
    let lastTimeSig: MidiMetaEvent | null = null;
    let lastKeySig: MidiMetaEvent | null = null;

    let emittedInitialState = s === 0;
    let hasTrackNameAtZero = false;
    let hasTempoAtZero = false;
    let hasTimeSigAtZero = false;
    let hasKeySigAtZero = false;
    const hasProgramAtZero = new Uint8Array(16);

    const out: MidiEvent[] = [];
    let noteCount = 0;
    let maxOutTick = 0;

    const flushSavedStateAtZero = () => {
      if (emittedInitialState) return;
      emittedInitialState = true;
      if (lastTrackName && !hasTrackNameAtZero) {
        out.push({ ...lastTrackName, absTick: 0, data: new Uint8Array(lastTrackName.data) });
      }
      if (lastTimeSig && !hasTimeSigAtZero) {
        out.push({ ...lastTimeSig, absTick: 0, data: new Uint8Array(lastTimeSig.data) });
      }
      if (lastKeySig && !hasKeySigAtZero) {
        out.push({ ...lastKeySig, absTick: 0, data: new Uint8Array(lastKeySig.data) });
      }
      if (lastTempo && !hasTempoAtZero) {
        out.push({ ...lastTempo, absTick: 0, data: new Uint8Array(lastTempo.data) });
      }
      for (let ch = 0; ch < 16; ch++) {
        if (lastPrograms[ch] >= 0 && !hasProgramAtZero[ch]) {
          out.push({
            kind: 'channel',
            absTick: 0,
            statusType: 0xc0,
            channel: ch,
            data1: lastPrograms[ch],
          });
        }
      }
    };

    for (const ev of events) {
      if (ev.kind === 'meta' && ev.metaType === 0x2f) continue;

      if (ev.absTick < s) {
        if (ev.kind === 'meta') {
          if (ev.metaType === 0x03) lastTrackName = ev;
          else if (ev.metaType === 0x51) lastTempo = ev;
          else if (ev.metaType === 0x58) lastTimeSig = ev;
          else if (ev.metaType === 0x59) lastKeySig = ev;
        } else if (ev.kind === 'channel' && ev.statusType === 0xc0) {
          lastPrograms[ev.channel & 0x0f] = ev.data1 & 0x7f;
        }
        continue;
      }

      if (ev.absTick > e) {
        break;
      }

      const isNoteOn = ev.kind === 'channel' && ev.statusType === 0x90 && (ev.data2 ?? 0) > 0;
      const isNoteOff =
        ev.kind === 'channel' &&
        (ev.statusType === 0x80 || (ev.statusType === 0x90 && (ev.data2 ?? 0) === 0));

      // At exact cutEnd boundary, only allow Note Offs (and no new Note Ons / CCs at exact cutEnd)
      if (hasFiniteEnd && ev.absTick === e && !isNoteOff) {
        continue;
      }

      const outTick = ev.absTick - s;
      if (outTick > 0 && !emittedInitialState) {
        flushSavedStateAtZero();
      }
      if (outTick === 0 && !emittedInitialState) {
        if (ev.kind === 'meta') {
          if (ev.metaType === 0x03) hasTrackNameAtZero = true;
          else if (ev.metaType === 0x51) hasTempoAtZero = true;
          else if (ev.metaType === 0x58) hasTimeSigAtZero = true;
          else if (ev.metaType === 0x59) hasKeySigAtZero = true;
        } else if (ev.kind === 'channel' && ev.statusType === 0xc0) {
          hasProgramAtZero[ev.channel & 0x0f] = 1;
        }
      }

      if (ev.kind === 'channel') {
        const key = ((ev.channel & 0x0f) << 7) | (ev.data1 & 0x7f);
        if (isNoteOn) {
          if (openNotes[key] < 255) openNotes[key]++;
          noteCount++;
        } else if (isNoteOff) {
          if (openNotes[key] === 0) {
            continue; // Drop orphan Note Off from note started before cutStart
          }
          openNotes[key]--;
        }
        out.push({ ...ev, absTick: outTick });
      } else if (ev.kind === 'meta') {
        out.push({ ...ev, absTick: outTick, data: new Uint8Array(ev.data) });
      } else {
        out.push({ ...ev, absTick: outTick, data: new Uint8Array(ev.data) });
      }

      if (outTick > maxOutTick) maxOutTick = outTick;
    }

    flushSavedStateAtZero();

    const endOutTick = hasFiniteEnd ? e - s : Math.max(maxOutTick, Math.max(0, totalSourceTicks - s));
    for (let key = 0; key < 2048; key++) {
      while (openNotes[key] > 0) {
        openNotes[key]--;
        const ch = (key >> 7) & 0x0f;
        const pitch = key & 0x7f;
        const noteOff: MidiChannelEvent = {
          kind: 'channel',
          absTick: endOutTick,
          statusType: 0x80,
          channel: ch,
          data1: pitch,
          data2: 0,
        };
        out.push(noteOff);
      }
    }

    return {
      events: out,
      durationTicks: endOutTick,
      noteCount,
    };
  }

  // operation === 'remove': delete (s, e) and stitch [0..s] + [e..end]
  const gap = hasFiniteEnd ? Math.max(0, e - s) : 0;
  if (gap <= 0) {
    let noteCount = 0;
    let maxT = totalSourceTicks;
    const out: MidiEvent[] = [];
    for (const ev of events) {
      if (ev.kind === 'meta' && ev.metaType === 0x2f) continue;
      if (ev.absTick > maxT) maxT = ev.absTick;
      if (ev.kind === 'channel' && ev.statusType === 0x90 && (ev.data2 ?? 0) > 0) {
        noteCount++;
      }
      out.push(ev);
    }
    return { events: out, durationTicks: maxT, noteCount };
  }

  const openNotes = new Uint8Array(2048);
  const gapPrograms = new Int16Array(16).fill(-1);
  let gapTempo: MidiMetaEvent | null = null;
  let gapTimeSig: MidiMetaEvent | null = null;
  let gapKeySig: MidiMetaEvent | null = null;
  let flushedGapBoundary = false;
  let noteCount = 0;
  let maxOutTick = Math.max(0, totalSourceTicks - gap);
  const out: MidiEvent[] = [];

  const flushOpenNotesAt = (tick: number) => {
    for (let key = 0; key < 2048; key++) {
      while (openNotes[key] > 0) {
        openNotes[key]--;
        out.push({
          kind: 'channel',
          absTick: tick,
          statusType: 0x80,
          channel: (key >> 7) & 0x0f,
          data1: key & 0x7f,
          data2: 0,
        });
      }
    }
  };

  const enterPostGap = () => {
    if (flushedGapBoundary) return;
    flushedGapBoundary = true;
    flushOpenNotesAt(s);
    if (gapTimeSig) out.push({ ...gapTimeSig, absTick: s, data: new Uint8Array(gapTimeSig.data) });
    if (gapKeySig) out.push({ ...gapKeySig, absTick: s, data: new Uint8Array(gapKeySig.data) });
    if (gapTempo) out.push({ ...gapTempo, absTick: s, data: new Uint8Array(gapTempo.data) });
    for (let ch = 0; ch < 16; ch++) {
      if (gapPrograms[ch] >= 0) {
        out.push({
          kind: 'channel',
          absTick: s,
          statusType: 0xc0,
          channel: ch,
          data1: gapPrograms[ch],
        });
      }
    }
  };

  for (const ev of events) {
    if (ev.kind === 'meta' && ev.metaType === 0x2f) continue;

    const isNoteOn = ev.kind === 'channel' && ev.statusType === 0x90 && (ev.data2 ?? 0) > 0;
    const isNoteOff =
      ev.kind === 'channel' &&
      (ev.statusType === 0x80 || (ev.statusType === 0x90 && (ev.data2 ?? 0) === 0));

    // Phase 1: strictly before s, or closing a pre-gap note exactly at s
    if (ev.absTick < s || (ev.absTick === s && isNoteOff)) {
      if (ev.kind === 'channel') {
        const key = ((ev.channel & 0x0f) << 7) | (ev.data1 & 0x7f);
        if (isNoteOn) {
          if (openNotes[key] < 255) openNotes[key]++;
          noteCount++;
        } else if (isNoteOff) {
          if (openNotes[key] === 0) continue;
          openNotes[key]--;
        }
        out.push({ ...ev });
      } else if (ev.kind === 'meta') {
        out.push({ ...ev, data: new Uint8Array(ev.data) });
      } else {
        out.push({ ...ev, data: new Uint8Array(ev.data) });
      }
      if (ev.absTick > maxOutTick) maxOutTick = ev.absTick;
      continue;
    }

    // Phase 2: inside removed region [s, e) (and note-offs at e belonging to removed notes)
    if (ev.absTick < e) {
      if (!flushedGapBoundary) {
        // Flush pre-gap open notes once when entering the gap
        flushOpenNotesAt(s);
      }
      if (ev.kind === 'meta') {
        if (ev.metaType === 0x51) gapTempo = ev;
        else if (ev.metaType === 0x58) gapTimeSig = ev;
        else if (ev.metaType === 0x59) gapKeySig = ev;
      } else if (ev.kind === 'channel' && ev.statusType === 0xc0) {
        gapPrograms[ev.channel & 0x0f] = ev.data1 & 0x7f;
      }
      continue;
    }

    // Phase 3: ev.absTick >= e
    enterPostGap();

    const outTick = Math.max(s, ev.absTick - gap);
    if (ev.kind === 'channel') {
      const key = ((ev.channel & 0x0f) << 7) | (ev.data1 & 0x7f);
      if (isNoteOn) {
        if (openNotes[key] < 255) openNotes[key]++;
        noteCount++;
      } else if (isNoteOff) {
        if (openNotes[key] === 0) continue;
        openNotes[key]--;
      }
      out.push({ ...ev, absTick: outTick });
    } else if (ev.kind === 'meta') {
      out.push({ ...ev, absTick: outTick, data: new Uint8Array(ev.data) });
    } else {
      out.push({ ...ev, absTick: outTick, data: new Uint8Array(ev.data) });
    }
    if (outTick > maxOutTick) maxOutTick = outTick;
  }

  enterPostGap();
  flushOpenNotesAt(maxOutTick);

  return {
    events: out,
    durationTicks: maxOutTick,
    noteCount,
  };
}

/**
 * Low-overhead streaming cut filter used by streamMergeMidiSlots so billion-note
 * files can be trimmed or sliced with ~2 KB flat typed-array state and zero object allocations.
 */
export class StreamingTrackCutState {
  readonly openNotes = new Uint8Array(2048);
  readonly savedPrograms = new Int16Array(16).fill(-1);
  readonly programAtZero = new Uint8Array(16);
  savedTempo: Uint8Array | null = null;
  savedTimeSig: Uint8Array | null = null;
  savedKeySig: Uint8Array | null = null;
  flushedStart = false;
  flushedGap = false;
  hasTempoAtBoundary = false;
  hasTimeSigAtBoundary = false;
  hasKeySigAtBoundary = false;

  constructor(
    readonly operation: CutOperation,
    readonly startTick: number,
    readonly endTick: number,
    readonly hasFiniteEnd: boolean
  ) {}

  get gapTicks(): number {
    return this.operation === 'remove' && this.hasFiniteEnd
      ? Math.max(0, this.endTick - this.startTick)
      : 0;
  }
}

export interface LoopPlan {
  hasLoop: boolean;
  repeatCount: number;
  cycleTicks: number;
  targetEndTicks: number | null;
  finalDurationTicks: number;
}

export function resolveSlotLoopPlan(
  slot: MidiSlotConfig,
  singleCycleTicks: number,
  targetPpq: number
): LoopPlan {
  const cycle = Math.max(0, Math.round(singleCycleTicks));
  const rawReps = Math.max(1, Math.floor(slot.loopCount ?? 1));
  if (cycle <= 0) {
    return {
      hasLoop: false,
      repeatCount: 1,
      cycleTicks: 0,
      targetEndTicks: null,
      finalDurationTicks: 0,
    };
  }

  if (slot.loopEndSec !== undefined && slot.loopEndSec !== null && Number.isFinite(slot.loopEndSec)) {
    const parsed = slot.parsed!;
    const cumSec = buildCumTempoSeconds(parsed.ppq, parsed.tempoMap);
    const scaleFactor = targetPpq / Math.max(1, parsed.ppq);
    const targetTicks = Math.max(
      0,
      Math.round(secondsToTickFast(slot.loopEndSec, parsed.ppq, parsed.tempoMap, cumSec) * scaleFactor)
    );
    const neededReps = Math.max(1, Math.ceil(targetTicks / cycle));
    return {
      hasLoop: neededReps > 1 || targetTicks !== cycle,
      repeatCount: neededReps,
      cycleTicks: cycle,
      targetEndTicks: targetTicks,
      finalDurationTicks: targetTicks,
    };
  }

  return {
    hasLoop: rawReps > 1,
    repeatCount: rawReps,
    cycleTicks: cycle,
    targetEndTicks: null,
    finalDurationTicks: cycle * rawReps,
  };
}

export function resolveMasterLoopPlan(
  options: Partial<Pick<MergeOptions, 'masterLoopCount' | 'masterLoopEndSec' | 'masterLoopTracks'>>,
  singleDurationTicks: number,
  targetPpq: number,
  conductorTempoMap: TempoPoint[]
): LoopPlan {
  const cycle = Math.max(0, Math.round(singleDurationTicks));
  const rawReps = Math.max(1, Math.floor(options.masterLoopCount ?? 1));
  if (cycle <= 0) {
    return {
      hasLoop: false,
      repeatCount: 1,
      cycleTicks: 0,
      targetEndTicks: null,
      finalDurationTicks: 0,
    };
  }

  if (
    options.masterLoopEndSec !== undefined &&
    options.masterLoopEndSec !== null &&
    Number.isFinite(options.masterLoopEndSec)
  ) {
    const cumSec = buildCumTempoSeconds(targetPpq, conductorTempoMap);
    const targetTicks = Math.max(
      0,
      secondsToTickFast(options.masterLoopEndSec, targetPpq, conductorTempoMap, cumSec)
    );
    const neededReps = Math.max(1, Math.ceil(targetTicks / cycle));
    return {
      hasLoop: neededReps > 1 || targetTicks !== cycle,
      repeatCount: neededReps,
      cycleTicks: cycle,
      targetEndTicks: targetTicks,
      finalDurationTicks: targetTicks,
    };
  }

  return {
    hasLoop: rawReps > 1,
    repeatCount: rawReps,
    cycleTicks: cycle,
    targetEndTicks: null,
    finalDurationTicks: cycle * rawReps,
  };
}

/**
 * Repeats a tick-sorted event list `repeatCount` times cleanly (stripping EoT
 * and duplicate Track Name meta events on subsequent cycles) and optionally
 * trims cleanly at `targetEndTicks` with zero hanging notes.
 */
export function repeatEventsList(
  events: MidiEvent[],
  cycleDurationTicks: number,
  repeatCount: number,
  targetEndTicks: number | null = null
): { events: MidiEvent[]; durationTicks: number; noteCount: number } {
  const cycle = Math.max(1, Math.round(cycleDurationTicks));
  const reps = Math.max(1, Math.floor(repeatCount));
  const hasTargetEnd = targetEndTicks !== null && Number.isFinite(targetEndTicks);
  const finalEnd = hasTargetEnd ? Math.max(0, Math.round(targetEndTicks!)) : cycle * reps;

  if (hasTargetEnd && finalEnd === 0) {
    return { events: [], durationTicks: 0, noteCount: 0 };
  }

  const repeated: MidiEvent[] = [];
  let noteCount = 0;

  for (let rep = 0; rep < reps; rep++) {
    const offset = rep * cycle;
    for (const ev of events) {
      if (ev.kind === 'meta' && ev.metaType === 0x2f) continue;
      if (rep > 0 && ev.kind === 'meta' && ev.metaType === 0x03) continue;
      const absTick = ev.absTick + offset;
      if (hasTargetEnd && absTick > finalEnd) continue;

      if (ev.kind === 'channel') {
        if (ev.statusType === 0x90 && (ev.data2 ?? 0) > 0) {
          noteCount++;
        }
        repeated.push({ ...ev, absTick });
      } else {
        repeated.push({ ...ev, absTick, data: new Uint8Array(ev.data) });
      }
    }
  }

  if (hasTargetEnd && finalEnd < reps * cycle) {
    return cutEventsList(repeated, 0, finalEnd, 'keep', reps * cycle);
  }

  return {
    events: repeated,
    durationTicks: finalEnd,
    noteCount,
  };
}
