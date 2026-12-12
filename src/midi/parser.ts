import {
  MidiChannelEvent,
  MidiEvent,
  MidiMetaEvent,
  MidiNote,
  MidiSysExEvent,
  MidiTrack,
  ParsedMidi,
  TempoPoint,
  TimeSignaturePoint,
} from './types';

const DEFAULT_MPQN = 500_000; // 120 BPM

class ByteReader {
  private offset = 0;

  constructor(private readonly data: Uint8Array) {}

  get position(): number {
    return this.offset;
  }

  get remaining(): number {
    return this.data.length - this.offset;
  }

  seek(pos: number): void {
    if (pos < 0 || pos > this.data.length) {
      throw new Error('Unexpected end of MIDI file.');
    }
    this.offset = pos;
  }

  readUint8(): number {
    if (this.offset >= this.data.length) {
      throw new Error('Unexpected end of MIDI data while reading byte.');
    }
    return this.data[this.offset++];
  }

  peekUint8(): number {
    if (this.offset >= this.data.length) {
      throw new Error('Unexpected end of MIDI data while peeking byte.');
    }
    return this.data[this.offset];
  }

  readUint16(): number {
    const b1 = this.readUint8();
    const b2 = this.readUint8();
    return (b1 << 8) | b2;
  }

  readUint32(): number {
    const b1 = this.readUint8();
    const b2 = this.readUint8();
    const b3 = this.readUint8();
    const b4 = this.readUint8();
    return ((b1 << 24) | (b2 << 16) | (b3 << 8) | b4) >>> 0;
  }

  readBytes(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.data.length) {
      throw new Error('Unexpected end of MIDI data while reading chunk bytes.');
    }
    const slice = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return new Uint8Array(slice);
  }

  readAscii(length: number): string {
    const bytes = this.readBytes(length);
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  }

  readVarInt(): number {
    let value = 0;
    for (let i = 0; i < 4; i++) {
      const byte = this.readUint8();
      value = (value << 7) | (byte & 0x7f);
      if ((byte & 0x80) === 0) {
        return value;
      }
    }
    throw new Error('Invalid variable-length quantity in MIDI stream.');
  }
}

function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/\0/g, '').trim();
  } catch {
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] >= 32 && bytes[i] < 127) {
        out += String.fromCharCode(bytes[i]);
      }
    }
    return out.trim();
  }
}

export function buildTempoMap(tracks: MidiTrack[]): TempoPoint[] {
  const rawPoints: TempoPoint[] = [];

  for (const track of tracks) {
    for (const ev of track.events) {
      if (ev.kind === 'meta' && ev.metaType === 0x51 && ev.data.length === 3) {
        const mpqn = (ev.data[0] << 16) | (ev.data[1] << 8) | ev.data[2];
        if (mpqn > 0) {
          rawPoints.push({
            absTick: ev.absTick,
            mpqn,
            bpm: 60_000_000 / mpqn,
          });
        }
      }
    }
  }

  rawPoints.sort((a, b) => a.absTick - b.absTick);

  // Deduplicate same-tick tempo events (keep last at that tick)
  const deduped: TempoPoint[] = [];
  for (const pt of rawPoints) {
    if (deduped.length > 0 && deduped[deduped.length - 1].absTick === pt.absTick) {
      deduped[deduped.length - 1] = pt;
    } else {
      deduped.push(pt);
    }
  }

  if (deduped.length === 0 || deduped[0].absTick > 0) {
    deduped.unshift({
      absTick: 0,
      mpqn: DEFAULT_MPQN,
      bpm: 120,
    });
  }

  return deduped;
}

export function buildCumTempoSeconds(ppq: number, tempoMap: TempoPoint[]): Float64Array {
  const cum = new Float64Array(tempoMap.length);
  if (ppq <= 0 || tempoMap.length === 0) return cum;
  let seconds = 0;
  let lastTick = 0;
  let currentMpqn = tempoMap[0].mpqn;
  for (let i = 0; i < tempoMap.length; i++) {
    const pt = tempoMap[i];
    if (pt.absTick > lastTick) {
      seconds += ((pt.absTick - lastTick) / ppq) * (currentMpqn / 1_000_000);
      lastTick = pt.absTick;
    }
    cum[i] = seconds;
    currentMpqn = pt.mpqn;
  }
  return cum;
}

export function tickToSecondsFast(
  absTick: number,
  ppq: number,
  tempoMap: TempoPoint[],
  cumSec: Float64Array
): number {
  if (absTick <= 0 || ppq <= 0 || tempoMap.length === 0) return 0;
  let lo = 0;
  let hi = tempoMap.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (tempoMap[mid].absTick <= absTick) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const pt = tempoMap[lo];
  return cumSec[lo] + ((absTick - pt.absTick) / ppq) * (pt.mpqn / 1_000_000);
}

export function tickToSeconds(absTick: number, ppq: number, tempoMap: TempoPoint[]): number {
  if (absTick <= 0 || ppq <= 0) return 0;

  let seconds = 0;
  let lastTick = 0;
  let currentMpqn = tempoMap[0]?.mpqn ?? DEFAULT_MPQN;

  for (let i = 0; i < tempoMap.length; i++) {
    const pt = tempoMap[i];
    if (pt.absTick >= absTick) {
      break;
    }
    if (pt.absTick > lastTick) {
      seconds += ((pt.absTick - lastTick) / ppq) * (currentMpqn / 1_000_000);
      lastTick = pt.absTick;
    }
    currentMpqn = pt.mpqn;
  }

  if (absTick > lastTick) {
    seconds += ((absTick - lastTick) / ppq) * (currentMpqn / 1_000_000);
  }

  return seconds;
}

export function extractNotes(tracks: MidiTrack[], ppq: number, tempoMap: TempoPoint[], maxTick: number): MidiNote[] {
  const notes: MidiNote[] = [];

  tracks.forEach((track, trackIndex) => {
    // key: `${channel}:${pitch}` -> FIFO queue of open note-ons
    const openNotes = new Map<string, Array<{ startTick: number; velocity: number }>>();

    for (const ev of track.events) {
      if (ev.kind !== 'channel') continue;

      if (ev.statusType === 0x90 && (ev.data2 ?? 0) > 0) {
        const key = `${ev.channel}:${ev.data1}`;
        let stack = openNotes.get(key);
        if (!stack) {
          stack = [];
          openNotes.set(key, stack);
        }
        stack.push({ startTick: ev.absTick, velocity: ev.data2 ?? 64 });
      } else if (ev.statusType === 0x80 || (ev.statusType === 0x90 && (ev.data2 ?? 0) === 0)) {
        const key = `${ev.channel}:${ev.data1}`;
        const stack = openNotes.get(key);
        if (stack && stack.length > 0) {
          const started = stack.shift()!;
          const endTick = Math.max(started.startTick, ev.absTick);
          const startSec = tickToSeconds(started.startTick, ppq, tempoMap);
          const endSec = tickToSeconds(endTick, ppq, tempoMap);
          notes.push({
            pitch: ev.data1,
            velocity: started.velocity,
            channel: ev.channel,
            startTick: started.startTick,
            durationTick: Math.max(1, endTick - started.startTick),
            startSec,
            durationSec: Math.max(0.02, endSec - startSec),
            trackIndex,
          });
        }
      }
    }

    // Close any unclosed notes cleanly at track/file end
    for (const [key, stack] of openNotes.entries()) {
      const [chStr, pitchStr] = key.split(':');
      const channel = Number(chStr);
      const pitch = Number(pitchStr);
      for (const started of stack) {
        const endTick = Math.max(started.startTick + Math.round(ppq / 4), maxTick);
        const startSec = tickToSeconds(started.startTick, ppq, tempoMap);
        const endSec = tickToSeconds(endTick, ppq, tempoMap);
        notes.push({
          pitch,
          velocity: started.velocity,
          channel,
          startTick: started.startTick,
          durationTick: Math.max(1, endTick - started.startTick),
          startSec,
          durationSec: Math.max(0.02, endSec - startSec),
          trackIndex,
        });
      }
    }
  });

  notes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
  return notes;
}

export function parseMidiFile(bytes: Uint8Array): ParsedMidi {
  if (!(bytes instanceof Uint8Array) || bytes.length < 14) {
    throw new Error('File is too small to be a valid Standard MIDI File.');
  }

  const reader = new ByteReader(bytes);
  const headerId = reader.readAscii(4);
  if (headerId !== 'MThd') {
    throw new Error('Invalid MIDI header: expected "MThd" signature.');
  }

  const headerLength = reader.readUint32();
  if (headerLength < 6) {
    throw new Error(`Invalid MIDI header length (${headerLength}).`);
  }

  const rawFormat = reader.readUint16();
  if (rawFormat !== 0 && rawFormat !== 1 && rawFormat !== 2) {
    throw new Error(`Unsupported MIDI format (${rawFormat}). Expected Type 0, 1, or 2.`);
  }
  const format = rawFormat as 0 | 1 | 2;
  const numTracks = reader.readUint16();
  const division = reader.readUint16();

  if (headerLength > 6) {
    reader.readBytes(headerLength - 6);
  }

  let ppq = 480;
  if ((division & 0x8000) === 0) {
    ppq = division || 480;
  } else {
    // SMPTE time code: negative frames/sec in upper byte, ticks/frame in lower byte
    const smpteFrames = 256 - ((division >> 8) & 0xff);
    const ticksPerFrame = division & 0xff;
    // Approximate equivalent PPQ at 120 BPM (2 beats/sec)
    ppq = Math.max(24, Math.round((smpteFrames * ticksPerFrame) / 2));
  }

  const tracks: MidiTrack[] = [];
  const channelsSet = new Set<number>();
  const timeSignatures: TimeSignaturePoint[] = [];
  let maxTick = 0;

  for (let t = 0; t < numTracks; t++) {
    if (reader.remaining < 8) break;

    let chunkId = reader.readAscii(4);
    let chunkLength = reader.readUint32();

    // Skip non-MTrk chunks safely if present
    while (chunkId !== 'MTrk') {
      const skipEnd = Math.min(bytes.length, reader.position + chunkLength);
      reader.seek(skipEnd);
      if (reader.remaining < 8) {
        chunkId = '';
        break;
      }
      chunkId = reader.readAscii(4);
      chunkLength = reader.readUint32();
    }

    if (chunkId !== 'MTrk') break;

    const trackEnd = Math.min(bytes.length, reader.position + chunkLength);
    const trackReader = new ByteReader(bytes.subarray(reader.position, trackEnd));
    reader.seek(trackEnd);

    const events: MidiEvent[] = [];
    let absTick = 0;
    let runningStatus = 0;
    let trackName = '';

    while (trackReader.remaining > 0) {
      const delta = trackReader.readVarInt();
      absTick += delta;
      if (absTick > maxTick) maxTick = absTick;

      if (trackReader.remaining <= 0) break;

      const peek = trackReader.peekUint8();
      let statusByte: number;

      if ((peek & 0x80) !== 0) {
        statusByte = trackReader.readUint8();
        if (statusByte >= 0x80 && statusByte <= 0xef) {
          runningStatus = statusByte;
        } else if (statusByte === 0xf0 || statusByte === 0xf7 || statusByte === 0xff) {
          runningStatus = 0;
        }
      } else {
        if (runningStatus === 0) {
          throw new Error('Invalid MIDI running status byte encountered.');
        }
        statusByte = runningStatus;
      }

      if (statusByte === 0xff) {
        const metaType = trackReader.readUint8();
        const len = trackReader.readVarInt();
        const data = trackReader.readBytes(len);

        if (metaType === 0x03 && !trackName) {
          trackName = decodeText(data);
        } else if (metaType === 0x58 && data.length >= 2) {
          timeSignatures.push({
            absTick,
            numerator: data[0],
            denominator: Math.pow(2, data[1]),
          });
        }

        const metaEv: MidiMetaEvent = {
          kind: 'meta',
          absTick,
          metaType,
          data,
        };
        events.push(metaEv);

        if (metaType === 0x2f) {
          break;
        }
      } else if (statusByte === 0xf0 || statusByte === 0xf7) {
        const len = trackReader.readVarInt();
        const data = trackReader.readBytes(len);
        const sysexEv: MidiSysExEvent = {
          kind: 'sysex',
          absTick,
          statusByte,
          data,
        };
        events.push(sysexEv);
      } else if (statusByte >= 0x80 && statusByte <= 0xef) {
        const statusType = statusByte & 0xf0;
        const channel = statusByte & 0x0f;
        const data1 = trackReader.readUint8() & 0x7f;
        const hasTwoBytes = statusType !== 0xc0 && statusType !== 0xd0;
        const data2 = hasTwoBytes ? trackReader.readUint8() & 0x7f : undefined;

        channelsSet.add(channel);

        const chEv: MidiChannelEvent = {
          kind: 'channel',
          absTick,
          statusType,
          channel,
          data1,
          data2,
        };
        events.push(chEv);
      } else {
        // Real-time or undefined system common byte; ignore safely
      }
    }

    tracks.push({
      name: trackName || `Track ${t + 1}`,
      events,
    });
  }

  if (tracks.length === 0) {
    throw new Error('No MIDI tracks found in file.');
  }

  const tempoMap = buildTempoMap(tracks);
  const notes = extractNotes(tracks, ppq, tempoMap, maxTick);
  const durationSeconds = tickToSeconds(maxTick, ppq, tempoMap);

  timeSignatures.sort((a, b) => a.absTick - b.absTick);
  if (timeSignatures.length === 0) {
    timeSignatures.push({ absTick: 0, numerator: 4, denominator: 4 });
  }

  return {
    format,
    ppq,
    tracks,
    notes,
    tempoMap,
    timeSignatures,
    initialBpm: Math.round(tempoMap[0].bpm * 10) / 10,
    durationTicks: maxTick,
    durationSeconds,
    channelsUsed: Array.from(channelsSet).sort((a, b) => a - b),
    trackCount: tracks.length,
    noteCount: notes.length,
  };
}
