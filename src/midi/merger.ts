import { parseMidiFile } from './parser';
import {
  MergeOptions,
  MergeResult,
  MergedSlotSpan,
  MidiEvent,
  MidiMetaEvent,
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

function createTrackNameEvent(absTick: number, name: string): MidiMetaEvent {
  return {
    kind: 'meta',
    absTick,
    metaType: 0x03,
    data: new TextEncoder().encode(name),
  };
}

export function resolveActiveSlots(slots: MidiSlotConfig[]): MidiSlotConfig[] {
  const loadedAndEnabled = slots.filter((s) => s.parsed !== null && s.enabled);
  const anySolo = loadedAndEnabled.some((s) => s.solo);
  if (anySolo) {
    return loadedAndEnabled.filter((s) => s.solo);
  }
  return loadedAndEnabled.filter((s) => !s.muted);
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

function transformEventForSlot(
  ev: MidiEvent,
  scaleFactor: number,
  tickOffset: number,
  slot: MidiSlotConfig,
  preserveDrumChannelTranspose: boolean
): MidiEvent {
  const absTick = Math.max(0, Math.round(ev.absTick * scaleFactor) + tickOffset);

  if (ev.kind === 'channel') {
    const channel = slot.channelOverride === 'original' ? ev.channel : slot.channelOverride;
    let data1 = ev.data1;
    let data2 = ev.data2;

    const isNoteEvent = ev.statusType === 0x80 || ev.statusType === 0x90 || ev.statusType === 0xa0;
    const isDrumChannel = channel === 9 || (slot.channelOverride === 'original' && ev.channel === 9);

    if (isNoteEvent && slot.transpose !== 0) {
      if (!(preserveDrumChannelTranspose && isDrumChannel)) {
        data1 = Math.max(0, Math.min(127, ev.data1 + slot.transpose));
      }
    }

    if (ev.statusType === 0x90 && ev.data2 !== undefined && ev.data2 > 0 && slot.velocityScale !== 1) {
      data2 = Math.max(1, Math.min(127, Math.round(ev.data2 * slot.velocityScale)));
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

  if (ev.kind === 'meta') {
    return {
      kind: 'meta',
      absTick,
      metaType: ev.metaType,
      data: new Uint8Array(ev.data),
    };
  }

  return {
    kind: 'sysex',
    absTick,
    statusByte: ev.statusByte,
    data: new Uint8Array(ev.data),
  };
}

export function mergeMidiSlots(slots: MidiSlotConfig[], options: MergeOptions): MergeResult | null {
  const activeSlots = resolveActiveSlots(slots);
  if (activeSlots.length === 0) {
    return null;
  }

  const targetPpq = resolveTargetPpq(activeSlots, options.targetPpq);
  const conductorEvents: MidiEvent[] = [];
  const slotTracks: MidiTrack[] = [];
  const slotSpans: MergedSlotSpan[] = [];

  let chainCursorTick = 0;

  if (options.masterBpmOverride !== null) {
    conductorEvents.push(createTempoEvent(0, options.masterBpmOverride));
  }

  activeSlots.forEach((slot, idx) => {
    const parsed = slot.parsed!;
    const scaleFactor = targetPpq / parsed.ppq;
    const scaledDuration = Math.round(parsed.durationTicks * scaleFactor);

    let tickOffset = 0;
    if (options.mode === 'layer') {
      tickOffset = Math.max(0, Math.round(slot.offsetBeats * targetPpq));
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

    const thisSlotEvents: MidiEvent[] = [];
    let thisSlotHasTempo = false;
    let noteCount = 0;

    for (const srcTrack of parsed.tracks) {
      for (const ev of srcTrack.events) {
        if (ev.kind === 'meta') {
          if (ev.metaType === 0x2f) continue; // EOT handled by writer
          if (ev.metaType === 0x03) continue; // Track names rebuilt cleanly per merged track

          // Route tempo (0x51) & time signature (0x58) & key sig (0x59) to conductor track
          if (ev.metaType === 0x51 || ev.metaType === 0x58 || ev.metaType === 0x59) {
            if (options.masterBpmOverride !== null && ev.metaType === 0x51) {
              continue;
            }
            // In layer mode, only adopt tempo/time signature from the first active slot to prevent conflicts
            if (options.mode === 'layer' && idx > 0) {
              continue;
            }
            if (ev.metaType === 0x51) {
              thisSlotHasTempo = true;
            }
            conductorEvents.push(
              transformEventForSlot(ev, scaleFactor, tickOffset, slot, options.preserveDrumChannelTranspose)
            );
            continue;
          }
        }

        const transformed = transformEventForSlot(
          ev,
          scaleFactor,
          tickOffset,
          slot,
          options.preserveDrumChannelTranspose
        );

        if (transformed.kind === 'channel' && transformed.statusType === 0x90 && (transformed.data2 ?? 0) > 0) {
          noteCount++;
        }

        thisSlotEvents.push(transformed);
      }
    }

    // In Chain mode, ensure each chained slot explicitly asserts its initial BPM at its start tick
    if (options.mode === 'chain' && options.masterBpmOverride === null && !thisSlotHasTempo) {
      conductorEvents.push(createTempoEvent(tickOffset, parsed.initialBpm));
    }

    const cleanLabel = (slot.fileName || `Slot ${slot.id}`).replace(/\.(mid|midi)$/i, '');
    const trackName = `S${String(slot.id).padStart(2, '0')} ${cleanLabel}`;

    const sortedSlotEvents = sortEventsDeterministically(thisSlotEvents);
    const spanEndTick = tickOffset + Math.max(scaledDuration, 0);

    slotSpans.push({
      slotId: slot.id,
      fileName: slot.fileName || `Slot ${slot.id}`,
      startTick: tickOffset,
      endTick: spanEndTick,
      noteCount,
      channelOverride: slot.channelOverride,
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
    const fallbackBpm = options.masterBpmOverride ?? activeSlots[0].parsed!.initialBpm ?? 120;
    conductorEvents.unshift(createTempoEvent(0, fallbackBpm));
  }

  let outputTracks: MidiTrack[];
  if (options.format === 0) {
    const combinedEvents = sortEventsDeterministically([
      createTrackNameEvent(0, 'Merged MIDI (Type 0)'),
      ...conductorEvents,
      ...slotTracks.flatMap((t) => t.events),
    ]);
    outputTracks = [
      {
        name: 'Merged MIDI (Type 0)',
        events: combinedEvents,
      },
    ];
  } else {
    const conductorTrack: MidiTrack = {
      name: 'Conductor & Tempo',
      events: sortEventsDeterministically([
        createTrackNameEvent(0, 'Conductor & Tempo'),
        ...conductorEvents,
      ]),
    };
    outputTracks = [conductorTrack, ...slotTracks];
  }

  const bytes = writeMidiFile({
    format: options.format,
    ppq: targetPpq,
    tracks: outputTracks,
  });

  const parsed = parseMidiFile(bytes);

  return {
    bytes,
    parsed,
    targetPpq,
    activeSlotCount: activeSlots.length,
    slotSpans,
  };
}
