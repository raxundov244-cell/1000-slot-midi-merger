import { MidiEvent, MidiTrack } from './types';

const UTF8_ENCODER = new TextEncoder();

export function encodeVarInt(value: number): number[] {
  let v = Math.max(0, Math.floor(value));
  const buffer = [v & 0x7f];
  v >>>= 7;
  while (v > 0) {
    buffer.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  return buffer.reverse();
}

function writeVarInt(buf: Uint8Array, pos: number, value: number): number {
  let v = value > 0 ? Math.floor(value) : 0;
  if (v < 0x80) {
    buf[pos] = v;
    return pos + 1;
  }
  if (v < 0x4000) {
    buf[pos] = ((v >>> 7) & 0x7f) | 0x80;
    buf[pos + 1] = v & 0x7f;
    return pos + 2;
  }
  if (v < 0x200000) {
    buf[pos] = ((v >>> 14) & 0x7f) | 0x80;
    buf[pos + 1] = ((v >>> 7) & 0x7f) | 0x80;
    buf[pos + 2] = v & 0x7f;
    return pos + 3;
  }
  buf[pos] = ((v >>> 21) & 0x7f) | 0x80;
  buf[pos + 1] = ((v >>> 14) & 0x7f) | 0x80;
  buf[pos + 2] = ((v >>> 7) & 0x7f) | 0x80;
  buf[pos + 3] = v & 0x7f;
  return pos + 4;
}

export function eventSortPriority(ev: MidiEvent): number {
  if (ev.kind === 'meta') {
    if (ev.metaType === 0x03) return 0; // Track name first
    if (ev.metaType === 0x58 || ev.metaType === 0x59) return 1; // Time/Key Sig
    if (ev.metaType === 0x51) return 2; // Tempo
    if (ev.metaType === 0x2f) return 99; // End of track always last
    return 3;
  }
  if (ev.kind === 'sysex') return 4;
  // Channel events: Note Off before Control/Program Change before Note On
  if (ev.statusType === 0x80 || (ev.statusType === 0x90 && (ev.data2 ?? 0) === 0)) {
    return 5;
  }
  if (ev.statusType === 0xc0) return 6; // Program Change before controllers & notes
  if (ev.statusType === 0xb0) return 7; // Control Change
  if (ev.statusType === 0x90) return 8; // Note On
  return 9;
}

export function sortEventsDeterministically(events: MidiEvent[]): MidiEvent[] {
  const len = events.length;
  if (len <= 1) return events.slice();

  let alreadySorted = true;
  let prevTick = events[0].absTick;
  let prevPrio = eventSortPriority(events[0]);
  for (let i = 1; i < len; i++) {
    const ev = events[i];
    const t = ev.absTick;
    if (t < prevTick) {
      alreadySorted = false;
      break;
    }
    const p = eventSortPriority(ev);
    if (t === prevTick && p < prevPrio) {
      alreadySorted = false;
      break;
    }
    prevTick = t;
    prevPrio = p;
  }
  if (alreadySorted) return events.slice();

  return [...events].sort((a, b) => {
    if (a.absTick !== b.absTick) return a.absTick - b.absTick;
    return eventSortPriority(a) - eventSortPriority(b);
  });
}

function sortAndStripEot(events: MidiEvent[]): MidiEvent[] {
  let hasEot = false;
  let alreadySorted = true;
  let prevTick = -Infinity;
  let prevPrio = -Infinity;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev.kind === 'meta' && ev.metaType === 0x2f) {
      hasEot = true;
      continue;
    }
    const t = ev.absTick;
    const p = eventSortPriority(ev);
    if (t < prevTick || (t === prevTick && p < prevPrio)) {
      alreadySorted = false;
    }
    prevTick = t;
    prevPrio = p;
  }

  const target = hasEot
    ? events.filter((ev) => !(ev.kind === 'meta' && ev.metaType === 0x2f))
    : events;
  if (alreadySorted) return target;
  return [...target].sort((a, b) => {
    if (a.absTick !== b.absTick) return a.absTick - b.absTick;
    return eventSortPriority(a) - eventSortPriority(b);
  });
}

export function encodeTrackChunk(track: MidiTrack): Uint8Array {
  const sorted = sortAndStripEot(track.events);
  const nameBytes =
    track.name && !sorted.some((ev) => ev.kind === 'meta' && ev.metaType === 0x03)
      ? UTF8_ENCODER.encode(track.name)
      : null;

  // Estimate capacity upfront: 8-byte MTrk header + name + max ~8 bytes per channel event + EOT
  let capacity = 64 + (nameBytes ? nameBytes.length + 8 : 0) + sorted.length * 8;
  for (let i = 0; i < sorted.length; i++) {
    const ev = sorted[i];
    if (ev.kind !== 'channel') {
      capacity += ev.data.length + 8;
    }
  }

  let buf = new Uint8Array(capacity);
  // Reserve 8 bytes for 'MTrk' + uint32 byteLength
  buf[0] = 0x4d;
  buf[1] = 0x54;
  buf[2] = 0x72;
  buf[3] = 0x6b;
  let pos = 8;

  const ensure = (needed: number) => {
    if (pos + needed <= buf.length) return;
    const nextCap = Math.max(buf.length * 2, pos + needed + 64);
    const grown = new Uint8Array(nextCap);
    grown.set(buf.subarray(0, pos), 0);
    buf = grown;
  };

  if (nameBytes) {
    ensure(8 + nameBytes.length);
    pos = writeVarInt(buf, pos, 0);
    buf[pos++] = 0xff;
    buf[pos++] = 0x03;
    pos = writeVarInt(buf, pos, nameBytes.length);
    buf.set(nameBytes, pos);
    pos += nameBytes.length;
  }

  let lastTick = 0;
  for (let i = 0; i < sorted.length; i++) {
    const ev = sorted[i];
    const tick = Math.max(lastTick, Math.round(ev.absTick));
    const delta = tick - lastTick;
    lastTick = tick;

    if (ev.kind === 'channel') {
      ensure(8);
      pos = writeVarInt(buf, pos, delta);
      const status = (ev.statusType & 0xf0) | (ev.channel & 0x0f);
      buf[pos++] = status;
      buf[pos++] = ev.data1 & 0x7f;
      if (ev.statusType !== 0xc0 && ev.statusType !== 0xd0) {
        buf[pos++] = (ev.data2 ?? 0) & 0x7f;
      }
    } else if (ev.kind === 'meta') {
      ensure(11 + ev.data.length);
      pos = writeVarInt(buf, pos, delta);
      buf[pos++] = 0xff;
      buf[pos++] = ev.metaType & 0x7f;
      pos = writeVarInt(buf, pos, ev.data.length);
      buf.set(ev.data, pos);
      pos += ev.data.length;
    } else {
      ensure(10 + ev.data.length);
      pos = writeVarInt(buf, pos, delta);
      buf[pos++] = ev.statusByte;
      pos = writeVarInt(buf, pos, ev.data.length);
      buf.set(ev.data, pos);
      pos += ev.data.length;
    }
  }

  // Append clean End of Track (delta 0, FF 2F 00)
  ensure(4);
  buf[pos++] = 0x00;
  buf[pos++] = 0xff;
  buf[pos++] = 0x2f;
  buf[pos++] = 0x00;

  const bodyLength = pos - 8;
  buf[4] = (bodyLength >>> 24) & 0xff;
  buf[5] = (bodyLength >>> 16) & 0xff;
  buf[6] = (bodyLength >>> 8) & 0xff;
  buf[7] = bodyLength & 0xff;

  return buf.subarray(0, pos);
}

export function writeMidiFile(params: {
  format: 0 | 1;
  ppq: number;
  tracks: MidiTrack[];
}): Uint8Array {
  const { format, ppq, tracks } = params;
  const clampedPpq = Math.max(24, Math.min(32767, Math.round(ppq)));
  const encodedTracks = new Array<Uint8Array>(tracks.length);
  let totalBytes = 14;
  for (let i = 0; i < tracks.length; i++) {
    const chunk = encodeTrackChunk(tracks[i]);
    encodedTracks[i] = chunk;
    totalBytes += chunk.length;
  }

  const output = new Uint8Array(totalBytes);
  // MThd header (14 bytes)
  output[0] = 0x4d;
  output[1] = 0x54;
  output[2] = 0x68;
  output[3] = 0x64;
  output[4] = 0x00;
  output[5] = 0x00;
  output[6] = 0x00;
  output[7] = 0x06;
  output[8] = (format >> 8) & 0xff;
  output[9] = format & 0xff;
  output[10] = (tracks.length >> 8) & 0xff;
  output[11] = tracks.length & 0xff;
  output[12] = (clampedPpq >> 8) & 0xff;
  output[13] = clampedPpq & 0xff;

  let offset = 14;
  for (let i = 0; i < encodedTracks.length; i++) {
    const tBytes = encodedTracks[i];
    output.set(tBytes, offset);
    offset += tBytes.length;
  }

  return output;
}
