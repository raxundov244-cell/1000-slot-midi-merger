import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMidiFile } from './parser';
import { encodeVarInt, writeMidiFile } from './writer';
import { mergeMidiSlots } from './merger';
import { DEMO_PRESETS } from './demoTracks';
import {
  buildStreamingPreviewMergeResult,
  createBlobSource,
  createUint8Source,
  streamMergeMidiSlots,
  streamParseMidiSource,
} from './streaming';
import { MergeOptions, MidiSlotConfig } from './types';

function makeSlot(id: number, bytes: Uint8Array, overrides: Partial<MidiSlotConfig> = {}): MidiSlotConfig {
  return {
    id,
    fileName: `slot_${id}.mid`,
    fileSizeBytes: bytes.length,
    parsed: parseMidiFile(bytes),
    error: null,
    enabled: true,
    muted: false,
    solo: false,
    channelOverride: 'original',
    transpose: 0,
    velocityScale: 1,
    offsetBeats: 0,
    ...overrides,
  };
}

function makeEmptySlot(id: number): MidiSlotConfig {
  return {
    id,
    fileName: null,
    fileSizeBytes: 0,
    parsed: null,
    error: null,
    enabled: true,
    muted: false,
    solo: false,
    channelOverride: 'original',
    transpose: 0,
    velocityScale: 1,
    offsetBeats: 0,
  };
}

const DEFAULT_OPTIONS: MergeOptions = {
  mode: 'layer',
  format: 1,
  targetPpq: 480,
  chainGapBeats: 0,
  alignChainToBar: false,
  masterBpmOverride: null,
  preserveDrumChannelTranspose: true,
};

test('encodeVarInt encodes single and multi-byte VLQ values accurately', () => {
  assert.deepEqual(encodeVarInt(0), [0x00]);
  assert.deepEqual(encodeVarInt(0x7f), [0x7f]);
  assert.deepEqual(encodeVarInt(0x80), [0x81, 0x00]);
  assert.deepEqual(encodeVarInt(0x3fff), [0xff, 0x7f]);
  assert.deepEqual(encodeVarInt(0x4000), [0x81, 0x80, 0x00]);
});

test('parseMidiFile rejects invalid files cleanly', () => {
  assert.throws(() => parseMidiFile(new Uint8Array([1, 2, 3])), /too small/i);
  assert.throws(
    () => parseMidiFile(new TextEncoder().encode('RIFF1234WAVEfmt ')),
    /Invalid MIDI header/i
  );
});

test('parseMidiFile decodes MIDI running status accurately', () => {
  // Hand-crafted Type 0 MIDI with running status on Note On (0x90)
  const raw = new Uint8Array([
    // MThd, len 6, format 0, 1 track, 480 ppq
    0x4d, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, 0x01, 0x01, 0xe0,
    // MTrk, len 18
    0x4d, 0x54, 0x72, 0x6b, 0x00, 0x00, 0x00, 0x12,
    // delta 0, Note On ch0 C4 (60) vel 100
    0x00, 0x90, 0x3c, 0x64,
    // delta 120 (0x78), running status Note On ch0 E4 (64) vel 90
    0x78, 0x40, 0x5a,
    // delta 120, running status Note Off via vel 0 C4 (60)
    0x78, 0x3c, 0x00,
    // delta 0, running status Note Off via vel 0 E4 (64)
    0x00, 0x40, 0x00,
    // delta 0, End of Track
    0x00, 0xff, 0x2f, 0x00,
  ]);

  const parsed = parseMidiFile(raw);
  assert.equal(parsed.format, 0);
  assert.equal(parsed.ppq, 480);
  assert.equal(parsed.noteCount, 2);
  assert.equal(parsed.notes[0].pitch, 60);
  assert.equal(parsed.notes[0].durationTick, 240);
  assert.equal(parsed.notes[1].pitch, 64);
  assert.equal(parsed.notes[1].startTick, 120);
  assert.equal(parsed.notes[1].durationTick, 120);
});

test('merges 1,000 simultaneous slots into valid SMF Type 1 with normalized PPQ and channel remapping', () => {
  const slots: MidiSlotConfig[] = [];
  for (let i = 1; i <= 1000; i++) {
    const ppq = i % 2 === 0 ? 960 : 240; // mix different input PPQs!
    const bytes = writeMidiFile({
      format: 0,
      ppq,
      tracks: [
        {
          name: `Part ${i}`,
          events: [
            { kind: 'channel', absTick: 0, statusType: 0x90, channel: 0, data1: 20 + (i % 88), data2: 100 },
            { kind: 'channel', absTick: ppq, statusType: 0x80, channel: 0, data1: 20 + (i % 88), data2: 0 },
          ],
        },
      ],
    });
    slots.push(makeSlot(i, bytes, { channelOverride: (i - 1) % 16 }));
  }

  const merged = mergeMidiSlots(slots, {
    ...DEFAULT_OPTIONS,
    format: 1,
    targetPpq: 480,
  });

  assert.ok(merged !== null);
  assert.equal(merged.activeSlotCount, 1000);
  // 1 conductor track + 1000 slot tracks = 1001 tracks
  assert.equal(merged.parsed.format, 1);
  assert.equal(merged.parsed.trackCount, 1001);
  assert.equal(merged.parsed.ppq, 480);
  assert.equal(merged.parsed.noteCount, 1000);

  // Every note should have normalized duration 480 ticks (1 beat at 480 PPQ)
  for (let i = 0; i < 1000; i++) {
    assert.equal(merged.parsed.notes[i].durationTick, 480);
  }
});

test('merges slots into SMF Type 0 single-track file', () => {
  const drums = DEMO_PRESETS[0].buildBytes();
  const bass = DEMO_PRESETS[1].buildBytes();
  const slots = [makeSlot(1, drums), makeSlot(2, bass), makeEmptySlot(3)];

  const merged = mergeMidiSlots(slots, {
    ...DEFAULT_OPTIONS,
    format: 0,
    targetPpq: 480,
  });

  assert.ok(merged !== null);
  assert.equal(merged.parsed.format, 0);
  assert.equal(merged.parsed.trackCount, 1);
  const expectedNotes = parseMidiFile(drums).noteCount + parseMidiFile(bass).noteCount;
  assert.equal(merged.parsed.noteCount, expectedNotes);
});

test('handles transpose clamping, velocity scaling, and layer beat offsets', () => {
  const bytes = writeMidiFile({
    format: 1,
    ppq: 480,
    tracks: [
      {
        name: 'Test',
        events: [
          { kind: 'channel', absTick: 0, statusType: 0x90, channel: 0, data1: 120, data2: 100 },
          { kind: 'channel', absTick: 480, statusType: 0x80, channel: 0, data1: 120, data2: 0 },
        ],
      },
    ],
  });

  const slot = makeSlot(1, bytes, {
    transpose: 12, // 120 + 12 = 132 -> clamped to 127
    velocityScale: 0.5, // 100 * 0.5 = 50
    offsetBeats: 2, // 2 * 480 = 960
  });

  const merged = mergeMidiSlots([slot], DEFAULT_OPTIONS);
  assert.ok(merged !== null);
  assert.equal(merged.parsed.noteCount, 1);
  assert.equal(merged.parsed.notes[0].pitch, 127);
  assert.equal(merged.parsed.notes[0].velocity, 50);
  assert.equal(merged.parsed.notes[0].startTick, 960);
  assert.equal(merged.parsed.notes[0].durationTick, 480);
});

test('Chain mode sequences slots end-to-end with optional gap', () => {
  const makeTwoBeatNote = (pitch: number) =>
    writeMidiFile({
      format: 0,
      ppq: 480,
      tracks: [
        {
          name: 'Pattern',
          events: [
            { kind: 'channel', absTick: 0, statusType: 0x90, channel: 0, data1: pitch, data2: 90 },
            { kind: 'channel', absTick: 960, statusType: 0x80, channel: 0, data1: pitch, data2: 0 },
          ],
        },
      ],
    });

  const s1 = makeSlot(1, makeTwoBeatNote(60));
  const s2 = makeSlot(2, makeTwoBeatNote(64));

  const merged = mergeMidiSlots([s1, s2], {
    ...DEFAULT_OPTIONS,
    mode: 'chain',
    chainGapBeats: 1, // 480 ticks gap
  });

  assert.ok(merged !== null);
  assert.equal(merged.parsed.noteCount, 2);
  assert.equal(merged.parsed.notes[0].startTick, 0);
  assert.equal(merged.parsed.notes[1].startTick, 960 + 480);
});

test('Solo and Mute isolate or exclude slots correctly', () => {
  const b1 = DEMO_PRESETS[0].buildBytes();
  const b2 = DEMO_PRESETS[1].buildBytes();
  const b3 = DEMO_PRESETS[2].buildBytes();

  const slots = [
    makeSlot(1, b1, { muted: true }),
    makeSlot(2, b2, { solo: true }),
    makeSlot(3, b3, { solo: false }),
  ];

  const merged = mergeMidiSlots(slots, DEFAULT_OPTIONS);
  assert.ok(merged !== null);
  assert.equal(merged.activeSlotCount, 1);
  assert.equal(merged.parsed.noteCount, parseMidiFile(b2).noteCount);
});

test('streaming parser and K-way merger handle >150k note streams without object bloat', async () => {
  // Build a valid Type 0 MIDI with 160,000 notes (~1.28 MB binary)
  const noteTotal = 160_000;
  const notePairBytes = 8; // delta 0 + 90 pitch vel (3) + delta 10 + 80 pitch 0 (4) => 8 bytes/note
  const trackBodyLen = noteTotal * notePairBytes + 4; // + EOT
  const buf = new Uint8Array(14 + 8 + trackBodyLen);

  // MThd
  buf.set([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0], 0);
  // MTrk header
  buf.set([0x4d, 0x54, 0x72, 0x6b], 14);
  buf[18] = (trackBodyLen >>> 24) & 0xff;
  buf[19] = (trackBodyLen >>> 16) & 0xff;
  buf[20] = (trackBodyLen >>> 8) & 0xff;
  buf[21] = trackBodyLen & 0xff;

  let pos = 22;
  for (let i = 0; i < noteTotal; i++) {
    const pitch = 36 + (i % 48);
    // delta 0, Note On ch0
    buf[pos++] = 0x00;
    buf[pos++] = 0x90;
    buf[pos++] = pitch;
    buf[pos++] = 96;
    // delta 15, Note Off ch0
    buf[pos++] = 0x0f;
    buf[pos++] = 0x80;
    buf[pos++] = pitch;
    buf[pos++] = 0x00;
  }
  // EOT
  buf.set([0x00, 0xff, 0x2f, 0x00], pos);

  const blob = new Blob([buf], { type: 'audio/midi' });
  const parsed = await streamParseMidiSource(createBlobSource(blob));

  assert.equal(parsed.isStreaming, true);
  assert.equal(parsed.noteCount, noteTotal);
  assert.ok(parsed.densityGrid && parsed.densityGrid.length > 0);
  assert.ok(parsed.notes.length <= 32_768);

  const slot1: MidiSlotConfig = {
    id: 1,
    fileName: 'massive_160k.mid',
    fileSizeBytes: buf.length,
    sourceBlob: blob,
    parsed,
    error: null,
    enabled: true,
    muted: false,
    solo: false,
    channelOverride: 2, // remap to Ch 3
    transpose: 2,
    velocityScale: 1,
    offsetBeats: 0,
  };

  const b2 = DEMO_PRESETS[0].buildBytes();
  const slot2 = makeSlot(2, b2);

  // Instant O(slots) preview estimation
  const preview = buildStreamingPreviewMergeResult([slot1, slot2], {
    ...DEFAULT_OPTIONS,
    format: 0,
  });
  assert.ok(preview !== null);
  assert.equal(preview.parsed.noteCount, noteTotal + parseMidiFile(b2).noteCount);

  // Full K-way Type 0 streaming binary merge
  const streamOut = await streamMergeMidiSlots([slot1, slot2], {
    ...DEFAULT_OPTIONS,
    format: 0,
    targetPpq: 480,
  });
  assert.ok(streamOut !== null);
  assert.equal(streamOut.noteCount, noteTotal + parseMidiFile(b2).noteCount);
  assert.equal(streamOut.trackCount, 1);

  const outBytes = new Uint8Array(await streamOut.blob.arrayBuffer());
  assert.equal(String.fromCharCode(...outBytes.subarray(0, 4)), 'MThd');

  // Verify small sample using Uint8Source as well
  const parsedSmall = await streamParseMidiSource(createUint8Source(b2));
  assert.equal(parsedSmall.noteCount, parseMidiFile(b2).noteCount);
});

test('streaming parser processes 5,000,000 virtual notes fast with bounded reservoir memory', async () => {
  const noteTotal = 5_000_000;
  const notePairBytes = 8;
  const trackBodyLen = noteTotal * notePairBytes + 4;
  const totalSize = 14 + 8 + trackBodyLen;

  const headerAndMtrk = new Uint8Array([
    0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0,
    0x4d, 0x54, 0x72, 0x6b,
    (trackBodyLen >>> 24) & 0xff,
    (trackBodyLen >>> 16) & 0xff,
    (trackBodyLen >>> 8) & 0xff,
    trackBodyLen & 0xff,
  ]);
  const eot = new Uint8Array([0x00, 0xff, 0x2f, 0x00]);

  const virtualSource = {
    size: totalSize,
    async readSlice(start: number, end: number): Promise<Uint8Array> {
      const s = Math.max(0, Math.min(totalSize, start));
      const e = Math.max(s, Math.min(totalSize, end));
      const out = new Uint8Array(e - s);
      for (let pos = s; pos < e; pos++) {
        if (pos < 22) {
          out[pos - s] = headerAndMtrk[pos];
        } else if (pos >= totalSize - 4) {
          out[pos - s] = eot[pos - (totalSize - 4)];
        } else {
          const bodyPos = pos - 22;
          const noteIdx = Math.floor(bodyPos / 8);
          const rem = bodyPos % 8;
          const pitch = 36 + (noteIdx % 48);
          if (rem === 0) out[pos - s] = 0x00;
          else if (rem === 1) out[pos - s] = 0x90;
          else if (rem === 2) out[pos - s] = pitch;
          else if (rem === 3) out[pos - s] = 96;
          else if (rem === 4) out[pos - s] = 0x0f;
          else if (rem === 5) out[pos - s] = 0x80;
          else if (rem === 6) out[pos - s] = pitch;
          else out[pos - s] = 0x00;
        }
      }
      return out;
    },
  };

  const t0 = performance.now();
  const parsed = await streamParseMidiSource(virtualSource);
  const elapsedMs = performance.now() - t0;

  assert.equal(parsed.isStreaming, true);
  assert.equal(parsed.noteCount, noteTotal);
  assert.ok(parsed.notes.length <= 16_384);
  assert.ok(elapsedMs < 10_000, `Expected 5M notes to parse in <10s, took ${elapsedMs}ms`);
});

test('Tier 1 raw binary copy and Tier 2 single-track transform merge Format 1 accurately', async () => {
  const noteTotal = 70_000; // > STREAMING_NOTE_THRESHOLD so streaming metadata is populated
  const notePairBytes = 8;
  const trackBodyLen = noteTotal * notePairBytes + 4;
  const buf = new Uint8Array(14 + 8 + trackBodyLen);
  buf.set([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0], 0);
  buf.set([0x4d, 0x54, 0x72, 0x6b], 14);
  buf[18] = (trackBodyLen >>> 24) & 0xff;
  buf[19] = (trackBodyLen >>> 16) & 0xff;
  buf[20] = (trackBodyLen >>> 8) & 0xff;
  buf[21] = trackBodyLen & 0xff;

  let pos = 22;
  for (let i = 0; i < noteTotal; i++) {
    const pitch = 40 + (i % 36);
    buf[pos++] = 0x00;
    buf[pos++] = 0x90;
    buf[pos++] = pitch;
    buf[pos++] = 100;
    buf[pos++] = 0x0f;
    buf[pos++] = 0x80;
    buf[pos++] = pitch;
    buf[pos++] = 0x00;
  }
  buf.set([0x00, 0xff, 0x2f, 0x00], pos);

  const blob = new Blob([buf], { type: 'audio/midi' });
  const parsed = await streamParseMidiSource(createBlobSource(blob));
  assert.equal(parsed.trackByteSpans?.[0]?.hasStrippedMeta, false);
  assert.ok((parsed.trackByteSpans?.[0]?.eotPos ?? 0) > 22);

  // Slot 1 uses Tier 1 raw binary pass-through copy (no transforms)
  const rawSlot: MidiSlotConfig = {
    id: 1,
    fileName: 'raw_70k.mid',
    fileSizeBytes: buf.length,
    sourceBlob: blob,
    parsed,
    error: null,
    enabled: true,
    muted: false,
    solo: false,
    channelOverride: 'original',
    transpose: 0,
    velocityScale: 1,
    offsetBeats: 0,
  };

  // Slot 2 uses Tier 2 single-track synchronous transform (channel remap + transpose + offset)
  const txSlot: MidiSlotConfig = {
    ...rawSlot,
    id: 2,
    fileName: 'tx_70k.mid',
    channelOverride: 4,
    transpose: 5,
    velocityScale: 0.5,
    offsetBeats: 2,
  };

  const out = await streamMergeMidiSlots([rawSlot, txSlot], {
    ...DEFAULT_OPTIONS,
    format: 1,
    targetPpq: 480,
  });

  assert.ok(out !== null);
  assert.equal(out.trackCount, 3); // Conductor + 2 slot tracks
  assert.equal(out.noteCount, noteTotal * 2);

  const mergedBytes = new Uint8Array(await out.blob.arrayBuffer());
  const reparsed = parseMidiFile(mergedBytes);
  assert.equal(reparsed.format, 1);
  assert.equal(reparsed.trackCount, 3);
  assert.equal(reparsed.noteCount, noteTotal * 2);
});

test('streaming parser scans 100,000,000 notes at peak speed with flat memory', async () => {
  const noteTotal = 100_000_000;
  const notePairBytes = 8; // 800,000,000 bytes (~800 MB virtual MIDI stream)
  const trackBodyLen = noteTotal * notePairBytes + 4;
  const totalSize = 14 + 8 + trackBodyLen;

  const headerAndMtrk = new Uint8Array([
    0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0,
    0x4d, 0x54, 0x72, 0x6b,
    (trackBodyLen >>> 24) & 0xff,
    (trackBodyLen >>> 16) & 0xff,
    (trackBodyLen >>> 8) & 0xff,
    trackBodyLen & 0xff,
  ]);
  const eot = new Uint8Array([0x00, 0xff, 0x2f, 0x00]);

  // Pre-build a 1 MB aligned block of note pairs so byte generation does not bottleneck the test
  const patternBlock = new Uint8Array(1024 * 1024);
  for (let i = 0; i < patternBlock.length; i += 8) {
    const pitch = 36 + ((i >> 3) % 48);
    patternBlock[i] = 0x00;
    patternBlock[i + 1] = 0x90;
    patternBlock[i + 2] = pitch;
    patternBlock[i + 3] = 96;
    patternBlock[i + 4] = 0x0f;
    patternBlock[i + 5] = 0x80;
    patternBlock[i + 6] = pitch;
    patternBlock[i + 7] = 0x00;
  }

  const virtualSource = {
    size: totalSize,
    async readSlice(start: number, end: number): Promise<Uint8Array> {
      const s = Math.max(0, Math.min(totalSize, start));
      const e = Math.max(s, Math.min(totalSize, end));
      const len = e - s;
      const out = new Uint8Array(len);

      let outPos = 0;
      let filePos = s;

      if (filePos < 22) {
        const take = Math.min(len, 22 - filePos);
        out.set(headerAndMtrk.subarray(filePos, filePos + take), 0);
        outPos += take;
        filePos += take;
      }

      const bodyEnd = totalSize - 4;
      while (outPos < len && filePos < bodyEnd) {
        const patOffset = (filePos - 22) % patternBlock.length;
        const availInBody = bodyEnd - filePos;
        const availInPat = patternBlock.length - patOffset;
        const take = Math.min(len - outPos, availInBody, availInPat);
        out.set(patternBlock.subarray(patOffset, patOffset + take), outPos);
        outPos += take;
        filePos += take;
      }

      if (outPos < len && filePos >= bodyEnd) {
        const eotOff = filePos - bodyEnd;
        const take = Math.min(len - outPos, 4 - eotOff);
        out.set(eot.subarray(eotOff, eotOff + take), outPos);
      }

      return out;
    },
  };

  const t0 = performance.now();
  const parsed = await streamParseMidiSource(virtualSource);
  const elapsedMs = performance.now() - t0;

  assert.equal(parsed.isStreaming, true);
  assert.equal(parsed.noteCount, noteTotal);
  assert.ok(parsed.notes.length <= 8_192);
  assert.ok(elapsedMs < 15_000, `Expected 100M notes to parse in <15s, took ${elapsedMs}ms`);
});
