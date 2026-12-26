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
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false });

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
    if (this.offset + 2 > this.data.length) {
      throw new Error('Unexpected end of MIDI data while reading uint16.');
    }
    const d = this.data;
    const o = this.offset;
    this.offset = o + 2;
    return (d[o] << 8) | d[o + 1];
  }

  readUint32(): number {
    if (this.offset + 4 > this.data.length) {
      throw new Error('Unexpected end of MIDI data while reading uint32.');
    }
    const d = this.data;
    const o = this.offset;
    this.offset = o + 4;
    return ((d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]) >>> 0;
  }

  readBytes(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.data.length) {
      throw new Error('Unexpected end of MIDI data while reading chunk bytes.');
    }
    const slice = this.data.slice(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  readAscii(length: number): string {
    if (length < 0 || this.offset + length > this.data.length) {
      throw new Error('Unexpected end of MIDI data while reading ASCII.');
    }
    const d = this.data;
    const start = this.offset;
    this.offset = start + length;
    let out = '';
    for (let i = 0; i < length; i++) {
      out += String.fromCharCode(d[start + i]);
    }
    return out;
  }

  readVarInt(): number {
    const d = this.data;
    if (this.offset >= d.length) {
      throw new Error('Unexpected end of MIDI data while reading byte.');
    }
    let byte = d[this.offset++];
    if ((byte & 0x80) === 0) {
      return byte;
    }
    let value = byte & 0x7f;
    for (let i = 1; i < 4; i++) {
      if (this.offset >= d.length) {
        throw new Error('Unexpected end of MIDI data while reading byte.');
      }
      byte = d[this.offset++];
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
    return UTF8_DECODER.decode(bytes).replace(/\0/g, '').trim();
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

export function isResetSysexEvent(statusByte: number, data: Uint8Array): boolean {
  if (statusByte !== 0xf0 || data.length < 5) return false;
  // Universal Non-Realtime GM System On / Off / GM2 System On: F0 7E <id> 09 01|02|03 F7
  if (data[0] === 0x7e && data[2] === 0x09 && (data[3] === 0x01 || data[3] === 0x02 || data[3] === 0x03)) {
    return true;
  }
  // Roland GS Reset: F0 41 <id> 42 12 40 00 7F 00 <chk> F7
  if (
    data.length >= 9 &&
    data[0] === 0x41 &&
    data[2] === 0x42 &&
    data[3] === 0x12 &&
    data[4] === 0x40 &&
    data[5] === 0x00 &&
    data[6] === 0x7f &&
    data[7] === 0x00
  ) {
    return true;
  }
  // Yamaha XG System On: F0 43 <id> 4C 00 00 7E 00 F7
  if (
    data.length >= 7 &&
    data[0] === 0x43 &&
    data[2] === 0x4c &&
    data[3] === 0x00 &&
    data[4] === 0x00 &&
    data[5] === 0x7e &&
    data[6] === 0x00
  ) {
    return true;
  }
  return false;
}

export function extractNotes(tracks: MidiTrack[], ppq: number, tempoMap: TempoPoint[], maxTick: number): MidiNote[] {
  const notes: MidiNote[] = [];
  const singleTempo = tempoMap.length === 1;
  const singleSecPerTick = singleTempo && ppq > 0 ? tempoMap[0].mpqn / 1_000_000 / ppq : 0;
  const cumSec = singleTempo ? null : buildCumTempoSeconds(ppq, tempoMap);

  const toSec = (tick: number): number => {
    if (tick <= 0 || ppq <= 0) return 0;
    if (singleTempo) return tick * singleSecPerTick;
    return tickToSecondsFast(tick, ppq, tempoMap, cumSec!);
  };

  // Key: (channel << 7) | pitch (0..2047) -> FIFO queue of open note-ons (reused across tracks)
  const openNotes = new Map<number, Array<{ startTick: number; velocity: number; muted: boolean }>>();
  const chVolume = new Uint8Array(16);
  const chExpression = new Uint8Array(16);

  for (let trackIndex = 0; trackIndex < tracks.length; trackIndex++) {
    const track = tracks[trackIndex];
    const events = track.events;
    const isTrackMuted = /\[MUTED\]/i.test(track.name ?? '');
    openNotes.clear();
    chVolume.fill(127);
    chExpression.fill(127);

    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (ev.kind === 'sysex') {
        if (isResetSysexEvent(ev.statusByte, ev.data)) {
          chVolume.fill(127);
          chExpression.fill(127);
        }
        continue;
      }
      if (ev.kind !== 'channel') continue;

      const ch = ev.channel & 0x0f;
      if (ev.statusType === 0xb0) {
        if (ev.data1 === 7) {
          chVolume[ch] = ev.data2 ?? 0;
        } else if (ev.data1 === 11) {
          chExpression[ch] = ev.data2 ?? 0;
        } else if (ev.data1 === 121) {
          chVolume[ch] = 127;
          chExpression[ch] = 127;
        }
        continue;
      }

      if (ev.statusType === 0x90 && (ev.data2 ?? 0) > 0) {
        const key = (ch << 7) | (ev.data1 & 0x7f);
        let stack = openNotes.get(key);
        if (!stack) {
          stack = [];
          openNotes.set(key, stack);
        }
        const isMutedByState = isTrackMuted || chVolume[ch] === 0 || chExpression[ch] === 0;
        stack.push({ startTick: ev.absTick, velocity: ev.data2 ?? 64, muted: isMutedByState });
      } else if (ev.statusType === 0x80 || (ev.statusType === 0x90 && (ev.data2 ?? 0) === 0)) {
        const key = (ch << 7) | (ev.data1 & 0x7f);
        const stack = openNotes.get(key);
        if (stack && stack.length > 0) {
          const started = stack.length === 1 ? stack.pop()! : stack.shift()!;
          const endTick = ev.absTick > started.startTick ? ev.absTick : started.startTick;
          const startSec = toSec(started.startTick);
          const endSec = toSec(endTick);
          const note: MidiNote = {
            pitch: ev.data1,
            velocity: started.velocity,
            channel: ev.channel,
            startTick: started.startTick,
            durationTick: Math.max(1, endTick - started.startTick),
            startSec,
            durationSec: Math.max(0.02, endSec - startSec),
            trackIndex,
          };
          if (started.muted) {
            note.muted = true;
          }
          notes.push(note);
        }
      }
    }

    // Close any unclosed notes cleanly at track/file end
    if (openNotes.size > 0) {
      for (const [key, stack] of openNotes.entries()) {
        if (stack.length === 0) continue;
        const channel = (key >>> 7) & 0x0f;
        const pitch = key & 0x7f;
        for (let j = 0; j < stack.length; j++) {
          const started = stack[j];
          const endTick = Math.max(started.startTick + Math.round(ppq / 4), maxTick);
          const startSec = toSec(started.startTick);
          const endSec = toSec(endTick);
          const note: MidiNote = {
            pitch,
            velocity: started.velocity,
            channel,
            startTick: started.startTick,
            durationTick: Math.max(1, endTick - started.startTick),
            startSec,
            durationSec: Math.max(0.02, endSec - startSec),
            trackIndex,
          };
          if (started.muted) {
            note.muted = true;
          }
          notes.push(note);
        }
      }
    }
  }

  let isSorted = true;
  for (let i = 1; i < notes.length; i++) {
    const a = notes[i - 1];
    const b = notes[i];
    if (a.startTick > b.startTick || (a.startTick === b.startTick && a.pitch > b.pitch)) {
      isSorted = false;
      break;
    }
  }
  if (!isSorted) {
    notes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);
  }
  return notes;
}

export function buildParsedMidiFromTracks(
  format: 0 | 1 | 2,
  ppq: number,
  tracks: MidiTrack[]
): ParsedMidi {
  const channelsSet = new Set<number>();
  const timeSignatures: TimeSignaturePoint[] = [];
  let maxTick = 0;

  for (let t = 0; t < tracks.length; t++) {
    const events = tracks[t].events;
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (ev.absTick > maxTick) maxTick = ev.absTick;
      if (ev.kind === 'channel') {
        channelsSet.add(ev.channel);
      } else if (ev.kind === 'meta' && ev.metaType === 0x58 && ev.data.length >= 2) {
        timeSignatures.push({
          absTick: ev.absTick,
          numerator: ev.data[0],
          denominator: Math.pow(2, ev.data[1]),
        });
      }
    }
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
