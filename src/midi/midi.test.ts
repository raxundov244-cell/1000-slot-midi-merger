import test from 'node:test';
import assert from 'node:assert/strict';
import { buildParsedMidiFromTracks, parseMidiFile } from './parser';
import { encodeVarInt, writeMidiFile } from './writer';
import {
  applySlotPatch,
  clearAllSlotMutes,
  mergeMidiSlots,
  muteAllLoadedSlots,
  restoreSlotMuteSnapshot,
} from './merger';
import { DEMO_PRESETS } from './demoTracks';
import {
  buildStreamingPreviewMergeResult,
  createBlobSource,
  createUint8Source,
  streamMergeMidiSlots,
  streamParseMidiSource,
} from './streaming';
import {
  cutEventsList,
  mapCutPlayerTimeToTimelineTime,
  mapTimelineTimeToCutPlayerTime,
  repeatEventsList,
  resolveMasterLoopPlan,
  resolveSlotLoopPlan,
} from './cutter';
import { formatClockTime, parseClockTime } from './timecode';
import {
  buildOriginalVelocityMap,
  buildTimelineTrackLanes,
  buildVisualTimelineSpans,
  computeNoteDisplayAlpha,
  computeVariableRowWindow,
} from './timelineView';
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
    cutStartBeats: 0,
    cutEndBeats: null,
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
    cutStartBeats: 0,
    cutEndBeats: null,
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
  masterCut: {
    enabled: false,
    operation: 'keep',
    startSec: 0,
    endSec: null,
  },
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

test('Solo and Mute silence non-selected slots in playback while preserving all tracks in exported MIDI', () => {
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
  assert.equal(merged.mutedSlotCount, 2);
  assert.equal(merged.activeNoteCount, parseMidiFile(b2).noteCount);
  assert.equal(merged.playbackNotes?.length, parseMidiFile(b2).noteCount);
  assert.equal(merged.parsed.trackCount, 4); // Conductor + all 3 slots
  assert.equal(
    merged.parsed.noteCount,
    parseMidiFile(b1).noteCount + parseMidiFile(b2).noteCount + parseMidiFile(b3).noteCount
  );
  assert.ok(merged.parsed.tracks[1].name.includes('[MUTED]'));
  assert.ok(!merged.parsed.tracks[2].name.includes('[MUTED]'));
  assert.ok(merged.parsed.tracks[3].name.includes('[MUTED]'));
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
    cutStartBeats: 0,
    cutEndBeats: null,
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
    cutStartBeats: 0,
    cutEndBeats: null,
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

test('cutEventsList trims keep/remove ranges cleanly with zero hanging notes and preserves programs', () => {
  const bytes = writeMidiFile({
    format: 0,
    ppq: 480,
    tracks: [
      {
        name: 'Lead',
        events: [
          { kind: 'channel', absTick: 0, statusType: 0xc0, channel: 1, data1: 42 },
          // Note 1 crosses cutStart (0..600)
          { kind: 'channel', absTick: 0, statusType: 0x90, channel: 1, data1: 60, data2: 100 },
          { kind: 'channel', absTick: 600, statusType: 0x80, channel: 1, data1: 60, data2: 0 },
          // Note 2 fully inside [480..1440] (500..900)
          { kind: 'channel', absTick: 500, statusType: 0x90, channel: 1, data1: 64, data2: 95 },
          { kind: 'channel', absTick: 900, statusType: 0x80, channel: 1, data1: 64, data2: 0 },
          // Note 3 starts inside and crosses cutEnd (1000..1800)
          { kind: 'channel', absTick: 1000, statusType: 0x90, channel: 1, data1: 67, data2: 90 },
          { kind: 'channel', absTick: 1800, statusType: 0x80, channel: 1, data1: 67, data2: 0 },
        ],
      },
    ],
  });
  const parsed = parseMidiFile(bytes);

  // Keep [480 .. 1440] -> length 960, keeps Note 2 and Note 3 (clamped at 960), preserves Prog 42 at 0
  const keepRes = cutEventsList(parsed.tracks[0].events, 480, 1440, 'keep', 1800);
  assert.equal(keepRes.durationTicks, 960);
  assert.equal(keepRes.noteCount, 2);
  const hasProg = keepRes.events.some(
    (e) => e.kind === 'channel' && e.statusType === 0xc0 && e.data1 === 42 && e.absTick === 0
  );
  assert.equal(hasProg, true);
  // Every Note On must have a closing Note Off
  const ons = keepRes.events.filter((e) => e.kind === 'channel' && e.statusType === 0x90 && (e.data2 ?? 0) > 0);
  const offs = keepRes.events.filter((e) => e.kind === 'channel' && e.statusType === 0x80);
  assert.equal(ons.length, 2);
  assert.equal(offs.length, 2);
  assert.equal(offs[1].absTick, 960);

  // Remove [480 .. 1440] (gap 960) -> Note 1 closed cleanly at 480, Note 3 orphan off at 1800 dropped
  const removeRes = cutEventsList(parsed.tracks[0].events, 480, 1440, 'remove', 1800);
  const remOns = removeRes.events.filter((e) => e.kind === 'channel' && e.statusType === 0x90 && (e.data2 ?? 0) > 0);
  const remOffs = removeRes.events.filter((e) => e.kind === 'channel' && e.statusType === 0x80);
  assert.equal(remOns.length, 1);
  assert.equal(remOffs.length, 1);
  assert.equal(remOffs[0].absTick, 480);
});

test('mergeMidiSlots applies per-slot trimming and master keep/remove cuts accurately', () => {
  const bytes = writeMidiFile({
    format: 0,
    ppq: 480,
    tracks: [
      {
        name: 'Phrase',
        events: [
          // 4 beats (1 note per beat at 120 BPM = 2.0s total)
          { kind: 'channel', absTick: 0, statusType: 0x90, channel: 0, data1: 60, data2: 90 },
          { kind: 'channel', absTick: 480, statusType: 0x80, channel: 0, data1: 60, data2: 0 },
          { kind: 'channel', absTick: 480, statusType: 0x90, channel: 0, data1: 62, data2: 90 },
          { kind: 'channel', absTick: 960, statusType: 0x80, channel: 0, data1: 62, data2: 0 },
          { kind: 'channel', absTick: 960, statusType: 0x90, channel: 0, data1: 64, data2: 90 },
          { kind: 'channel', absTick: 1440, statusType: 0x80, channel: 0, data1: 64, data2: 0 },
          { kind: 'channel', absTick: 1440, statusType: 0x90, channel: 0, data1: 65, data2: 90 },
          { kind: 'channel', absTick: 1920, statusType: 0x80, channel: 0, data1: 65, data2: 0 },
        ],
      },
    ],
  });

  // Per-slot cut beats [1 .. 3] -> keeps pitch 62 and 64 shifted to 0..960
  const trimmedSlot = makeSlot(1, bytes, { cutStartBeats: 1, cutEndBeats: 3 });
  const slotTrimMerged = mergeMidiSlots([trimmedSlot], DEFAULT_OPTIONS);
  assert.ok(slotTrimMerged);
  assert.equal(slotTrimMerged.parsed.noteCount, 2);
  assert.equal(slotTrimMerged.parsed.notes[0].pitch, 62);
  assert.equal(slotTrimMerged.parsed.notes[0].startTick, 0);
  assert.equal(slotTrimMerged.parsed.notes[1].pitch, 64);

  // Master cut 'remove' middle [0.5s .. 1.5s] (beats 1..3) -> keeps beat 0..1 (pitch 60) and beat 3..4 (pitch 65)
  const fullSlot = makeSlot(1, bytes);
  const masterRemoveMerged = mergeMidiSlots([fullSlot], {
    ...DEFAULT_OPTIONS,
    masterCut: {
      enabled: true,
      operation: 'remove',
      startSec: 0.5,
      endSec: 1.5,
    },
  });
  assert.ok(masterRemoveMerged);
  assert.equal(masterRemoveMerged.parsed.noteCount, 2);
  assert.equal(masterRemoveMerged.parsed.notes[0].pitch, 60);
  assert.equal(masterRemoveMerged.parsed.notes[1].pitch, 65);
  assert.equal(masterRemoveMerged.parsed.notes[1].startTick, 480);
});

test('streamMergeMidiSlots cuts massive streaming MIDI cleanly with early termination', async () => {
  const noteTotal = 70_000; // 15 ticks each note -> 1,050,000 ticks (~1093.75s at 120 BPM)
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
    const pitch = 48 + (i % 24);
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

  const streamSlot: MidiSlotConfig = {
    id: 1,
    fileName: 'stream_cut.mid',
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
    cutStartBeats: 0,
    cutEndBeats: null,
  };

  // Master cut keep [1.0s .. 3.0s] at 120 BPM (960 ticks .. 2880 ticks, 15 ticks/note => 128 notes)
  const out = await streamMergeMidiSlots([streamSlot], {
    ...DEFAULT_OPTIONS,
    format: 1,
    masterCut: {
      enabled: true,
      operation: 'keep',
      startSec: 1.0,
      endSec: 3.0,
    },
  });

  assert.ok(out !== null);
  assert.equal(out.noteCount, 128);
  const reparsed = parseMidiFile(new Uint8Array(await out.blob.arrayBuffer()));
  assert.equal(reparsed.noteCount, 128);
  assert.ok(reparsed.durationSeconds <= 2.1);
});

test('timeline/player cut coordinate mapping round-trips keep and remove modes', () => {
  const keepCut = { enabled: true, operation: 'keep' as const, startSec: 2, endSec: 6 };
  assert.equal(mapCutPlayerTimeToTimelineTime(1.5, keepCut, 10), 3.5);
  assert.equal(mapTimelineTimeToCutPlayerTime(3.5, keepCut, 10), 1.5);

  const removeCut = { enabled: true, operation: 'remove' as const, startSec: 2, endSec: 6 };
  assert.equal(mapCutPlayerTimeToTimelineTime(1.0, removeCut, 10), 1.0);
  assert.equal(mapCutPlayerTimeToTimelineTime(3.0, removeCut, 10), 7.0);
  assert.equal(mapTimelineTimeToCutPlayerTime(7.0, removeCut, 10), 3.0);
});

test('parseClockTime and formatClockTime parse and round-trip M:SS, MM:SS, H:MM:SS, and sub-seconds', () => {
  assert.equal(parseClockTime('8:18'), 498);
  assert.equal(parseClockTime('10:55'), 655);
  assert.equal(parseClockTime('0:04.5'), 4.5);
  assert.equal(parseClockTime('1:02:30'), 3750);
  assert.equal(parseClockTime('45'), 45);
  assert.equal(parseClockTime(':30'), 30);
  assert.equal(parseClockTime('bad'), null);
  assert.equal(parseClockTime('-1:00'), null);

  assert.equal(formatClockTime(498), '8:18');
  assert.equal(formatClockTime(655), '10:55');
  assert.equal(formatClockTime(4.5), '0:04.5');
  assert.equal(formatClockTime(3725), '1:02:05');
});

test('mergeMidiSlots trims and places slots by exact seconds (cutStartSec, cutEndSec, offsetSec)', () => {
  // 120 BPM (2 beats/sec): 1 note every 1.0s (480*2 = 960 ticks) from 0s to 4s
  const bytes = writeMidiFile({
    format: 0,
    ppq: 480,
    tracks: [
      {
        name: 'SecondsTest',
        events: [
          { kind: 'channel', absTick: 0, statusType: 0x90, channel: 0, data1: 60, data2: 90 },
          { kind: 'channel', absTick: 960, statusType: 0x80, channel: 0, data1: 60, data2: 0 },
          { kind: 'channel', absTick: 960, statusType: 0x90, channel: 0, data1: 62, data2: 90 },
          { kind: 'channel', absTick: 1920, statusType: 0x80, channel: 0, data1: 62, data2: 0 },
          { kind: 'channel', absTick: 1920, statusType: 0x90, channel: 0, data1: 64, data2: 90 },
          { kind: 'channel', absTick: 2880, statusType: 0x80, channel: 0, data1: 64, data2: 0 },
          { kind: 'channel', absTick: 2880, statusType: 0x90, channel: 0, data1: 65, data2: 90 },
          { kind: 'channel', absTick: 3840, statusType: 0x80, channel: 0, data1: 65, data2: 0 },
        ],
      },
    ],
  });

  // Trim 1.0s..3.0s (2.0s duration, notes 62 and 64) and place Layer Start At = 5.0s
  const slot = makeSlot(1, bytes, {
    cutStartSec: 1.0,
    cutEndSec: 3.0,
    offsetSec: 5.0,
  });

  const merged = mergeMidiSlots([slot], DEFAULT_OPTIONS);
  assert.ok(merged !== null);
  assert.equal(merged.parsed.noteCount, 2);
  assert.deepEqual(
    merged.parsed.notes.map((n) => n.pitch),
    [62, 64]
  );
  assert.ok(Math.abs(merged.parsed.notes[0].startSec - 5.0) < 0.02);
  assert.ok(Math.abs(merged.parsed.durationSeconds - 7.0) < 0.02);
});

test('repeatEventsList repeats cycles and clips cleanly at targetEndTicks with zero hanging notes', () => {
  // Single 480-tick cycle (1 note spanning 0..480)
  const events = [
    { kind: 'channel' as const, absTick: 0, statusType: 0x90 as const, channel: 0, data1: 60, data2: 100 },
    { kind: 'channel' as const, absTick: 480, statusType: 0x80 as const, channel: 0, data1: 60, data2: 0 },
  ];

  // Repeat 4x with no targetEndTicks -> 1920 ticks, 4 note-ons, 4 note-offs
  const fourX = repeatEventsList(events, 480, 4, null);
  assert.equal(fourX.durationTicks, 1920);
  assert.equal(fourX.noteCount, 4);

  // Repeat with custom End At = 1200 ticks (2.5 cycles) -> closes 3rd note cleanly at 1200
  const clipped = repeatEventsList(events, 480, 3, 1200);
  assert.equal(clipped.durationTicks, 1200);
  assert.equal(clipped.noteCount, 3);
  const offs = clipped.events.filter((e) => e.kind === 'channel' && e.statusType === 0x80);
  assert.equal(offs.length, 3);
  assert.equal(offs[2].absTick, 1200);
});

test('mergeMidiSlots loops only the configured slot when loopCount or loopEndSec is set on one slot', () => {
  // 2s (1920 ticks at 480 PPQ, 120 BPM) single-note pattern
  const makePattern = (pitch: number) =>
    writeMidiFile({
      format: 0,
      ppq: 480,
      tracks: [
        {
          name: `P_${pitch}`,
          events: [
            { kind: 'channel', absTick: 0, statusType: 0x90, channel: 0, data1: pitch, data2: 96 },
            { kind: 'channel', absTick: 1920, statusType: 0x80, channel: 0, data1: pitch, data2: 0 },
          ],
        },
      ],
    });

  // Slot 1 loops to End At 5.0s (2.5x of 2s -> 3 notes, ending at 5.0s = 4800 ticks)
  // Slot 2 stays unlooped (1 note, 2.0s)
  const slot1 = makeSlot(1, makePattern(60), { loopEndSec: 5.0 });
  const slot2 = makeSlot(2, makePattern(67));

  const merged = mergeMidiSlots([slot1, slot2], {
    ...DEFAULT_OPTIONS,
    format: 1,
    targetPpq: 480,
  });

  assert.ok(merged);
  assert.equal(merged.parsed.trackCount, 3);
  const trk1Notes = merged.parsed.notes.filter((n) => n.trackIndex === 1);
  const trk2Notes = merged.parsed.notes.filter((n) => n.trackIndex === 2);
  assert.equal(trk1Notes.length, 3);
  assert.equal(trk1Notes[2].startTick + trk1Notes[2].durationTick, 4800);
  assert.equal(trk2Notes.length, 1);
  assert.equal(trk2Notes[0].durationTick, 1920);
  assert.ok(Math.abs(merged.parsed.durationSeconds - 5.0) < 0.02);

  // Also test resolveSlotLoopPlan multipliers directly (2/4/8/16/24)
  for (const mult of [2, 4, 8, 16, 24]) {
    const s = makeSlot(1, makePattern(60), { loopCount: mult });
    const plan = resolveSlotLoopPlan(s, 1920, 480);
    assert.equal(plan.repeatCount, mult);
    assert.equal(plan.finalDurationTicks, 1920 * mult);
  }
});

test('mergeMidiSlots master loop respects masterLoopCount, masterLoopEndSec, and masterLoopTracks in Type 1 and Type 0', () => {
  const makeTwoSecBeat = (pitch: number, ch: number) =>
    writeMidiFile({
      format: 0,
      ppq: 480,
      tracks: [
        {
          name: `Trk_${pitch}`,
          events: [
            { kind: 'channel', absTick: 0, statusType: 0x90, channel: ch, data1: pitch, data2: 100 },
            { kind: 'channel', absTick: 1920, statusType: 0x80, channel: ch, data1: pitch, data2: 0 },
          ],
        },
      ],
    });

  const slots = [
    makeSlot(1, makeTwoSecBeat(60, 0), { channelOverride: 0 }),
    makeSlot(2, makeTwoSecBeat(64, 1), { channelOverride: 1 }),
    makeSlot(3, makeTwoSecBeat(67, 2), { channelOverride: 2 }),
  ];

  // Loop 4x, but go through only first 2 tracks! (Tracks 1 & 2 get 4 notes each; Track 3 gets 1 note)
  const type1 = mergeMidiSlots(slots, {
    ...DEFAULT_OPTIONS,
    format: 1,
    masterLoopCount: 4,
    masterLoopTracks: 2,
  });
  assert.ok(type1);
  assert.equal(type1.parsed.notes.filter((n) => n.trackIndex === 1).length, 4);
  assert.equal(type1.parsed.notes.filter((n) => n.trackIndex === 2).length, 4);
  assert.equal(type1.parsed.notes.filter((n) => n.trackIndex === 3).length, 1);
  assert.equal(type1.parsed.noteCount, 9);
  assert.ok(Math.abs(type1.parsed.durationSeconds - 8.0) < 0.02);

  // Same in Format 0 -> 4 + 4 + 1 = 9 notes total
  const type0 = mergeMidiSlots(slots, {
    ...DEFAULT_OPTIONS,
    format: 0,
    masterLoopCount: 4,
    masterLoopTracks: 2,
  });
  assert.ok(type0);
  assert.equal(type0.parsed.format, 0);
  assert.equal(type0.parsed.trackCount, 1);
  assert.equal(type0.parsed.noteCount, 9);

  // Also test masterLoopEndSec = 5.0s with masterLoopTracks = 1 -> Track 1 gets 3 notes ending at 5.0s, Tracks 2 & 3 get 1 note
  const masterPlan = resolveMasterLoopPlan(
    { masterLoopEndSec: 5.0, masterLoopTracks: 1 },
    1920,
    480,
    [{ absTick: 0, mpqn: 500_000, bpm: 120 }]
  );
  assert.equal(masterPlan.repeatCount, 3);
  assert.equal(masterPlan.finalDurationTicks, 4800);

  const endClipped = mergeMidiSlots(slots, {
    ...DEFAULT_OPTIONS,
    format: 1,
    masterLoopEndSec: 5.0,
    masterLoopTracks: 1,
  });
  assert.ok(endClipped);
  assert.equal(endClipped.parsed.notes.filter((n) => n.trackIndex === 1).length, 3);
  assert.equal(endClipped.parsed.notes.filter((n) => n.trackIndex === 2).length, 1);
  assert.equal(endClipped.parsed.notes.filter((n) => n.trackIndex === 3).length, 1);
  assert.ok(Math.abs(endClipped.parsed.durationSeconds - 5.0) < 0.02);
});

test('streamMergeMidiSlots supports per-slot loop, masterLoopCount, End At cutoff, and masterLoopTracks in Type 1 and Type 0', async () => {
  const makeTwoNoteBytes = (pitch: number, ch: number) =>
    writeMidiFile({
      format: 0,
      ppq: 480,
      tracks: [
        {
          name: `Stream_${pitch}`,
          events: [
            { kind: 'channel', absTick: 0, statusType: 0x90, channel: ch, data1: pitch, data2: 95 },
            { kind: 'channel', absTick: 960, statusType: 0x80, channel: ch, data1: pitch, data2: 0 },
            { kind: 'channel', absTick: 960, statusType: 0x90, channel: ch, data1: pitch + 2, data2: 95 },
            { kind: 'channel', absTick: 1920, statusType: 0x80, channel: ch, data1: pitch + 2, data2: 0 },
          ],
        },
      ],
    });

  // 2s per cycle: Slot 1 has 2x slot loop -> 4 notes (4s); Slot 2 is 1x -> 2 notes (2s)
  // Then Master Loop = 4x with masterLoopTracks = 1 -> Slot 1 runs 4 * 4 = 16 notes (16s), Slot 2 stays 2 notes (2s)!
  const s1 = makeSlot(1, makeTwoNoteBytes(60, 0), { loopCount: 2, channelOverride: 0 });
  const s2 = makeSlot(2, makeTwoNoteBytes(72, 1), { channelOverride: 1 });

  const streamOpts: MergeOptions = {
    ...DEFAULT_OPTIONS,
    format: 1,
    masterLoopCount: 4,
    masterLoopTracks: 1,
  };

  const preview = buildStreamingPreviewMergeResult([s1, s2], streamOpts);
  assert.ok(preview);
  assert.equal(preview.parsed.noteCount, 18);

  const out1 = await streamMergeMidiSlots([s1, s2], streamOpts);
  assert.ok(out1);
  assert.equal(out1.noteCount, 18);
  const parsed1 = parseMidiFile(new Uint8Array(await out1.blob.arrayBuffer()));
  assert.equal(parsed1.notes.filter((n) => n.trackIndex === 1).length, 16);
  assert.equal(parsed1.notes.filter((n) => n.trackIndex === 2).length, 2);

  // Format 0 with custom masterLoopEndSec = 7.0s (4s single cycle -> 2 reps -> clipped cleanly at 7.0s)
  const out0 = await streamMergeMidiSlots([s1, s2], {
    ...DEFAULT_OPTIONS,
    format: 0,
    masterLoopEndSec: 7.0,
    masterLoopTracks: 1,
  });
  assert.ok(out0);
  const parsed0 = parseMidiFile(new Uint8Array(await out0.blob.arrayBuffer()));
  // Slot 1 runs 0..4s (4 notes) + 4..7s (3 notes starting < 7s) = 7 notes; Slot 2 stays 2 notes = 9 notes total
  assert.equal(parsed0.noteCount, 9);
  assert.ok(Math.abs(parsed0.durationSeconds - 7.0) < 0.05);
});

test('buildTimelineTrackLanes reflects track count, masterLoopTracks selection, and Type 0 single-track mode', () => {
  const spans = [
    { slotId: 1, fileName: 'drums.mid', startTick: 0, endTick: 3840, noteCount: 53, channelOverride: 9 as const },
    { slotId: 2, fileName: 'bass.mid', startTick: 0, endTick: 3840, noteCount: 20, channelOverride: 1 as const },
    { slotId: 3, fileName: 'chords.mid', startTick: 0, endTick: 1920, noteCount: 32, channelOverride: 2 as const },
    { slotId: 4, fileName: 'lead.mid', startTick: 0, endTick: 1920, noteCount: 32, channelOverride: 3 as const },
  ];

  // Type 1 with 4 tracks and masterLoopTracks = 2 -> 4 lanes, first 2 looping, last 2 dimmed at 1x
  const type1 = buildTimelineTrackLanes({
    slotSpans: spans,
    format: 1,
    masterLoopCount: 4,
    masterLoopEndSec: null,
    masterLoopTracks: 2,
  });
  assert.equal(type1.lanes.length, 4);
  assert.equal(type1.tracksLimit, 2);
  assert.equal(type1.lanes[0].isSelectedForLoop, true);
  assert.equal(type1.lanes[0].isDimmedByTrackLimit, false);
  assert.equal(type1.lanes[0].loopLabel, '4x');
  assert.equal(type1.lanes[1].isSelectedForLoop, true);
  assert.equal(type1.lanes[2].isSelectedForLoop, false);
  assert.equal(type1.lanes[2].isDimmedByTrackLimit, true);
  assert.equal(type1.lanes[2].loopLabel, '1x');
  assert.equal(type1.lanes[3].loopLabel, '1x');

  // Even at 1x, typing Tracks = 2 marks T1..T2 as LOOP TRK and dims T3..T4
  const previewLimit = buildTimelineTrackLanes({
    slotSpans: spans,
    format: 1,
    masterLoopCount: 1,
    masterLoopEndSec: null,
    masterLoopTracks: 2,
  });
  assert.equal(previewLimit.lanes[0].loopLabel, 'LOOP TRK');
  assert.equal(previewLimit.lanes[2].loopLabel, '1x');
  assert.equal(previewLimit.lanes[2].isDimmedByTrackLimit, true);

  // Type 0 collapses cleanly into 1 unified track lane
  const type0 = buildTimelineTrackLanes({
    slotSpans: spans,
    format: 0,
    masterLoopCount: 2,
    masterLoopEndSec: null,
    masterLoopTracks: 2,
    totalOutputNotes: 200,
    totalDurationTicks: 3840,
  });
  assert.equal(type0.lanes.length, 1);
  assert.equal(type0.lanes[0].label, 'Merged Track (Type 0)');
  assert.equal(type0.lanes[0].loopLabel, '2x');
});

test('applySlotPatch mutes only the clicked slot while allowing multiple muted MIDIs up to 1000 slots', () => {
  const bytes = DEMO_PRESETS[0].buildBytes();
  const b2 = DEMO_PRESETS[1].buildBytes();
  const slots = Array.from({ length: 1000 }, (_, i) => makeSlot(i + 1, i === 1 ? b2 : bytes));

  // Mute slot 1 only — other 999 slots stay active
  let next = applySlotPatch(slots, 0, { muted: true });
  assert.equal(next.filter((s) => s.muted).length, 1);
  assert.equal(next[0].muted, true);
  assert.equal(next[1].muted, false);

  // Mute slot 1000 as well — both slot 1 and slot 1000 remain muted simultaneously
  next = applySlotPatch(next, 999, { muted: true });
  assert.equal(next.filter((s) => s.muted).length, 2);
  assert.equal(next[0].muted, true);
  assert.equal(next[999].muted, true);
  assert.equal(next[1].muted, false);

  // Unmuting slot 1 leaves slot 1000 muted
  next = applySlotPatch(next, 0, { muted: false });
  assert.equal(next.filter((s) => s.muted).length, 1);
  assert.equal(next[0].muted, false);
  assert.equal(next[999].muted, true);

  // Merging preserves both slots in the file while keeping only Slot 1 active
  const miniMerged = mergeMidiSlots([next[0], applySlotPatch(next, 1, { muted: true })[1]], DEFAULT_OPTIONS);
  assert.ok(miniMerged);
  assert.equal(miniMerged.activeSlotCount, 1);
  assert.equal(miniMerged.mutedSlotCount, 1);
  assert.equal(miniMerged.slotSpans.length, 2);
  assert.equal(miniMerged.slotSpans[0].slotId, 1);
  assert.equal(miniMerged.slotSpans[1].slotId, 2);
  assert.equal(miniMerged.slotSpans[1].muted, true);
  assert.equal(miniMerged.parsed.trackCount, 3);

  // Clear all mutes leaves 0 muted MIDIs
  next = clearAllSlotMutes(next);
  assert.equal(next.filter((s) => s.muted).length, 0);

  // Loop Tracks up to 1000 works cleanly in buildTimelineTrackLanes
  const lanes = buildTimelineTrackLanes({
    slotSpans: [
      { slotId: 1, fileName: 'a.mid', startTick: 0, endTick: 480, noteCount: 4, channelOverride: 0 },
      { slotId: 2, fileName: 'b.mid', startTick: 0, endTick: 480, noteCount: 4, channelOverride: 1 },
    ],
    format: 1,
    masterLoopCount: 2,
    masterLoopTracks: 1000,
  });
  assert.equal(lanes.tracksLimit, 2);
  assert.equal(lanes.lanes.every((l) => l.isSelectedForLoop), true);
});

test('buildVisualTimelineSpans keeps all added MIDI slots visible on timeline and exportable when partially or completely muted', () => {
  const slots = [
    makeSlot(1, DEMO_PRESETS[0].buildBytes(), { muted: true }),
    makeSlot(2, DEMO_PRESETS[1].buildBytes(), { muted: false }),
    makeSlot(3, DEMO_PRESETS[2].buildBytes(), { muted: true }),
    makeSlot(4, DEMO_PRESETS[3].buildBytes(), { muted: false }),
  ];

  const mergedPartial = mergeMidiSlots(slots, DEFAULT_OPTIONS);
  assert.ok(mergedPartial);
  assert.equal(mergedPartial.activeSlotCount, 2);
  assert.equal(mergedPartial.mutedSlotCount, 2);
  assert.equal(mergedPartial.parsed.trackCount, 5);

  // Visual spans preserve all 4 added tracks in order (001..004) with exported track indices
  const visualPartial = buildVisualTimelineSpans(slots, mergedPartial, false);
  assert.equal(visualPartial.length, 4);
  assert.equal(visualPartial[0].muted, true);
  assert.equal(visualPartial[0].activeTrackIndex, 1);
  assert.equal(visualPartial[1].muted, false);
  assert.equal(visualPartial[1].activeTrackIndex, 2);
  assert.equal(visualPartial[2].muted, true);
  assert.equal(visualPartial[2].activeTrackIndex, 3);
  assert.equal(visualPartial[3].muted, false);
  assert.equal(visualPartial[3].activeTrackIndex, 4);

  const lanesPartial = buildTimelineTrackLanes({
    slotSpans: visualPartial,
    format: 1,
  });
  assert.equal(lanesPartial.lanes.length, 4);
  assert.equal(lanesPartial.activeTrackCount, 2);
  assert.equal(lanesPartial.mutedTrackCount, 2);
  assert.equal(lanesPartial.lanes[0].loopLabel, 'MUTED');
  assert.equal(lanesPartial.lanes[0].noteTrackIndex, 1);
  assert.equal(lanesPartial.lanes[1].noteTrackIndex, 2);
  assert.equal(lanesPartial.lanes[2].loopLabel, 'MUTED');
  assert.equal(lanesPartial.lanes[2].noteTrackIndex, 3);
  assert.equal(lanesPartial.lanes[3].noteTrackIndex, 4);

  // Even when ALL loaded slots are muted, download remains available with all 4 tracks still included as MUTED
  const allMutedSlots = slots.map((s) => ({ ...s, muted: true }));
  const mergedAllMuted = mergeMidiSlots(allMutedSlots, DEFAULT_OPTIONS);
  assert.ok(mergedAllMuted !== null);
  assert.ok(mergedAllMuted.bytes !== null);
  assert.equal(mergedAllMuted.activeSlotCount, 0);
  assert.equal(mergedAllMuted.mutedSlotCount, 4);
  assert.equal(mergedAllMuted.activeNoteCount, 0);
  assert.equal(mergedAllMuted.playbackNotes?.length, 0);
  assert.equal(mergedAllMuted.parsed.trackCount, 5);
  assert.ok(mergedAllMuted.parsed.noteCount > 0);
  const visualAllMuted = buildVisualTimelineSpans(allMutedSlots, mergedAllMuted, false);
  assert.equal(visualAllMuted.length, 4);
  assert.equal(visualAllMuted.every((s) => s.muted === true), true);
  const lanesAllMuted = buildTimelineTrackLanes({ slotSpans: visualAllMuted, format: 1 });
  assert.equal(lanesAllMuted.lanes.length, 4);
  assert.equal(lanesAllMuted.mutedTrackCount, 4);
  assert.equal(lanesAllMuted.activeTrackCount, 0);
});

test('downloaded MIDI includes single muted MIDI and protects shared channels from CC7 muting', async () => {
  const buildSimpleMidi = (channel: number, pitch: number) =>
    writeMidiFile({
      format: 1,
      ppq: 480,
      tracks: [
        {
          name: `Ch${channel + 1}`,
          events: [
            { kind: 'channel', absTick: 0, statusType: 0xb0, channel, data1: 7, data2: 110 },
            { kind: 'channel', absTick: 0, statusType: 0x90, channel, data1: pitch, data2: 100 },
            { kind: 'channel', absTick: 480, statusType: 0x80, channel, data1: pitch, data2: 0 },
          ],
        },
      ],
    });

  // 1) Single muted MIDI stays exportable with its original velocity, original channel & track intact (silenced via CC7=0, CC11=0)
  const singleBytes = buildSimpleMidi(0, 60);
  const singleMerged = mergeMidiSlots([makeSlot(1, singleBytes, { muted: true })], DEFAULT_OPTIONS);
  assert.ok(singleMerged && singleMerged.bytes);
  assert.equal(singleMerged.parsed.trackCount, 2);
  assert.equal(singleMerged.parsed.noteCount, 1);
  assert.equal(singleMerged.activeNoteCount, 0);
  assert.equal(singleMerged.playbackNotes?.length, 0);
  assert.equal(singleMerged.parsed.notes[0].velocity, 100);
  assert.equal(singleMerged.parsed.notes[0].channel, 0);
  assert.ok(singleMerged.parsed.tracks[1].name.includes('[MUTED]'));
  const singleChEvents = singleMerged.parsed.tracks[1].events.filter((e) => e.kind === 'channel');
  assert.equal(
    singleChEvents.some((e) => e.statusType === 0xb0 && e.data1 === 7 && e.data2 === 0),
    true
  );
  assert.equal(
    singleChEvents.some((e) => e.statusType === 0xb0 && e.data1 === 11 && e.data2 === 0),
    true
  );

  // 2) Active slot on Ch0 + Muted slot sharing Ch0 + Muted slot on unshared Ch2
  const s1ActiveCh0 = makeSlot(1, buildSimpleMidi(0, 60), { muted: false });
  const s2MutedCh0 = makeSlot(2, buildSimpleMidi(0, 64), { muted: true });
  const s3MutedCh2 = makeSlot(3, buildSimpleMidi(2, 67), { muted: true });

  const type1Merged = mergeMidiSlots([s1ActiveCh0, s2MutedCh0, s3MutedCh2], {
    ...DEFAULT_OPTIONS,
    format: 1,
  });
  assert.ok(type1Merged);
  assert.equal(type1Merged.parsed.trackCount, 4);
  assert.equal(type1Merged.parsed.noteCount, 3);
  assert.equal(type1Merged.activeNoteCount, 1);
  assert.equal(type1Merged.playbackNotes?.length, 1);

  // Slot 1 (active Ch0) keeps velocity 100
  const trk1Notes = type1Merged.parsed.notes.filter((n) => n.trackIndex === 1);
  assert.equal(trk1Notes[0].velocity, 100);

  // Slot 2 (muted, originally shares Ch0) keeps original velocity 100, isolates to an unused channel with CC7=0, and does NOT emit CC7=0 on active Ch0
  const trk2Notes = type1Merged.parsed.notes.filter((n) => n.trackIndex === 2);
  assert.equal(trk2Notes[0].velocity, 100);
  assert.notEqual(trk2Notes[0].channel, 0);
  const trk2ZeroCc7OnCh0 = type1Merged.parsed.tracks[2].events.some(
    (e) => e.kind === 'channel' && e.channel === 0 && e.statusType === 0xb0 && e.data1 === 7 && e.data2 === 0
  );
  assert.equal(trk2ZeroCc7OnCh0, false);
  const trk2ZeroCc7OnIsolatedCh = type1Merged.parsed.tracks[2].events.some(
    (e) => e.kind === 'channel' && e.channel === trk2Notes[0].channel && e.statusType === 0xb0 && e.data1 === 7 && e.data2 === 0
  );
  assert.equal(trk2ZeroCc7OnIsolatedCh, true);

  // Slot 3 (muted, unique Ch2) keeps original velocity 100 AND original channel 2, silenced via CC7=0 + CC11=0 on Ch2
  const trk3Notes = type1Merged.parsed.notes.filter((n) => n.trackIndex === 3);
  assert.equal(trk3Notes[0].velocity, 100);
  assert.equal(trk3Notes[0].channel, 2);
  const trk3ZeroCc7 = type1Merged.parsed.tracks[3].events.some(
    (e) => e.kind === 'channel' && e.statusType === 0xb0 && e.data1 === 7 && e.data2 === 0
  );
  assert.equal(trk3ZeroCc7, true);

  // 3) Type 0 preserves all 3 notes too, with active playback note untouched
  const type0Merged = mergeMidiSlots([s1ActiveCh0, s2MutedCh0, s3MutedCh2], {
    ...DEFAULT_OPTIONS,
    format: 0,
  });
  assert.ok(type0Merged);
  assert.equal(type0Merged.parsed.trackCount, 1);
  assert.equal(type0Merged.parsed.noteCount, 3);
  assert.equal(type0Merged.activeNoteCount, 1);
  assert.equal(type0Merged.playbackNotes?.length, 1);
  assert.equal(type0Merged.playbackNotes?.[0].pitch, 60);

  // 4) Stream merger includes muted tracks/notes in exported MIDI blob for both Type 1 and Type 0
  const makeStreamSlot = (id: number, raw: Uint8Array, muted: boolean): MidiSlotConfig => {
    const parsed = parseMidiFile(raw);
    return {
      ...makeSlot(id, raw, { muted }),
      sourceBlob: new Blob([new Uint8Array(raw)], { type: 'audio/midi' }),
      parsed: { ...parsed, isStreaming: false },
    };
  };
  const streamOut = await streamMergeMidiSlots(
    [
      makeStreamSlot(1, buildSimpleMidi(0, 60), false),
      makeStreamSlot(2, buildSimpleMidi(2, 67), true),
    ],
    { ...DEFAULT_OPTIONS, format: 1 }
  );
  assert.ok(streamOut);
  const reparsedStream = parseMidiFile(new Uint8Array(await streamOut.blob.arrayBuffer()));
  assert.equal(reparsedStream.trackCount, 3);
  assert.equal(reparsedStream.noteCount, 2);
  assert.ok(reparsedStream.tracks[2].name.includes('[MUTED]'));
  const streamMutedNotes = reparsedStream.notes.filter((n) => n.trackIndex === 2);
  assert.equal(streamMutedNotes.length, 1);
  assert.equal(streamMutedNotes[0].velocity, 100);
  assert.equal(streamMutedNotes[0].channel, 2);
  const streamMutedZeroCc7 = reparsedStream.tracks[2].events.some(
    (e) => e.kind === 'channel' && e.statusType === 0xb0 && e.data1 === 7 && e.data2 === 0
  );
  assert.equal(streamMutedZeroCc7, true);
});

test('computeVariableRowWindow computes accurate row slices and spacer heights for 500 rows (1,000 slots)', () => {
  const rowHeights = new Float64Array(500);
  rowHeights[0] = 250;
  rowHeights[1] = 250;
  for (let i = 2; i < 500; i++) rowHeights[i] = 62;

  const topWin = computeVariableRowWindow({
    rowHeights,
    gapPx: 12,
    containerTopInViewport: 100,
    viewportHeight: 900,
    overscanPx: 400,
  });
  assert.equal(topWin.startRow, 0);
  assert.equal(topWin.topPaddingPx, 0);
  assert.ok(topWin.endRow < 30, `expected small initial window, got endRow=${topWin.endRow}`);
  assert.ok(topWin.bottomPaddingPx > 20_000);

  const midWin = computeVariableRowWindow({
    rowHeights,
    gapPx: 12,
    containerTopInViewport: -15_000,
    viewportHeight: 900,
    overscanPx: 300,
  });
  assert.ok(midWin.startRow > 150);
  assert.ok(midWin.endRow < 280);
  assert.ok(midWin.topPaddingPx > 10_000);
  assert.ok(midWin.bottomPaddingPx > 10_000);
});

test('buildParsedMidiFromTracks matches parseMidiFile(writeMidiFile(...)) note-for-note across multi-track presets', () => {
  const tracks = DEMO_PRESETS.slice(0, 4).map((p) => {
    const parsed = parseMidiFile(p.buildBytes());
    return parsed.tracks[0];
  });
  const bytes = writeMidiFile({ format: 1, ppq: 480, tracks });
  const reparsed = parseMidiFile(bytes);
  const direct = buildParsedMidiFromTracks(1, 480, tracks);

  assert.equal(direct.format, reparsed.format);
  assert.equal(direct.ppq, reparsed.ppq);
  assert.equal(direct.trackCount, reparsed.trackCount);
  assert.equal(direct.noteCount, reparsed.noteCount);
  assert.equal(direct.durationTicks, reparsed.durationTicks);
  assert.deepEqual(direct.channelsUsed, reparsed.channelsUsed);
  assert.equal(direct.notes[0].pitch, reparsed.notes[0].pitch);
  assert.equal(
    direct.notes[direct.notes.length - 1].startTick,
    reparsed.notes[reparsed.notes.length - 1].startTick
  );
});

test('muted MIDI slots keep their original accentIndex and display opacity matching unmuted notes', () => {
  const s1 = makeSlot(1, DEMO_PRESETS[0].buildBytes(), { muted: false });
  const s3 = makeSlot(3, DEMO_PRESETS[2].buildBytes(), { muted: true });
  const merged = mergeMidiSlots([s1, s3], DEFAULT_OPTIONS);
  assert.ok(merged);

  const visualSpans = buildVisualTimelineSpans([s1, s3], merged, false);
  const lanesResult = buildTimelineTrackLanes({ slotSpans: visualSpans, format: 1 });
  // Stable slotId-based accent colors match SlotCard even when Slot 002 is empty
  assert.equal(lanesResult.lanes[0].accentIndex, 0);
  assert.equal(lanesResult.lanes[1].accentIndex, 2);

  const origVelMap = buildOriginalVelocityMap([s1, s3]);
  const s3OrigInfo = origVelMap.get(3);
  assert.ok(s3OrigInfo && s3OrigInfo.velocities.length === s3.parsed!.notes.length);

  // Exported muted note keeps its exact original velocity and original channel (silenced via CC7=0 / CC11=0)
  const mutedNote = merged.parsed.notes.find((n) => n.trackIndex === 2);
  assert.ok(mutedNote);
  assert.equal(mutedNote.velocity, s3OrigInfo.velocities[0]);
  assert.equal(mutedNote.channel, s3.parsed!.notes[0].channel);

  // Display alpha matches the original unmuted velocity opacity
  const unmutedAlpha = computeNoteDisplayAlpha({
    noteVelocity: s3OrigInfo.velocities[0],
    isMuted: false,
    baseAlpha: 0.4,
  });
  const mutedRestoredAlpha = computeNoteDisplayAlpha({
    noteVelocity: mutedNote.velocity,
    isMuted: true,
    originalVelocity: s3OrigInfo.velocities[0],
    originalMeanVelocity: s3OrigInfo.meanVelocity,
    baseAlpha: 0.4,
  });
  assert.equal(mutedRestoredAlpha, unmutedAlpha);
  assert.ok(mutedRestoredAlpha > 0.7, `expected vivid original alpha, got ${mutedRestoredAlpha}`);
});

test('master Mute the MIDI silences all exported tracks with CC7/CC11=0 at tick 0, flags re-imported notes muted, and restores prior states', () => {
  const s1 = makeSlot(1, DEMO_PRESETS[0].buildBytes(), { muted: false, solo: false });
  const s2 = makeSlot(2, DEMO_PRESETS[1].buildBytes(), { muted: true, solo: false });
  const s3 = makeSlot(3, DEMO_PRESETS[2].buildBytes(), { muted: false, solo: true });

  const { slots: allMuted, snapshot } = muteAllLoadedSlots([s1, s2, s3]);
  assert.equal(allMuted.every((s) => s.muted && !s.solo), true);

  const merged = mergeMidiSlots(allMuted, DEFAULT_OPTIONS);
  assert.ok(merged && merged.bytes);
  assert.equal(merged.activeSlotCount, 0);
  assert.equal(merged.mutedSlotCount, 3);
  assert.equal(merged.activeNoteCount, 0);
  assert.equal(merged.playbackNotes?.length, 0);

  // Re-importing the downloaded muted MIDI preserves every note, original velocity, original channel, and marks all notes muted via CC7=0/CC11=0 at tick 0
  const reimported = parseMidiFile(merged.bytes);
  assert.equal(reimported.noteCount, merged.parsed.noteCount);
  assert.equal(reimported.notes.every((n) => n.muted === true), true);

  const origS1 = parseMidiFile(DEMO_PRESETS[0].buildBytes());
  const reimportedS1Notes = reimported.notes.filter((n) => n.trackIndex === 1);
  assert.equal(reimportedS1Notes.length, origS1.noteCount);
  assert.equal(
    reimportedS1Notes.every((n, i) => n.velocity === origS1.notes[i].velocity && n.channel === origS1.notes[i].channel),
    true
  );

  // Verify CC7=0 and CC11=0 exist at tick 0 on every track
  for (let t = 1; t <= 3; t++) {
    const evs = reimported.tracks[t].events;
    assert.equal(evs.some((e) => e.kind === 'channel' && e.absTick === 0 && e.statusType === 0xb0 && e.data1 === 7 && e.data2 === 0), true);
    assert.equal(evs.some((e) => e.kind === 'channel' && e.absTick === 0 && e.statusType === 0xb0 && e.data1 === 11 && e.data2 === 0), true);
  }

  // Unmuting restores exact previous muted/solo states per slot
  const restored = restoreSlotMuteSnapshot(allMuted, snapshot);
  assert.deepEqual(
    restored.map((s) => ({ muted: s.muted, solo: s.solo })),
    [
      { muted: false, solo: false },
      { muted: true, solo: false },
      { muted: false, solo: true },
    ]
  );
});

test('multiple muted slots stay silent with CC121/reset SysEx, Format 0 Chain, shared Ch 10 drums, and streaming preview', async () => {
  const buildWithExtras = (ch: number, pitch: number, extra: any[] = []) =>
    writeMidiFile({
      format: 1,
      ppq: 480,
      tracks: [
        {
          name: `Track_Ch${ch + 1}`,
          events: [
            ...extra,
            { kind: 'channel', absTick: 0, statusType: 0x90, channel: ch, data1: pitch, data2: 100 },
            { kind: 'channel', absTick: 480, statusType: 0x80, channel: ch, data1: pitch, data2: 0 },
            { kind: 'channel', absTick: 480, statusType: 0x90, channel: ch, data1: pitch + 2, data2: 100 },
            { kind: 'channel', absTick: 960, statusType: 0x80, channel: ch, data1: pitch + 2, data2: 0 },
          ],
        },
      ],
    });

  const makeStreamSlot = (id: number, raw: Uint8Array, muted: boolean): MidiSlotConfig => ({
    ...makeSlot(id, raw, { muted }),
    sourceBlob: new Blob([new Uint8Array(raw)], { type: 'audio/midi' }),
  });

  // 1) Two muted slots containing CC 121 (Reset All Controllers) and GM Reset SysEx + active slot with GM Reset SysEx at tick 240
  const gmReset = new Uint8Array([0x7e, 0x7f, 0x09, 0x01, 0xf7]);
  const s1 = makeStreamSlot(
    1,
    buildWithExtras(0, 60, [
      { kind: 'channel', absTick: 240, statusType: 0xb0, channel: 0, data1: 121, data2: 0 },
      { kind: 'sysex', absTick: 240, statusByte: 0xf0, data: gmReset },
    ]),
    true
  );
  const s2 = makeStreamSlot(
    2,
    buildWithExtras(1, 64, [
      { kind: 'channel', absTick: 240, statusType: 0xb0, channel: 1, data1: 121, data2: 0 },
    ]),
    true
  );
  const s3Active = makeStreamSlot(
    3,
    buildWithExtras(2, 67, [
      { kind: 'sysex', absTick: 240, statusByte: 0xf0, data: gmReset },
    ]),
    false
  );

  // Merger Type 1: muted tracks strip CC121 and GM Reset SysEx completely, preserve original velocity 100
  const m1 = mergeMidiSlots([s1, s2, s3Active], { ...DEFAULT_OPTIONS, format: 1 });
  assert.ok(m1 && m1.bytes);
  const p1 = parseMidiFile(m1.bytes);
  for (const tIdx of [1, 2]) {
    assert.equal(p1.tracks[tIdx].events.some((e) => e.kind === 'channel' && e.statusType === 0xb0 && e.data1 === 121), false);
    assert.equal(p1.tracks[tIdx].events.some((e) => e.kind === 'sysex'), false);
    assert.equal(p1.notes.filter((n) => n.trackIndex === tIdx).every((n) => n.muted && n.velocity === 100), true);
  }
  assert.equal(p1.notes.filter((n) => n.trackIndex === 3).every((n) => !n.muted && n.velocity === 100), true);

  // Merger Type 0: re-asserts CC7=0 & CC11=0 on both muted channels at tick 240 after active GM Reset SysEx
  const m0 = mergeMidiSlots([s1, s2, s3Active], { ...DEFAULT_OPTIONS, format: 0 });
  assert.ok(m0 && m0.bytes);
  const p0 = parseMidiFile(m0.bytes);
  assert.equal(p0.notes.filter((n) => n.channel === 0 || n.channel === 1).every((n) => n.muted), true);
  assert.equal(p0.notes.filter((n) => n.channel === 2).every((n) => !n.muted), true);

  // Streamer Format 0 Chain mode: BOTH muted channels receive CC7=0 & CC11=0 at EXACT tick 0
  const sm0Chain = await streamMergeMidiSlots([s1, s2, s3Active], {
    ...DEFAULT_OPTIONS,
    mode: 'chain',
    format: 0,
  });
  assert.ok(sm0Chain);
  const ps0Chain = parseMidiFile(new Uint8Array(await sm0Chain.blob.arrayBuffer()));
  const zeroTickCc7Chs = ps0Chain.tracks[0].events
    .filter((e) => e.kind === 'channel' && e.absTick === 0 && e.statusType === 0xb0 && e.data1 === 7 && e.data2 === 0)
    .map((e) => (e.kind === 'channel' ? e.channel : -1))
    .sort((a, b) => a - b);
  assert.deepEqual(zeroTickCc7Chs, [0, 1]);
  assert.equal(ps0Chain.notes.filter((n) => n.channel === 0 || n.channel === 1).every((n) => n.muted), true);
  assert.equal(ps0Chain.notes.filter((n) => n.channel === 2).every((n) => !n.muted), true);

  // 2) Shared Ch 10 drums (2 muted drum slots + 1 active drum slot):
  //    active stays velocity 100 with no CC7=0 on Ch 9; muted drop to velocity 1 and re-import as muted via [MUTED]
  const d1 = makeStreamSlot(1, buildWithExtras(9, 36), true);
  const d2 = makeStreamSlot(2, buildWithExtras(9, 38), true);
  const d3 = makeStreamSlot(3, buildWithExtras(9, 42), false);

  const md = mergeMidiSlots([d1, d2, d3], { ...DEFAULT_OPTIONS, format: 1 });
  assert.ok(md && md.bytes);
  const pd = parseMidiFile(md.bytes);
  assert.equal(pd.notes.filter((n) => n.trackIndex === 1).every((n) => n.velocity === 1 && n.muted), true);
  assert.equal(pd.notes.filter((n) => n.trackIndex === 2).every((n) => n.velocity === 1 && n.muted), true);
  assert.equal(pd.notes.filter((n) => n.trackIndex === 3).every((n) => n.velocity === 100 && !n.muted), true);
  assert.equal(
    pd.tracks.some((t) =>
      t.events.some((e) => e.kind === 'channel' && e.channel === 9 && e.statusType === 0xb0 && e.data1 === 7 && e.data2 === 0)
    ),
    false
  );

  const smd = await streamMergeMidiSlots([d1, d2, d3], { ...DEFAULT_OPTIONS, format: 1 });
  assert.ok(smd);
  const psd = parseMidiFile(new Uint8Array(await smd.blob.arrayBuffer()));
  assert.equal(psd.notes.filter((n) => n.trackIndex === 1).every((n) => n.velocity === 1 && n.muted), true);
  assert.equal(psd.notes.filter((n) => n.trackIndex === 2).every((n) => n.velocity === 1 && n.muted), true);
  assert.equal(psd.notes.filter((n) => n.trackIndex === 3).every((n) => n.velocity === 100 && !n.muted), true);

  // 3) Streaming preview preserves original velocity 100 on isolatable muted channels
  const sp = buildStreamingPreviewMergeResult([s1, s2, s3Active], { ...DEFAULT_OPTIONS, format: 1 });
  assert.ok(sp);
  assert.equal(sp.activeSlotCount, 1);
  assert.equal(sp.mutedSlotCount, 2);
  assert.equal(sp.parsed.notes.filter((n) => n.trackIndex === 1).every((n) => n.velocity === 100), true);
  assert.equal(sp.parsed.notes.filter((n) => n.trackIndex === 2).every((n) => n.velocity === 100), true);
});



