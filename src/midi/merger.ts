import { buildParsedMidiFromTracks, buildTempoMap, extractNotes, isResetSysexEvent } from './parser';
import {
  buildLayerConductorTempoMap,
  cutEventsList,
  repeatEventsList,
  resolveMasterCutTicks,
  resolveMasterLoopPlan,
  resolveSlotCutTicks,
  resolveSlotLayerOffsetTicks,
  resolveSlotLoopPlan,
} from './cutter';
import {
  MergeOptions,
  MergeResult,
  MergedSlotSpan,
  MidiChannelEvent,
  MidiEvent,
  MidiMetaEvent,
  MidiNote,
  MidiSlotConfig,
  MidiTrack,
} from './types';
import { sortEventsDeterministically, writeMidiFile } from './writer';

function createTempoEvent(absTick: number, bpm: number): MidiMetaEvent {
  const mpqn = Math.max(10_000, Math.min(16_777_215, Math.round(60_000_000 / Math.max(20, Math.min(300, bpm)))));
  return {
    kind: 'meta',
    absTick,
    metaType: 0x51,
    data: new Uint8Array([(mpqn >> 16) & 0xff, (mpqn >> 8) & 0xff, mpqn & 0xff]),
  };
}

const UTF8_ENCODER = new TextEncoder();

function createTrackNameEvent(absTick: number, name: string): MidiMetaEvent {
  return {
    kind: 'meta',
    absTick,
    metaType: 0x03,
    data: UTF8_ENCODER.encode(name),
  };
}

function createCcEvent(absTick: number, channel: number, controller: number, value: number): MidiChannelEvent {
  return {
    kind: 'channel',
    absTick,
    statusType: 0xb0,
    channel: channel & 0x0f,
    data1: controller & 0x7f,
    data2: value & 0x7f,
  };
}

export function resolveIncludedSlots(slots: MidiSlotConfig[]): MidiSlotConfig[] {
  return slots.filter((s) => s.parsed !== null && s.enabled);
}

export function isSlotMuted(slot: MidiSlotConfig, anySoloActive: boolean): boolean {
  return anySoloActive ? !slot.solo : slot.muted;
}

export function resolveActiveSlots(slots: MidiSlotConfig[]): MidiSlotConfig[] {
  const loadedAndEnabled = resolveIncludedSlots(slots);
  const anySolo = loadedAndEnabled.some((s) => s.solo);
  if (anySolo) {
    return loadedAndEnabled.filter((s) => s.solo);
  }
  return loadedAndEnabled.filter((s) => !s.muted);
}

export function applySlotPatch(
  slots: MidiSlotConfig[],
  slotIndex: number,
  patch: Partial<MidiSlotConfig>
): MidiSlotConfig[] {
  if (!slots[slotIndex]) return slots;
  const next = [...slots];
  next[slotIndex] = { ...next[slotIndex], ...patch };
  return next;
}

export function clearAllSlotMutes(slots: MidiSlotConfig[]): MidiSlotConfig[] {
  let changed = false;
  const next = slots.map((s) => {
    if (!s.muted) return s;
    changed = true;
    return { ...s, muted: false };
  });
  return changed ? next : slots;
}

export type SlotMuteSnapshot = Map<number, { muted: boolean; solo: boolean }>;

export function muteAllLoadedSlots(slots: MidiSlotConfig[]): {
  slots: MidiSlotConfig[];
  snapshot: SlotMuteSnapshot;
} {
  const snapshot: SlotMuteSnapshot = new Map();
  let changed = false;
  const next = slots.map((s) => {
    if (!s.parsed || !s.enabled) return s;
    snapshot.set(s.id, { muted: s.muted, solo: s.solo });
    if (s.muted && !s.solo) return s;
    changed = true;
    return { ...s, muted: true, solo: false };
  });
  return { slots: changed ? next : slots, snapshot };
}

export function restoreSlotMuteSnapshot(
  slots: MidiSlotConfig[],
  snapshot: SlotMuteSnapshot
): MidiSlotConfig[] {
  let changed = false;
  const next = slots.map((s) => {
    const saved = snapshot.get(s.id);
    if (!saved) return s;
    if (s.muted === saved.muted && s.solo === saved.solo) return s;
    changed = true;
    return { ...s, muted: saved.muted, solo: saved.solo };
  });
  return changed ? next : slots;
}

function resolveTargetPpq(activeSlots: MidiSlotConfig[], option: MergeOptions['targetPpq']): number {
  if (option !== 'auto') return option;
  let maxPpq = 480;
  for (const slot of activeSlots) {
    if (slot.parsed && slot.parsed.ppq > maxPpq) {
      maxPpq = slot.parsed.ppq;
    }
  }
  return maxPpq;
}

export function buildMutedChannelRemap(
  slot: MidiSlotConfig,
  activeUsedChannels: ReadonlySet<number>
): { channelMap: Map<number, number>; silentChannels: number[]; sharedChannels: number[] } {
  const channelMap = new Map<number, number>();
  const silentSet = new Set<number>();
  const sharedSet = new Set<number>();

  const srcChannels = new Set<number>();
  if (slot.channelOverride !== 'original') {
    srcChannels.add(slot.channelOverride);
  } else if (slot.parsed) {
    for (const ch of slot.parsed.channelsUsed) {
      srcChannels.add(ch);
    }
  }
  if (srcChannels.size === 0) {
    srcChannels.add(0);
  }

  for (const ch of srcChannels) {
    if (!activeUsedChannels.has(ch)) {
      channelMap.set(ch, ch);
      silentSet.add(ch);
    } else if (ch !== 9) {
      let freeCh: number | null = null;
      for (let cand = 15; cand >= 0; cand--) {
        if (cand !== 9 && !activeUsedChannels.has(cand)) {
          freeCh = cand;
          break;
        }
      }
      if (freeCh !== null) {
        channelMap.set(ch, freeCh);
        silentSet.add(freeCh);
      } else {
        channelMap.set(ch, ch);
        sharedSet.add(ch);
      }
    } else {
      channelMap.set(ch, ch);
      sharedSet.add(ch);
    }
  }

  return {
    channelMap,
    silentChannels: Array.from(silentSet),
    sharedChannels: Array.from(sharedSet),
  };
}

function transformEventForSlot(
  ev: MidiEvent,
  scaleFactor: number,
  tickOffset: number,
  slot: MidiSlotConfig,
  preserveDrumChannelTranspose: boolean,
  muted = false,
  mutedChannelMap: ReadonlyMap<number, number> | null = null,
  sharedMutedChannels: ReadonlySet<number> | null = null
): MidiEvent | null {
  const absTick =
    scaleFactor === 1 && tickOffset === 0
      ? ev.absTick
      : Math.max(0, Math.round(ev.absTick * scaleFactor) + tickOffset);

  if (ev.kind === 'sysex') {
    if (muted && isResetSysexEvent(ev.statusByte, ev.data)) {
      return null;
    }
    if (absTick === ev.absTick) {
      return ev;
    }
    return {
      kind: 'sysex',
      absTick,
      statusByte: ev.statusByte,
      data: ev.data,
    };
  }

  if (ev.kind === 'channel') {
    if (muted && ev.statusType === 0xb0 && (ev.data1 === 7 || ev.data1 === 11 || ev.data1 === 121)) {
      return null;
    }

    const baseChannel = slot.channelOverride === 'original' ? ev.channel : slot.channelOverride;
    const channel = mutedChannelMap?.get(baseChannel) ?? baseChannel;
    let data1 = ev.data1;
    let data2 = ev.data2;

    const isNoteEvent = ev.statusType === 0x80 || ev.statusType === 0x90 || ev.statusType === 0xa0;
    const isDrumChannel = baseChannel === 9 || (slot.channelOverride === 'original' && ev.channel === 9);

    if (isNoteEvent && slot.transpose !== 0) {
      if (!(preserveDrumChannelTranspose && isDrumChannel)) {
        data1 = Math.max(0, Math.min(127, ev.data1 + slot.transpose));
      }
    }

    if (ev.statusType === 0x90 && ev.data2 !== undefined && ev.data2 > 0) {
      if (muted && sharedMutedChannels?.has(channel)) {
        // Shared un-isolatable channel (e.g. Ch 10 drums shared with an active drum slot):
        // drop velocity to 1 so it cannot blast at full volume while leaving the active channel untouched.
        data2 = 1;
      } else if (slot.velocityScale !== 1) {
        data2 = Math.max(1, Math.min(127, Math.round(ev.data2 * slot.velocityScale)));
      }
    }

    if (absTick === ev.absTick && channel === ev.channel && data1 === ev.data1 && data2 === ev.data2) {
      return ev;
    }

    return {
      kind: 'channel',
      absTick,
      statusType: ev.statusType,
      channel,
      data1,
      data2,
    };
  }

  if (absTick === ev.absTick) {
    return ev;
  }

  return {
    kind: 'meta',
    absTick,
    metaType: ev.metaType,
    data: ev.data,
  };
}

export function mergeMidiSlots(slots: MidiSlotConfig[], options: MergeOptions): MergeResult | null {
  const includedSlots = resolveIncludedSlots(slots);
  if (includedSlots.length === 0) {
    return null;
  }

  const anySolo = includedSlots.some((s) => s.solo);
  const slotMutedFlags = includedSlots.map((s) => isSlotMuted(s, anySolo));
  const activeSlots = includedSlots.filter((_, i) => !slotMutedFlags[i]);
  const tempoReferenceSlots = activeSlots.length > 0 ? activeSlots : includedSlots;
  const firstActiveSlotIdx = slotMutedFlags.findIndex((m) => !m);
  const conductorTempoSlotIdx = firstActiveSlotIdx >= 0 ? firstActiveSlotIdx : 0;

  const activeUsedChannels = new Set<number>();
  for (const s of activeSlots) {
    if (s.channelOverride !== 'original') {
      activeUsedChannels.add(s.channelOverride);
    } else if (s.parsed) {
      for (const ch of s.parsed.channelsUsed) {
        activeUsedChannels.add(ch);
      }
    }
  }

  const targetPpq = resolveTargetPpq(includedSlots, options.targetPpq);
  const layerConductor = buildLayerConductorTempoMap(
    tempoReferenceSlots,
    targetPpq,
    options.masterBpmOverride
  );
  const conductorEvents: MidiEvent[] = [];
  const slotTracks: MidiTrack[] = [];
  const slotSpans: MergedSlotSpan[] = [];
  const slotSilentChannels: number[][] = [];

  let chainCursorTick = 0;
  let uncutMaxDurationTick = 0;

  if (options.masterBpmOverride !== null) {
    conductorEvents.push(createTempoEvent(0, options.masterBpmOverride));
  }

  includedSlots.forEach((slot, idx) => {
    const isMuted = slotMutedFlags[idx];
    const mutedRemap = isMuted ? buildMutedChannelRemap(slot, activeUsedChannels) : null;
    const sharedMutedSet =
      mutedRemap && mutedRemap.sharedChannels.length > 0 ? new Set(mutedRemap.sharedChannels) : null;
    const parsed = slot.parsed!;
    const scaleFactor = targetPpq / parsed.ppq;
    const slotCut = resolveSlotCutTicks(slot, scaleFactor, targetPpq);
    const scaledDuration = slotCut.durationTicks;

    let tickOffset = 0;
    if (options.mode === 'layer') {
      tickOffset = resolveSlotLayerOffsetTicks(
        slot,
        targetPpq,
        layerConductor.tempoMap,
        layerConductor.cumSec
      );
    } else {
      tickOffset = chainCursorTick;
      if (options.alignChainToBar && idx > 0) {
        const ts = parsed.timeSignatures[0] ?? { numerator: 4, denominator: 4 };
        const barTicks = Math.max(targetPpq, Math.round(targetPpq * ts.numerator * (4 / ts.denominator)));
        const rem = tickOffset % barTicks;
        if (rem !== 0) {
          tickOffset += barTicks - rem;
        }
      }
    }

    // Scale all events in this slot to targetPpq starting at tick 0 so per-slot cuts preserve tempo/programs accurately
    const localSlotEvents: MidiEvent[] = [];
    for (const srcTrack of parsed.tracks) {
      for (const ev of srcTrack.events) {
        if (ev.kind === 'meta' && (ev.metaType === 0x2f || ev.metaType === 0x03)) {
          continue;
        }
        const transformed = transformEventForSlot(
          ev,
          scaleFactor,
          0,
          slot,
          options.preserveDrumChannelTranspose,
          isMuted,
          mutedRemap?.channelMap ?? null,
          sharedMutedSet
        );
        if (transformed) {
          localSlotEvents.push(transformed);
        }
      }
    }

    const sortedLocal = sortEventsDeterministically(localSlotEvents);
    const trimmedLocal = slotCut.hasCut
      ? cutEventsList(
          sortedLocal,
          slotCut.startTick,
          slotCut.endTick,
          'keep',
          Math.round(parsed.durationTicks * scaleFactor)
        ).events
      : sortedLocal;

    const slotLoop = resolveSlotLoopPlan(slot, scaledDuration, targetPpq);
    const finalLocalEvents = slotLoop.hasLoop
      ? sortEventsDeterministically(
          repeatEventsList(
            trimmedLocal,
            slotLoop.cycleTicks,
            slotLoop.repeatCount,
            slotLoop.targetEndTicks
          ).events
        )
      : trimmedLocal;
    const finalSlotDuration = slotLoop.finalDurationTicks;

    const thisSlotEvents: MidiEvent[] = [];
    const thisSlotChannels = new Set<number>();
    let thisSlotHasTempo = false;
    let noteCount = 0;

    for (const ev of finalLocalEvents) {
      const placedEv: MidiEvent =
        ev.absTick + tickOffset === ev.absTick ? ev : { ...ev, absTick: ev.absTick + tickOffset };

      if (placedEv.kind === 'meta') {
        if (placedEv.metaType === 0x51 || placedEv.metaType === 0x58 || placedEv.metaType === 0x59) {
          if (options.masterBpmOverride !== null && placedEv.metaType === 0x51) {
            continue;
          }
          if (options.mode === 'layer' && idx !== conductorTempoSlotIdx) {
            continue;
          }
          if (placedEv.metaType === 0x51) {
            thisSlotHasTempo = true;
          }
          conductorEvents.push(placedEv);
          continue;
        }
      }

      if (placedEv.kind === 'channel') {
        thisSlotChannels.add(placedEv.channel);
        if (placedEv.statusType === 0x90 && (placedEv.data2 ?? 0) > 0) {
          noteCount++;
        }
      }
      thisSlotEvents.push(placedEv);
    }

    // Silence muted slot channels via CC 7 = 0 & CC 11 = 0 (already isolated from active channels)
    const silentChList: number[] = [];
    if (isMuted) {
      const chCandidates = new Set<number>(mutedRemap?.silentChannels ?? []);
      for (const ch of thisSlotChannels) {
        if (!activeUsedChannels.has(ch)) {
          chCandidates.add(ch);
        }
      }
      for (const ch of chCandidates) {
        silentChList.push(ch);
        thisSlotEvents.push(createCcEvent(0, ch, 7, 0));
        thisSlotEvents.push(createCcEvent(0, ch, 11, 0));
        if (tickOffset > 0) {
          thisSlotEvents.push(createCcEvent(tickOffset, ch, 7, 0));
          thisSlotEvents.push(createCcEvent(tickOffset, ch, 11, 0));
        }
      }
    }
    slotSilentChannels.push(silentChList);

    // In Chain mode, ensure each chained slot explicitly asserts its initial BPM at its start tick
    if (options.mode === 'chain' && options.masterBpmOverride === null && !thisSlotHasTempo) {
      conductorEvents.push(createTempoEvent(tickOffset, parsed.initialBpm));
    }

    const cleanLabel = (slot.fileName || `Slot ${slot.id}`).replace(/\.(mid|midi)$/i, '');
    const trackName = `S${String(slot.id).padStart(2, '0')} ${cleanLabel}${isMuted ? ' [MUTED]' : ''}`;

    const sortedSlotEvents = sortEventsDeterministically(thisSlotEvents);
    const spanEndTick = tickOffset + Math.max(finalSlotDuration, 0);
    if (spanEndTick > uncutMaxDurationTick) {
      uncutMaxDurationTick = spanEndTick;
    }

    slotSpans.push({
      slotId: slot.id,
      fileName: slot.fileName || `Slot ${slot.id}`,
      startTick: tickOffset,
      endTick: spanEndTick,
      noteCount,
      channelOverride: slot.channelOverride,
      muted: isMuted,
      activeTrackIndex: options.format === 1 ? idx + 1 : 0,
    });

    if (options.format === 1) {
      slotTracks.push({
        name: trackName,
        events: [createTrackNameEvent(0, trackName), ...sortedSlotEvents],
      });
    } else {
      slotTracks.push({
        name: trackName,
        events: sortedSlotEvents,
      });
    }

    if (options.mode === 'chain') {
      const gapTicks = Math.max(0, Math.round(options.chainGapBeats * targetPpq));
      chainCursorTick = spanEndTick + gapTicks;
    }
  });

  // Ensure default tempo at tick 0 if none exists
  const hasTempoAtZero = conductorEvents.some((e) => e.kind === 'meta' && e.metaType === 0x51 && e.absTick === 0);
  if (!hasTempoAtZero) {
    const fallbackBpm = options.masterBpmOverride ?? tempoReferenceSlots[0].parsed!.initialBpm ?? 120;
    conductorEvents.unshift(createTempoEvent(0, fallbackBpm));
  }

  let conductorTrack: MidiTrack = {
    name: 'Conductor & Tempo',
    events: sortEventsDeterministically([
      createTrackNameEvent(0, 'Conductor & Tempo'),
      ...conductorEvents,
    ]),
  };

  let workingSlotTracks: MidiTrack[] = slotTracks;
  let postCutDurationTick = uncutMaxDurationTick;

  // Apply Master Timeline Cut if enabled
  const uncutTempoMap = buildTempoMap([conductorTrack]);
  const masterCut = resolveMasterCutTicks(options.masterCut, targetPpq, uncutTempoMap, uncutMaxDurationTick);
  if (masterCut.hasCut) {
    const applyCutToTrack = (
      trk: MidiTrack,
      isConductor: boolean,
      silentChs: number[] = []
    ): { track: MidiTrack; dur: number; noteCount: number } => {
      const cutRes = cutEventsList(
        trk.events,
        masterCut.startTick,
        masterCut.endTick,
        masterCut.operation,
        uncutMaxDurationTick
      );
      const evs = cutRes.events;
      if (isConductor) {
        if (!evs.some((e) => e.kind === 'meta' && e.metaType === 0x03 && e.absTick === 0)) {
          evs.unshift(createTrackNameEvent(0, trk.name));
        }
        if (!evs.some((e) => e.kind === 'meta' && e.metaType === 0x51 && e.absTick === 0)) {
          const fallbackBpm = options.masterBpmOverride ?? tempoReferenceSlots[0].parsed!.initialBpm ?? 120;
          evs.unshift(createTempoEvent(0, fallbackBpm));
        }
      } else {
        if (options.format === 1 && trk.name) {
          if (!evs.some((e) => e.kind === 'meta' && e.metaType === 0x03 && e.absTick === 0)) {
            evs.unshift(createTrackNameEvent(0, trk.name));
          }
        }
        for (const ch of silentChs) {
          evs.push(createCcEvent(0, ch, 7, 0));
          evs.push(createCcEvent(0, ch, 11, 0));
        }
      }
      return {
        track: { name: trk.name, events: sortEventsDeterministically(evs) },
        dur: cutRes.durationTicks,
        noteCount: cutRes.noteCount,
      };
    };

    const condCut = applyCutToTrack(conductorTrack, true);
    conductorTrack = condCut.track;
    postCutDurationTick = condCut.dur;
    workingSlotTracks = workingSlotTracks.map((trk, i) => {
      const res = applyCutToTrack(trk, false, slotSilentChannels[i]);
      slotSpans[i].noteCount = res.noteCount;
      return res.track;
    });
  }

  // Apply Master Whole-Sequence Loop (supporting repeatCount, masterLoopEndSec, and first-N masterLoopTracks)
  const postCutTempoMap = buildTempoMap([conductorTrack]);
  const masterLoop = resolveMasterLoopPlan(options, postCutDurationTick, targetPpq, postCutTempoMap);
  if (masterLoop.hasLoop) {
    const unmutedCount = activeSlots.length;
    const tracksLimit =
      options.masterLoopTracks !== undefined &&
      options.masterLoopTracks !== null &&
      options.masterLoopTracks >= 1
        ? Math.min(Math.floor(options.masterLoopTracks), Math.max(1, unmutedCount || workingSlotTracks.length))
        : workingSlotTracks.length;

    const repeatedCond = repeatEventsList(
      conductorTrack.events,
      masterLoop.cycleTicks,
      masterLoop.repeatCount,
      masterLoop.targetEndTicks
    ).events;
    if (!repeatedCond.some((e) => e.kind === 'meta' && e.metaType === 0x03 && e.absTick === 0)) {
      repeatedCond.unshift(createTrackNameEvent(0, conductorTrack.name));
    }
    if (!repeatedCond.some((e) => e.kind === 'meta' && e.metaType === 0x51 && e.absTick === 0)) {
      const fallbackBpm = options.masterBpmOverride ?? tempoReferenceSlots[0].parsed!.initialBpm ?? 120;
      repeatedCond.unshift(createTempoEvent(0, fallbackBpm));
    }
    conductorTrack = {
      name: conductorTrack.name,
      events: sortEventsDeterministically(repeatedCond),
    };

    let activeOrdinal = 0;
    workingSlotTracks = workingSlotTracks.map((trk, idx) => {
      const isMuted = slotMutedFlags[idx];
      if (isMuted) return trk;
      const ord = activeOrdinal++;
      if (ord >= tracksLimit) return trk;
      const repRes = repeatEventsList(
        trk.events,
        masterLoop.cycleTicks,
        masterLoop.repeatCount,
        masterLoop.targetEndTicks
      );
      const repEvs = repRes.events;
      if (options.format === 1 && trk.name) {
        if (!repEvs.some((e) => e.kind === 'meta' && e.metaType === 0x03 && e.absTick === 0)) {
          repEvs.unshift(createTrackNameEvent(0, trk.name));
        }
      }
      slotSpans[idx].noteCount = repRes.noteCount;
      slotSpans[idx].endTick = masterLoop.finalDurationTicks;
      return {
        name: trk.name,
        events: sortEventsDeterministically(repEvs),
      };
    });
  }

  let outputTracks: MidiTrack[];
  if (options.format === 0) {
    const stripTrackName = (evs: MidiEvent[]) =>
      evs.filter((e) => !(e.kind === 'meta' && e.metaType === 0x03));
    const allSilentSet = new Set<number>();
    for (const chs of slotSilentChannels) {
      for (const ch of chs) allSilentSet.add(ch);
    }
    const allSilentList = Array.from(allSilentSet);
    const reassertEvents: MidiEvent[] = [];
    if (allSilentList.length > 0) {
      const resetTicks = new Set<number>();
      for (let i = 0; i < workingSlotTracks.length; i++) {
        if (slotMutedFlags[i]) continue;
        for (const ev of workingSlotTracks[i].events) {
          if (ev.kind === 'sysex' && isResetSysexEvent(ev.statusByte, ev.data)) {
            resetTicks.add(ev.absTick);
          } else if (ev.kind === 'channel' && ev.statusType === 0xb0 && ev.data1 === 121 && allSilentSet.has(ev.channel)) {
            resetTicks.add(ev.absTick);
          }
        }
      }
      for (const tick of resetTicks) {
        for (const ch of allSilentList) {
          reassertEvents.push(createCcEvent(tick, ch, 7, 0));
          reassertEvents.push(createCcEvent(tick, ch, 11, 0));
        }
      }
    }
    const combinedEvents = sortEventsDeterministically([
      createTrackNameEvent(0, 'Merged MIDI (Type 0)'),
      ...stripTrackName(conductorTrack.events),
      ...workingSlotTracks.flatMap((t) => stripTrackName(t.events)),
      ...reassertEvents,
    ]);
    outputTracks = [
      {
        name: 'Merged MIDI (Type 0)',
        events: combinedEvents,
      },
    ];
  } else {
    outputTracks = [conductorTrack, ...workingSlotTracks];
  }

  const bytes = writeMidiFile({
    format: options.format,
    ppq: targetPpq,
    tracks: outputTracks,
  });

  const parsed = buildParsedMidiFromTracks(options.format, targetPpq, outputTracks);

  const mutedSlotCount = includedSlots.length - activeSlots.length;
  let playbackNotes: MidiNote[];
  if (mutedSlotCount === 0) {
    playbackNotes = parsed.notes;
  } else if (activeSlots.length === 0) {
    playbackNotes = [];
  } else if (options.format === 1) {
    const mutedTrackIndices = new Set<number>();
    slotMutedFlags.forEach((m, idx) => {
      if (m) mutedTrackIndices.add(idx + 1);
    });
    playbackNotes = parsed.notes.filter((n) => !mutedTrackIndices.has(n.trackIndex));
  } else {
    const activeOnlyEvents = sortEventsDeterministically([
      ...conductorTrack.events,
      ...workingSlotTracks.filter((_, i) => !slotMutedFlags[i]).flatMap((t) => t.events),
    ]);
    playbackNotes = extractNotes(
      [{ name: 'Active Playback', events: activeOnlyEvents }],
      targetPpq,
      parsed.tempoMap,
      parsed.durationTicks
    );
  }

  return {
    bytes,
    parsed,
    targetPpq,
    activeSlotCount: activeSlots.length,
    mutedSlotCount,
    activeNoteCount: playbackNotes.length,
    playbackNotes,
    slotSpans,
  };
}
