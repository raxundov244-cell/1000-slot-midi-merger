export type MidiEventKind = 'channel' | 'meta' | 'sysex';

export interface MidiChannelEvent {
  kind: 'channel';
  absTick: number;
  statusType: number; // 0x80, 0x90, 0xA0, 0xB0, 0xC0, 0xD0, 0xE0
  channel: number; // 0..15
  data1: number; // 0..127
  data2?: number; // 0..127 (absent for 0xC0, 0xD0)
}

export interface MidiMetaEvent {
  kind: 'meta';
  absTick: number;
  metaType: number; // 0x00..0x7F
  data: Uint8Array;
}

export interface MidiSysExEvent {
  kind: 'sysex';
  absTick: number;
  statusByte: 0xf0 | 0xf7;
  data: Uint8Array;
}

export type MidiEvent = MidiChannelEvent | MidiMetaEvent | MidiSysExEvent;

export interface MidiTrack {
  name: string;
  events: MidiEvent[];
}

export interface MidiNote {
  pitch: number; // 0..127
  velocity: number; // 1..127
  channel: number; // 0..15
  startTick: number;
  durationTick: number;
  startSec: number;
  durationSec: number;
  trackIndex: number;
  muted?: boolean;
}

export interface TempoPoint {
  absTick: number;
  mpqn: number; // microseconds per quarter note
  bpm: number;
}

export interface TimeSignaturePoint {
  absTick: number;
  numerator: number;
  denominator: number;
}

export interface TrackByteSpan {
  trackIndex: number;
  name: string;
  dataStart: number;
  dataEnd: number;
  eotPos?: number;
  eotDelta?: number;
  hasStrippedMeta?: boolean;
  firstDelta?: number;
  firstBodyStart?: number;
}

export interface ParsedMidi {
  format: 0 | 1 | 2;
  ppq: number;
  tracks: MidiTrack[];
  notes: MidiNote[];
  tempoMap: TempoPoint[];
  timeSignatures: TimeSignaturePoint[];
  initialBpm: number;
  durationTicks: number;
  durationSeconds: number;
  channelsUsed: number[];
  trackCount: number;
  noteCount: number;
  // Massive / streaming MIDI support
  isStreaming?: boolean;
  trackByteSpans?: TrackByteSpan[];
  densityGrid?: Uint8Array; // 256 cols x 64 pitch rows
  densityMinPitch?: number;
  densityMaxPitch?: number;
}

export type SlotChannelOverride = 'original' | number; // 0..15

export interface MidiSlotConfig {
  id: number; // 1..1000
  fileName: string | null;
  fileSizeBytes: number;
  sourceBlob?: Blob | null;
  parsed: ParsedMidi | null;
  error: string | null;
  scanProgress?: number | null; // 0..1 while streaming scan runs
  enabled: boolean;
  muted: boolean;
  solo: boolean;
  channelOverride: SlotChannelOverride;
  transpose: number; // -24..+24
  velocityScale: number; // 0.25..2.0
  offsetBeats: number; // 0..128 (used in Layer mode)
  offsetSec?: number; // >= 0 (seconds in Layer mode; overrides offsetBeats when defined)
  cutStartBeats: number; // >= 0 (in source slot beats)
  cutEndBeats: number | null; // null = full slot end
  cutStartSec?: number; // >= 0 (seconds in source slot; overrides cutStartBeats when defined)
  cutEndSec?: number | null; // null = full slot end (overrides cutEndBeats when defined)
  loopCount?: number; // integer >= 1 (default 1)
  loopEndSec?: number | null; // optional exact clock end time (seconds) for this slot's loop
}

export type MergeMode = 'layer' | 'chain';
export type OutputFormat = 0 | 1;
export type PpqOption = 'auto' | 480 | 960;
export type CutOperation = 'keep' | 'remove';

export interface MasterCutRange {
  enabled: boolean;
  operation: CutOperation;
  startSec: number;
  endSec: number | null; // null = end of sequence
}

export interface MergeOptions {
  mode: MergeMode;
  format: OutputFormat;
  targetPpq: PpqOption;
  chainGapBeats: number;
  alignChainToBar: boolean;
  masterBpmOverride: number | null; // null = keep original tempo map
  preserveDrumChannelTranspose: boolean;
  masterCut?: MasterCutRange;
  masterLoopCount?: number; // integer >= 1 (default 1)
  masterLoopEndSec?: number | null; // optional exact clock end time (seconds) for whole-song loop
  masterLoopTracks?: number | null; // null/undefined = all active tracks; integer >= 1 = first N tracks
}

export interface MergedSlotSpan {
  slotId: number;
  fileName: string;
  startTick: number;
  endTick: number;
  noteCount: number;
  channelOverride: SlotChannelOverride;
  muted?: boolean;
  activeTrackIndex?: number | null;
}

export interface MergeResult {
  bytes: Uint8Array | null;
  parsed: ParsedMidi;
  targetPpq: number;
  activeSlotCount: number;
  mutedSlotCount?: number;
  activeNoteCount?: number;
  playbackNotes?: MidiNote[];
  slotSpans: MergedSlotSpan[];
  isStreamingEstimate?: boolean;
  estimatedOutputBytes?: number;
}
