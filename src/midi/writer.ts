import { MidiEvent, MidiTrack } from './types';

export function encodeVarInt(value: number): number[] {
  let v = Math.max(0, Math.floor(value));
  const buffer = [v & 0x7f];
  v >>= 7;
  while (v > 0) {
    buffer.push((v & 0x7f) | 0x80);
    v >>= 7;
  }
  return buffer.reverse();
}

function pushUint16(out: number[], value: number): void {
  out.push((value >> 8) & 0xff, value & 0xff);
}

function pushUint32(out: number[], value: number): void {
  out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function pushAscii(out: number[], str: string): void {
  for (let i = 0; i < str.length; i++) {
    out.push(str.charCodeAt(i) & 0xff);
  }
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
  return [...events].sort((a, b) => {
    if (a.absTick !== b.absTick) return a.absTick - b.absTick;
    return eventSortPriority(a) - eventSortPriority(b);
  });
}

export function encodeTrackChunk(track: MidiTrack): Uint8Array {
  // Strip any existing End of Track meta events so we emit exactly one clean EOT at the end
  const filtered = track.events.filter((ev) => !(ev.kind === 'meta' && ev.metaType === 0x2f));
  const sorted = sortEventsDeterministically(filtered);

  const body: number[] = [];
  let lastTick = 0;

  // Ensure track name meta event exists if track has a name and doesn't already have one at tick 0
  const hasTrackName = sorted.some((ev) => ev.kind === 'meta' && ev.metaType === 0x03);
  if (track.name && !hasTrackName) {
    const nameBytes = new TextEncoder().encode(track.name);
    body.push(...encodeVarInt(0));
    body.push(0xff, 0x03, ...encodeVarInt(nameBytes.length), ...nameBytes);
  }

  for (const ev of sorted) {
    const tick = Math.max(lastTick, Math.round(ev.absTick));
    const delta = tick - lastTick;
    lastTick = tick;

    body.push(...encodeVarInt(delta));

    if (ev.kind === 'channel') {
      const status = (ev.statusType & 0xf0) | (ev.channel & 0x0f);
      body.push(status, ev.data1 & 0x7f);
      if (ev.statusType !== 0xc0 && ev.statusType !== 0xd0) {
        body.push((ev.data2 ?? 0) & 0x7f);
      }
    } else if (ev.kind === 'meta') {
      body.push(0xff, ev.metaType & 0x7f);
      body.push(...encodeVarInt(ev.data.length));
      for (let i = 0; i < ev.data.length; i++) {
        body.push(ev.data[i]);
      }
    } else if (ev.kind === 'sysex') {
      body.push(ev.statusByte);
      body.push(...encodeVarInt(ev.data.length));
      for (let i = 0; i < ev.data.length; i++) {
        body.push(ev.data[i]);
      }
    }
  }

  // Append clean End of Track (delta 0, FF 2F 00)
  body.push(0x00, 0xff, 0x2f, 0x00);

  const chunk: number[] = [];
  pushAscii(chunk, 'MTrk');
  pushUint32(chunk, body.length);
  for (let i = 0; i < body.length; i++) {
    chunk.push(body[i]);
  }
  return new Uint8Array(chunk);
}

export function writeMidiFile(params: {
  format: 0 | 1;
  ppq: number;
  tracks: MidiTrack[];
}): Uint8Array {
  const { format, ppq, tracks } = params;
  const header: number[] = [];
  pushAscii(header, 'MThd');
  pushUint32(header, 6);
  pushUint16(header, format);
  pushUint16(header, tracks.length);
  pushUint16(header, Math.max(24, Math.min(32767, Math.round(ppq))));

  const encodedTracks = tracks.map((t) => encodeTrackChunk(t));
  const totalBytes = header.length + encodedTracks.reduce((acc, t) => acc + t.length, 0);
  const output = new Uint8Array(totalBytes);

  output.set(header, 0);
  let offset = header.length;
  for (const tBytes of encodedTracks) {
    output.set(tBytes, offset);
    offset += tBytes.length;
  }

  return output;
}
