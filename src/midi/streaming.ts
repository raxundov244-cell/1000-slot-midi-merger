import {
  buildCumTempoSeconds,
  isResetSysexEvent,
  parseMidiFile,
  tickToSecondsFast,
} from './parser';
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
  CutOperation,
  MergeOptions,
  MergeResult,
  MergedSlotSpan,
  MidiEvent,
  MidiMetaEvent,
  MidiNote,
  MidiSlotConfig,
  ParsedMidi,
  TempoPoint,
  TimeSignaturePoint,
  TrackByteSpan,
} from './types';
import { writeMidiFile } from './writer';
import { buildMutedChannelRemap, isSlotMuted, resolveIncludedSlots } from './merger';

export const STREAMING_FILE_THRESHOLD_BYTES = 512 * 1024; // 512 KB fast threshold
export const STREAMING_NOTE_THRESHOLD = 60_000;
export const DENSITY_COLS = 256;
export const DENSITY_ROWS = 64;

const PREVIEW_SAMPLE_CAP = 8_192;
const IO_CHUNK_SIZE = 32 * 1024 * 1024; // 32 MB pipelined read window
const CURSOR_CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB per heap cursor
const WRITE_CHUNK_SIZE = 16 * 1024 * 1024; // 16 MB reusable scratch write buffer
const MAX_MTRK_BODY_BYTES = 3_800_000_000; // Stay safely under 4.29 GB SMF MTrk uint32 limit

const IS_WORKER =
  typeof document === 'undefined' &&
  typeof self !== 'undefined' &&
  typeof (self as unknown as { postMessage?: unknown }).postMessage === 'function';

// Minimal local types for OPFS SyncAccessHandle (only inside Web Workers)
interface OpfsSyncAccessHandle {
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  flush(): void;
  close(): void;
  truncate(newSize: number): void;
}

interface OpfsFileHandle {
  getFile(): Promise<File>;
  createSyncAccessHandle?: () => Promise<OpfsSyncAccessHandle>;
}

interface OpfsDirHandle {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<OpfsFileHandle>;
  removeEntry(name: string): Promise<void>;
  keys?: () => AsyncIterable<string>;
}

export interface ByteSource {
  readonly size: number;
  readSlice(start: number, end: number): Promise<Uint8Array>;
}

export function createUint8Source(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.length,
    async readSlice(start: number, end: number): Promise<Uint8Array> {
      const s = Math.max(0, Math.min(bytes.length, start));
      const e = Math.max(s, Math.min(bytes.length, end));
      return bytes.subarray(s, e);
    },
  };
}

export function createBlobSource(blob: Blob): ByteSource {
  return {
    size: blob.size,
    async readSlice(start: number, end: number): Promise<Uint8Array> {
      const s = Math.max(0, Math.min(blob.size, start));
      const e = Math.max(s, Math.min(blob.size, end));
      const buf = await blob.slice(s, e).arrayBuffer();
      return new Uint8Array(buf);
    },
  };
}

class BufferedByteStream {
  private buf: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  private bufStart = 0;
  private cursor = 0;
  private prefetchEnd = -1;
  private prefetchPromise: Promise<Uint8Array> | null = null;

  constructor(
    private readonly source: ByteSource,
    private readonly limitEnd: number = source.size,
    startOffset = 0,
    private readonly windowSize: number = IO_CHUNK_SIZE
  ) {
    this.cursor = startOffset;
  }

  get position(): number {
    return this.cursor;
  }

  get remaining(): number {
    return Math.max(0, this.limitEnd - this.cursor);
  }

  get bufferedRemaining(): number {
    return Math.max(0, this.bufStart + this.buf.length - this.cursor);
  }

  get rawBuffer(): Uint8Array<ArrayBufferLike> {
    return this.buf;
  }

  get rawLocalOffset(): number {
    return this.cursor - this.bufStart;
  }

  commitLocalOffset(localOffset: number): void {
    this.cursor = this.bufStart + localOffset;
  }

  async seek(pos: number): Promise<void> {
    this.cursor = Math.max(0, Math.min(this.limitEnd, pos));
    this.prefetchPromise = null;
    this.prefetchEnd = -1;
  }

  async ensureBuffered(needed = 1): Promise<boolean> {
    if (this.cursor + needed > this.limitEnd) {
      return false;
    }
    const bufEnd = this.bufStart + this.buf.length;
    if (this.cursor >= this.bufStart && this.cursor + needed <= bufEnd) {
      return true;
    }

    const reqSize = Math.max(this.windowSize, needed);
    const readEnd = Math.min(this.limitEnd, this.cursor + reqSize);

    if (
      this.prefetchPromise !== null &&
      this.cursor === this.bufStart + this.buf.length &&
      this.prefetchEnd >= this.cursor + needed
    ) {
      this.bufStart = this.cursor;
      this.buf = await this.prefetchPromise;
      this.prefetchPromise = null;
      this.prefetchEnd = -1;
    } else {
      this.prefetchPromise = null;
      this.prefetchEnd = -1;
      this.bufStart = this.cursor;
      this.buf = await this.source.readSlice(this.cursor, readEnd);
    }

    // Pipeline next window read while CPU parses the current window
    const nextStart = this.bufStart + this.buf.length;
    if (nextStart < this.limitEnd && this.windowSize >= 4 * 1024 * 1024) {
      this.prefetchEnd = Math.min(this.limitEnd, nextStart + this.windowSize);
      this.prefetchPromise = this.source.readSlice(nextStart, this.prefetchEnd);
    }

    return this.buf.length >= needed;
  }

  fastUint8(): number {
    const val = this.buf[this.cursor - this.bufStart];
    this.cursor++;
    return val;
  }

  fastPeekUint8(): number {
    return this.buf[this.cursor - this.bufStart];
  }

  fastVarInt(): number {
    let b = this.buf[this.cursor - this.bufStart];
    this.cursor++;
    if ((b & 0x80) === 0) return b;
    let value = b & 0x7f;
    for (let i = 1; i < 4; i++) {
      b = this.buf[this.cursor - this.bufStart];
      this.cursor++;
      value = (value << 7) | (b & 0x7f);
      if ((b & 0x80) === 0) return value;
    }
    throw new Error('Invalid variable-length quantity in MIDI stream.');
  }

  async readUint8(): Promise<number> {
    if (this.cursor < this.bufStart || this.cursor >= this.bufStart + this.buf.length) {
      if (!(await this.ensureBuffered(1))) {
        throw new Error('Unexpected end of MIDI stream.');
      }
    }
    return this.fastUint8();
  }

  async peekUint8(): Promise<number> {
    if (this.cursor < this.bufStart || this.cursor >= this.bufStart + this.buf.length) {
      if (!(await this.ensureBuffered(1))) {
        throw new Error('Unexpected end of MIDI stream.');
      }
    }
    return this.fastPeekUint8();
  }

  async readUint16(): Promise<number> {
    const b1 = await this.readUint8();
    const b2 = await this.readUint8();
    return (b1 << 8) | b2;
  }

  async readUint32(): Promise<number> {
    const b1 = await this.readUint8();
    const b2 = await this.readUint8();
    const b3 = await this.readUint8();
    const b4 = await this.readUint8();
    return ((b1 << 24) | (b2 << 16) | (b3 << 8) | b4) >>> 0;
  }

  async readBytes(length: number): Promise<Uint8Array> {
    if (length <= 0) return new Uint8Array(0);
    if (this.cursor + length > this.limitEnd) {
      throw new Error('Unexpected end of MIDI stream while reading bytes.');
    }
    if (await this.ensureBuffered(length)) {
      const localStart = this.cursor - this.bufStart;
      const slice = new Uint8Array(this.buf.subarray(localStart, localStart + length));
      this.cursor += length;
      return slice;
    }
    const out = await this.source.readSlice(this.cursor, this.cursor + length);
    this.cursor += out.length;
    return out;
  }

  async skip(length: number): Promise<void> {
    this.cursor = Math.min(this.limitEnd, this.cursor + Math.max(0, length));
  }

  async readAscii(length: number): Promise<string> {
    const bytes = await this.readBytes(length);
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  }

  async readVarInt(): Promise<number> {
    if (this.bufferedRemaining >= 4) {
      return this.fastVarInt();
    }
    let value = 0;
    for (let i = 0; i < 4; i++) {
      const byte = await this.readUint8();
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
    return '';
  }
}

function yieldToMain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// ---------- V8-Register-Optimized Synchronous Track Scanner ----------

interface TrackScanState {
  absTick: number;
  runningStatus: number;
  totalNoteCount: number;
  seenNotes: number;
  minPitch: number;
  maxPitch: number;
  channelsMask: number;
  sampleCount: number;
  wSample: number;
  nextSampleAt: number;
  hasStrippedMeta: boolean;
  hitSlow: boolean;
}

function scanTrackBufferSync(
  buf: Uint8Array<ArrayBufferLike>,
  startPos: number,
  bufLen: number,
  state: TrackScanState,
  sampleTicks: Float64Array,
  samplePitches: Uint8Array,
  sampleVelocities: Uint8Array,
  sampleChannels: Uint8Array
): number {
  const safeEnd = bufLen - 12;
  let pos = startPos;
  let absTick = state.absTick;
  let runningStatus = state.runningStatus;
  let totalNotes = state.totalNoteCount;
  let seenNotes = state.seenNotes;
  let minPitch = state.minPitch;
  let maxPitch = state.maxPitch;
  let channelsMask = state.channelsMask;
  let sampleCount = state.sampleCount;
  let wSample = state.wSample;
  let nextSampleAt = state.nextSampleAt;
  let hitSlow = false;

  while (pos <= safeEnd) {
    const evStart = pos;
    const prevTick = absTick;

    let delta = buf[pos++];
    if (delta >= 0x80) {
      delta &= 0x7f;
      let b = buf[pos++];
      delta = (delta << 7) | (b & 0x7f);
      if (b >= 0x80) {
        b = buf[pos++];
        delta = (delta << 7) | (b & 0x7f);
        if (b >= 0x80) {
          b = buf[pos++];
          delta = (delta << 7) | (b & 0x7f);
        }
      }
    }
    absTick += delta;

    let statusByte = buf[pos];
    if (statusByte >= 0x80) {
      if (statusByte >= 0xf0) {
        // Handle simple non-tempo/non-name Meta or short SysEx inline if completely buffered
        if (statusByte === 0xff) {
          const metaType = buf[pos + 1];
          // Hand off EOT (0x2F), TrackName (0x03), Tempo (0x51), TimeSig (0x58) to async handler
          if (
            metaType === 0x2f ||
            metaType === 0x03 ||
            metaType === 0x51 ||
            metaType === 0x58
          ) {
            pos = evStart;
            absTick = prevTick;
            hitSlow = true;
            break;
          }
          if (metaType === 0x59) {
            state.hasStrippedMeta = true;
          }
          // Skip other Meta events inline if completely inside buffer
          let mp = pos + 2;
          let mlen = buf[mp++];
          if (mlen >= 0x80) {
            pos = evStart;
            absTick = prevTick;
            hitSlow = true;
            break;
          }
          if (mp + mlen <= bufLen) {
            runningStatus = 0;
            pos = mp + mlen;
            continue;
          }
          pos = evStart;
          absTick = prevTick;
          hitSlow = true;
          break;
        }
        pos = evStart;
        absTick = prevTick;
        hitSlow = true;
        break;
      }
      pos++;
      runningStatus = statusByte;
    } else {
      if (runningStatus === 0) {
        throw new Error('Invalid MIDI running status byte encountered.');
      }
      statusByte = runningStatus;
    }

    const statusType = statusByte & 0xf0;
    const channel = statusByte & 0x0f;
    const data1 = buf[pos++] & 0x7f;
    const data2 = statusType !== 0xc0 && statusType !== 0xd0 ? buf[pos++] & 0x7f : 0;

    channelsMask |= 1 << channel;

    if (statusType === 0x90 && data2 > 0) {
      totalNotes++;
      seenNotes++;
      if (data1 < minPitch) minPitch = data1;
      if (data1 > maxPitch) maxPitch = data1;

      if (sampleCount < PREVIEW_SAMPLE_CAP) {
        const idx = sampleCount++;
        sampleTicks[idx] = absTick;
        samplePitches[idx] = data1;
        sampleVelocities[idx] = data2;
        sampleChannels[idx] = channel;
      } else if (seenNotes >= nextSampleAt) {
        const r = Math.floor(Math.random() * PREVIEW_SAMPLE_CAP);
        sampleTicks[r] = absTick;
        samplePitches[r] = data1;
        sampleVelocities[r] = data2;
        sampleChannels[r] = channel;
        wSample *= Math.exp(Math.log(Math.max(1e-12, Math.random())) / PREVIEW_SAMPLE_CAP);
        nextSampleAt =
          seenNotes +
          Math.floor(
            Math.log(Math.max(1e-12, Math.random())) / Math.log(Math.max(1e-12, 1 - wSample))
          ) +
          1;
      }
    }
  }

  state.absTick = absTick;
  state.runningStatus = runningStatus;
  state.totalNoteCount = totalNotes;
  state.seenNotes = seenNotes;
  state.minPitch = minPitch;
  state.maxPitch = maxPitch;
  state.channelsMask = channelsMask;
  state.sampleCount = sampleCount;
  state.wSample = wSample;
  state.nextSampleAt = nextSampleAt;
  state.hitSlow = hitSlow;
  return pos;
}

export async function streamParseMidiSource(
  source: ByteSource,
  onProgress?: (fraction: number) => void
): Promise<ParsedMidi> {
  // Fast synchronous path ONLY for genuinely small files (< 512 KB)
  if (source.size <= STREAMING_FILE_THRESHOLD_BYTES) {
    const allBytes = await source.readSlice(0, source.size);
    const parsed = parseMidiFile(allBytes);
    if (parsed.noteCount <= STREAMING_NOTE_THRESHOLD) {
      onProgress?.(1);
      return parsed;
    }
  }

  if (source.size < 14) {
    throw new Error('File is too small to be a valid Standard MIDI File.');
  }

  const reader = new BufferedByteStream(source, source.size, 0, IO_CHUNK_SIZE);
  const headerId = await reader.readAscii(4);
  if (headerId !== 'MThd') {
    throw new Error('Invalid MIDI header: expected "MThd" signature.');
  }

  const headerLength = await reader.readUint32();
  if (headerLength < 6) {
    throw new Error(`Invalid MIDI header length (${headerLength}).`);
  }

  const rawFormat = await reader.readUint16();
  if (rawFormat !== 0 && rawFormat !== 1 && rawFormat !== 2) {
    throw new Error(`Unsupported MIDI format (${rawFormat}).`);
  }
  const format = rawFormat as 0 | 1 | 2;
  const numTracks = await reader.readUint16();
  const division = await reader.readUint16();
  if (headerLength > 6) {
    await reader.skip(headerLength - 6);
  }

  let ppq = 480;
  if ((division & 0x8000) === 0) {
    ppq = division || 480;
  } else {
    const smpteFrames = 256 - ((division >> 8) & 0xff);
    const ticksPerFrame = division & 0xff;
    ppq = Math.max(24, Math.round((smpteFrames * ticksPerFrame) / 2));
  }

  const trackSpans: TrackByteSpan[] = [];
  const rawTempoPoints: TempoPoint[] = [];
  const timeSignatures: TimeSignaturePoint[] = [];
  let maxTick = 0;

  const sampleTicks = new Float64Array(PREVIEW_SAMPLE_CAP);
  const samplePitches = new Uint8Array(PREVIEW_SAMPLE_CAP);
  const sampleVelocities = new Uint8Array(PREVIEW_SAMPLE_CAP);
  const sampleChannels = new Uint8Array(PREVIEW_SAMPLE_CAP);

  const w0 = Math.exp(Math.log(Math.max(1e-12, Math.random())) / PREVIEW_SAMPLE_CAP);
  const scanState: TrackScanState = {
    absTick: 0,
    runningStatus: 0,
    totalNoteCount: 0,
    seenNotes: 0,
    minPitch: 127,
    maxPitch: 0,
    channelsMask: 0,
    sampleCount: 0,
    wSample: w0,
    nextSampleAt:
      PREVIEW_SAMPLE_CAP +
      Math.floor(Math.log(Math.max(1e-12, Math.random())) / Math.log(Math.max(1e-12, 1 - w0))) +
      1,
    hasStrippedMeta: false,
    hitSlow: false,
  };

  let lastReportMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let lastYieldMs = lastReportMs;

  for (let t = 0; t < numTracks; t++) {
    if (reader.remaining < 8) break;

    let chunkId = await reader.readAscii(4);
    let chunkLength = await reader.readUint32();

    while (chunkId !== 'MTrk') {
      await reader.skip(chunkLength);
      if (reader.remaining < 8) {
        chunkId = '';
        break;
      }
      chunkId = await reader.readAscii(4);
      chunkLength = await reader.readUint32();
    }
    if (chunkId !== 'MTrk') break;

    const dataStart = reader.position;
    const dataEnd = Math.min(source.size, dataStart + chunkLength);
    const trackReader = new BufferedByteStream(source, dataEnd, dataStart, IO_CHUNK_SIZE);
    await reader.seek(dataEnd);

    scanState.absTick = 0;
    scanState.runningStatus = 0;
    scanState.hasStrippedMeta = false;
    scanState.hitSlow = false;

    let trackName = '';
    let firstDelta: number | undefined;
    let firstBodyStart: number | undefined;
    let eotPos: number | undefined;
    let eotDelta: number | undefined;

    while (trackReader.remaining > 0) {
      if (firstDelta !== undefined && trackReader.bufferedRemaining >= 12) {
        const nextLocalPos = scanTrackBufferSync(
          trackReader.rawBuffer,
          trackReader.rawLocalOffset,
          trackReader.rawBuffer.length,
          scanState,
          sampleTicks,
          samplePitches,
          sampleVelocities,
          sampleChannels
        );
        trackReader.commitLocalOffset(nextLocalPos);
        if (scanState.absTick > maxTick) maxTick = scanState.absTick;

        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        if (now - lastReportMs >= 80) {
          lastReportMs = now;
          onProgress?.(Math.min(0.99, trackReader.position / Math.max(1, source.size)));
        }
        if (!IS_WORKER && now - lastYieldMs >= 16) {
          lastYieldMs = now;
          await yieldToMain();
        }

        if (!scanState.hitSlow && trackReader.remaining > 0 && trackReader.bufferedRemaining < 12) {
          await trackReader.ensureBuffered(Math.min(12, trackReader.remaining));
        }
        if (!scanState.hitSlow) {
          continue;
        }
      }

      if (trackReader.bufferedRemaining < 12 && trackReader.remaining >= 1) {
        await trackReader.ensureBuffered(Math.min(12, trackReader.remaining));
      }

      const evAbsStart = trackReader.position;
      const delta = await trackReader.readVarInt();
      if (firstDelta === undefined) {
        firstDelta = delta;
        firstBodyStart = trackReader.position;
      }

      scanState.absTick += delta;
      if (scanState.absTick > maxTick) maxTick = scanState.absTick;
      if (trackReader.remaining <= 0) break;

      const peek = await trackReader.peekUint8();
      let statusByte: number;
      if ((peek & 0x80) !== 0) {
        statusByte = await trackReader.readUint8();
        if (statusByte >= 0x80 && statusByte <= 0xef) {
          scanState.runningStatus = statusByte;
        } else if (statusByte === 0xf0 || statusByte === 0xf7 || statusByte === 0xff) {
          scanState.runningStatus = 0;
        }
      } else {
        if (scanState.runningStatus === 0) {
          throw new Error('Invalid MIDI running status byte encountered.');
        }
        statusByte = scanState.runningStatus;
      }

      if (statusByte === 0xff) {
        const metaType = await trackReader.readUint8();
        const len = await trackReader.readVarInt();
        if (metaType === 0x2f) {
          eotPos = evAbsStart;
          eotDelta = delta;
          await trackReader.skip(len);
          break;
        }
        if (metaType === 0x03) {
          scanState.hasStrippedMeta = true;
          const data = await trackReader.readBytes(len);
          if (!trackName) trackName = decodeText(data);
        } else if (metaType === 0x51 && len === 3) {
          scanState.hasStrippedMeta = true;
          const data = await trackReader.readBytes(len);
          const mpqn = (data[0] << 16) | (data[1] << 8) | data[2];
          if (mpqn > 0 && rawTempoPoints.length < 16384) {
            rawTempoPoints.push({ absTick: scanState.absTick, mpqn, bpm: 60_000_000 / mpqn });
          }
        } else if (metaType === 0x58 && len >= 2) {
          scanState.hasStrippedMeta = true;
          const data = await trackReader.readBytes(len);
          if (timeSignatures.length < 1024) {
            timeSignatures.push({
              absTick: scanState.absTick,
              numerator: data[0],
              denominator: Math.pow(2, data[1]),
            });
          }
        } else if (metaType === 0x59) {
          scanState.hasStrippedMeta = true;
          await trackReader.skip(len);
        } else {
          await trackReader.skip(len);
        }
      } else if (statusByte === 0xf0 || statusByte === 0xf7) {
        const len = await trackReader.readVarInt();
        await trackReader.skip(len);
      } else if (statusByte >= 0x80 && statusByte <= 0xef) {
        const statusType = statusByte & 0xf0;
        const channel = statusByte & 0x0f;
        const data1 = (await trackReader.readUint8()) & 0x7f;
        const hasTwo = statusType !== 0xc0 && statusType !== 0xd0;
        const data2 = hasTwo ? (await trackReader.readUint8()) & 0x7f : 0;

        scanState.channelsMask |= 1 << channel;

        if (statusType === 0x90 && data2 > 0) {
          scanState.totalNoteCount++;
          scanState.seenNotes++;
          if (data1 < scanState.minPitch) scanState.minPitch = data1;
          if (data1 > scanState.maxPitch) scanState.maxPitch = data1;

          if (scanState.sampleCount < PREVIEW_SAMPLE_CAP) {
            const idx = scanState.sampleCount++;
            sampleTicks[idx] = scanState.absTick;
            samplePitches[idx] = data1;
            sampleVelocities[idx] = data2;
            sampleChannels[idx] = channel;
          } else if (scanState.seenNotes >= scanState.nextSampleAt) {
            const r = Math.floor(Math.random() * PREVIEW_SAMPLE_CAP);
            sampleTicks[r] = scanState.absTick;
            samplePitches[r] = data1;
            sampleVelocities[r] = data2;
            sampleChannels[r] = channel;
            scanState.wSample *= Math.exp(Math.log(Math.max(1e-12, Math.random())) / PREVIEW_SAMPLE_CAP);
            scanState.nextSampleAt =
              scanState.seenNotes +
              Math.floor(
                Math.log(Math.max(1e-12, Math.random())) /
                  Math.log(Math.max(1e-12, 1 - scanState.wSample))
              ) +
              1;
          }
        }
      }
    }

    if (scanState.absTick > maxTick) maxTick = scanState.absTick;

    trackSpans.push({
      trackIndex: t,
      name: trackName || `Track ${t + 1}`,
      dataStart,
      dataEnd,
      eotPos,
      eotDelta,
      hasStrippedMeta: scanState.hasStrippedMeta,
      firstDelta,
      firstBodyStart,
    });

    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - lastReportMs >= 80) {
      lastReportMs = now;
      onProgress?.(Math.min(0.99, dataEnd / Math.max(1, source.size)));
    }
  }

  if (trackSpans.length === 0) {
    throw new Error('No MIDI tracks found in file.');
  }

  rawTempoPoints.sort((a, b) => a.absTick - b.absTick);
  const tempoMap: TempoPoint[] = [];
  for (const pt of rawTempoPoints) {
    if (tempoMap.length > 0 && tempoMap[tempoMap.length - 1].absTick === pt.absTick) {
      tempoMap[tempoMap.length - 1] = pt;
    } else {
      tempoMap.push(pt);
    }
  }
  if (tempoMap.length === 0 || tempoMap[0].absTick > 0) {
    tempoMap.unshift({ absTick: 0, mpqn: 500_000, bpm: 120 });
  }

  timeSignatures.sort((a, b) => a.absTick - b.absTick);
  if (timeSignatures.length === 0) {
    timeSignatures.push({ absTick: 0, numerator: 4, denominator: 4 });
  }

  if (scanState.minPitch > scanState.maxPitch) {
    scanState.minPitch = 36;
    scanState.maxPitch = 84;
  }

  const cumTempoSec = buildCumTempoSeconds(ppq, tempoMap);
  const densityGrid = new Uint8Array(DENSITY_COLS * DENSITY_ROWS);
  const pitchSpan = Math.max(12, scanState.maxPitch - scanState.minPitch + 1);
  const safeMaxTick = Math.max(1, maxTick);
  const previewNotes: MidiNote[] = new Array(scanState.sampleCount);

  for (let i = 0; i < scanState.sampleCount; i++) {
    const tTick = sampleTicks[i];
    const pitch = samplePitches[i];
    const col = Math.min(DENSITY_COLS - 1, Math.floor((tTick / safeMaxTick) * DENSITY_COLS));
    const row = Math.min(
      DENSITY_ROWS - 1,
      Math.floor(((pitch - scanState.minPitch) / pitchSpan) * (DENSITY_ROWS - 1))
    );
    const cell = row * DENSITY_COLS + col;
    if (densityGrid[cell] < 255) {
      densityGrid[cell]++;
    }

    const startSec = tickToSecondsFast(tTick, ppq, tempoMap, cumTempoSec);
    previewNotes[i] = {
      pitch,
      velocity: sampleVelocities[i],
      channel: sampleChannels[i],
      startTick: tTick,
      durationTick: Math.max(1, Math.round(ppq / 4)),
      startSec,
      durationSec: 0.15,
      trackIndex: 0,
    };
  }

  previewNotes.sort((a, b) => a.startTick - b.startTick || a.pitch - b.pitch);

  const channelsUsed: number[] = [];
  for (let c = 0; c < 16; c++) {
    if ((scanState.channelsMask & (1 << c)) !== 0) channelsUsed.push(c);
  }

  const durationSeconds = tickToSecondsFast(maxTick, ppq, tempoMap, cumTempoSec);
  onProgress?.(1);

  return {
    format,
    ppq,
    tracks: trackSpans.map((ts) => ({ name: ts.name, events: [] })),
    notes: previewNotes,
    tempoMap,
    timeSignatures,
    initialBpm: Math.round(tempoMap[0].bpm * 10) / 10,
    durationTicks: maxTick,
    durationSeconds,
    channelsUsed,
    trackCount: trackSpans.length,
    noteCount: scanState.totalNoteCount,
    isStreaming: true,
    trackByteSpans: trackSpans,
    densityGrid,
    densityMinPitch: scanState.minPitch,
    densityMaxPitch: scanState.maxPitch,
  };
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

export function buildStreamingPreviewMergeResult(
  slots: MidiSlotConfig[],
  options: MergeOptions
): MergeResult | null {
  const includedSlots = resolveIncludedSlots(slots);
  if (includedSlots.length === 0) return null;

  const anySolo = includedSlots.some((s) => s.solo);
  const slotMutedFlags = includedSlots.map((s) => isSlotMuted(s, anySolo));
  const activeSlots = includedSlots.filter((_, i) => !slotMutedFlags[i]);
  const tempoReferenceSlots = activeSlots.length > 0 ? activeSlots : includedSlots;
  const firstActiveIdx = slotMutedFlags.findIndex((m) => !m);
  const conductorTempoSlotIdx = firstActiveIdx >= 0 ? firstActiveIdx : 0;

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
  const slotSpans: MergedSlotSpan[] = [];
  let mergedTempoMap: TempoPoint[] = [];
  let slotNoteEntries: Array<{ note: MidiNote; slotIdx: number; muted: boolean }> = [];
  const slotStats: Array<{ estNotes: number; estBytes: number; muted: boolean }> = [];
  const channelsSet = new Set<number>();

  const layerConductor = buildLayerConductorTempoMap(tempoReferenceSlots, targetPpq, options.masterBpmOverride);
  let chainCursorTick = 0;
  let maxDurationTicks = 0;
  let totalNoteCount = 0;
  let totalActiveNoteCount = 0;
  let estimatedBytes = 14 + (options.format === 1 ? 64 : 24);

  if (options.masterBpmOverride !== null) {
    const mpqn = Math.round(60_000_000 / Math.max(20, Math.min(300, options.masterBpmOverride)));
    mergedTempoMap.push({ absTick: 0, mpqn, bpm: options.masterBpmOverride });
  }

  includedSlots.forEach((slot, idx) => {
    const isMuted = slotMutedFlags[idx];
    const parsed = slot.parsed!;
    const scale = targetPpq / parsed.ppq;
    const rawScaledDur = Math.max(1, Math.round(parsed.durationTicks * scale));
    const slotCut = resolveSlotCutTicks(slot, scale, targetPpq);
    const scaledDur = slotCut.durationTicks;
    const slotLoop = resolveSlotLoopPlan(slot, scaledDur, targetPpq);
    const finalSlotDur = slotLoop.finalDurationTicks;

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
        if (rem !== 0) tickOffset += barTicks - rem;
      }
    }

    if (options.masterBpmOverride === null) {
      if ((options.mode === 'layer' && idx === conductorTempoSlotIdx) || options.mode === 'chain') {
        const slotEnd = slotCut.endTick ?? rawScaledDur;
        let lastBeforeCut: TempoPoint | null = null;
        let hasAtCutStart = false;
        const singleCycleTempos: TempoPoint[] = [];
        for (const tp of parsed.tempoMap) {
          const scaledT = Math.round(tp.absTick * scale);
          if (slotCut.hasCut) {
            if (scaledT < slotCut.startTick) {
              lastBeforeCut = tp;
              continue;
            }
            if (scaledT >= slotEnd) continue;
            if (scaledT === slotCut.startTick) hasAtCutStart = true;
            singleCycleTempos.push({
              absTick: scaledT - slotCut.startTick,
              mpqn: tp.mpqn,
              bpm: tp.bpm,
            });
          } else {
            singleCycleTempos.push({
              absTick: scaledT,
              mpqn: tp.mpqn,
              bpm: tp.bpm,
            });
          }
        }
        if (slotCut.hasCut && lastBeforeCut && !hasAtCutStart) {
          singleCycleTempos.unshift({
            absTick: 0,
            mpqn: lastBeforeCut.mpqn,
            bpm: lastBeforeCut.bpm,
          });
        }
        const repLim = Math.min(256, slotLoop.repeatCount);
        for (let rep = 0; rep < repLim; rep++) {
          const base = rep * slotLoop.cycleTicks;
          for (const tp of singleCycleTempos) {
            const relTick = base + tp.absTick;
            if (slotLoop.targetEndTicks !== null && relTick >= slotLoop.targetEndTicks) continue;
            mergedTempoMap.push({
              absTick: relTick + tickOffset,
              mpqn: tp.mpqn,
              bpm: tp.bpm,
            });
          }
        }
      }
    }

    for (const ch of parsed.channelsUsed) {
      channelsSet.add(slot.channelOverride === 'original' ? ch : slot.channelOverride);
    }

    const spanEnd = tickOffset + finalSlotDur;
    if (spanEnd > maxDurationTicks) maxDurationTicks = spanEnd;

    const slotCutRatio = slotCut.hasCut ? Math.min(1, scaledDur / rawScaledDur) : 1;
    const singleCycleNotesCount = Math.round(parsed.noteCount * slotCutRatio);
    const slotLoopScale =
      slotLoop.targetEndTicks !== null && slotLoop.cycleTicks > 0
        ? slotLoop.targetEndTicks / slotLoop.cycleTicks
        : slotLoop.repeatCount;
    const estSlotNotes = Math.round(singleCycleNotesCount * slotLoopScale);
    const estSlotBytes = Math.round(slot.fileSizeBytes * slotCutRatio * slotLoopScale);
    totalNoteCount += estSlotNotes;
    if (!isMuted) totalActiveNoteCount += estSlotNotes;
    estimatedBytes += estSlotBytes;
    slotStats.push({ estNotes: estSlotNotes, estBytes: estSlotBytes, muted: isMuted });

    slotSpans.push({
      slotId: slot.id,
      fileName: slot.fileName || `Slot ${slot.id}`,
      startTick: tickOffset,
      endTick: spanEnd,
      noteCount: estSlotNotes,
      channelOverride: slot.channelOverride,
      muted: isMuted,
      activeTrackIndex: options.format === 1 ? idx + 1 : 0,
    });

    const perSlotCap = Math.max(128, Math.floor(PREVIEW_SAMPLE_CAP / includedSlots.length));
    const repCap = Math.max(1, Math.min(24, slotLoop.repeatCount));
    const perCycleCap = Math.max(32, Math.floor(perSlotCap / repCap));
    const srcNotes = parsed.notes;
    const stride = Math.max(1, Math.floor(srcNotes.length / perCycleCap));
    const cutEndBound = slotCut.endTick ?? rawScaledDur;

    const mutedRemap = isMuted ? buildMutedChannelRemap(slot, activeUsedChannels) : null;
    const sharedMutedSet =
      mutedRemap && mutedRemap.sharedChannels.length > 0 ? new Set(mutedRemap.sharedChannels) : null;

    const singleCycleSampled: MidiNote[] = [];
    for (let i = 0; i < srcNotes.length; i += stride) {
      const n = srcNotes[i];
      const scaledStart = Math.round(n.startTick * scale);
      if (slotCut.hasCut) {
        if (scaledStart < slotCut.startTick || scaledStart >= cutEndBound) {
          continue;
        }
      }
      const baseCh = slot.channelOverride === 'original' ? n.channel : slot.channelOverride;
      const ch = mutedRemap?.channelMap.get(baseCh) ?? baseCh;
      const isDrum = baseCh === 9 || (slot.channelOverride === 'original' && n.channel === 9);
      const pitch =
        slot.transpose !== 0 && !(options.preserveDrumChannelTranspose && isDrum)
          ? Math.max(0, Math.min(127, n.pitch + slot.transpose))
          : n.pitch;
      const velocity =
        isMuted && sharedMutedSet?.has(ch)
          ? 1
          : slot.velocityScale !== 1
            ? Math.max(1, Math.min(127, Math.round(n.velocity * slot.velocityScale)))
            : n.velocity;
      const relStart = slotCut.hasCut ? scaledStart - slotCut.startTick : scaledStart;
      const rawDurTick = Math.max(1, Math.round(n.durationTick * scale));
      const clippedDurTick = slotCut.hasCut
        ? Math.max(1, Math.min(rawDurTick, cutEndBound - scaledStart))
        : rawDurTick;
      singleCycleSampled.push({
        pitch,
        velocity,
        channel: ch,
        startTick: relStart,
        durationTick: clippedDurTick,
        startSec: 0,
        durationSec: n.durationSec,
        trackIndex: options.format === 1 ? idx + 1 : 0,
      });
    }

    const repStride = Math.max(1, Math.floor(slotLoop.repeatCount / Math.max(1, Math.floor(perSlotCap / Math.max(1, singleCycleSampled.length)))));
    let pushedForSlot = 0;
    for (let rep = 0; rep < slotLoop.repeatCount && pushedForSlot < perSlotCap; rep += repStride) {
      const cycleBase = rep * slotLoop.cycleTicks;
      for (const n of singleCycleSampled) {
        const relTick = cycleBase + n.startTick;
        if (slotLoop.targetEndTicks !== null && relTick >= slotLoop.targetEndTicks) continue;
        const durTick =
          slotLoop.targetEndTicks !== null
            ? Math.max(1, Math.min(n.durationTick, slotLoop.targetEndTicks - relTick))
            : n.durationTick;
        slotNoteEntries.push({
          slotIdx: idx,
          muted: isMuted,
          note: {
            ...n,
            startTick: tickOffset + relTick,
            durationTick: durTick,
          },
        });
        pushedForSlot++;
        if (pushedForSlot >= perSlotCap) break;
      }
    }

    if (options.mode === 'chain') {
      chainCursorTick = spanEnd + Math.max(0, Math.round(options.chainGapBeats * targetPpq));
    }
  });

  if (mergedTempoMap.length === 0) {
    const bpm = tempoReferenceSlots[0].parsed!.initialBpm || 120;
    mergedTempoMap.push({ absTick: 0, mpqn: Math.round(60_000_000 / bpm), bpm });
  }
  mergedTempoMap.sort((a, b) => a.absTick - b.absTick);

  // Apply Master Timeline Cut preview adjustment if enabled
  const masterCut = resolveMasterCutTicks(
    options.masterCut,
    targetPpq,
    mergedTempoMap,
    maxDurationTicks
  );
  if (masterCut.hasCut) {
    const mStart = masterCut.startTick;
    const mEnd = masterCut.endTick;
    const uncutTotal = Math.max(1, maxDurationTicks);

    if (masterCut.operation === 'keep') {
      const keptDur = Math.max(0, mEnd - mStart);
      const keepRatio = Math.min(1, keptDur / uncutTotal);
      totalNoteCount = Math.round(totalNoteCount * keepRatio);
      totalActiveNoteCount = Math.round(totalActiveNoteCount * keepRatio);
      estimatedBytes = Math.max(256, Math.round(estimatedBytes * keepRatio));
      for (let i = 0; i < slotStats.length; i++) {
        slotStats[i].estNotes = Math.round(slotStats[i].estNotes * keepRatio);
        slotStats[i].estBytes = Math.round(slotStats[i].estBytes * keepRatio);
        slotSpans[i].noteCount = slotStats[i].estNotes;
      }
      maxDurationTicks = keptDur;

      const filtered: Array<{ note: MidiNote; slotIdx: number; muted: boolean }> = [];
      for (const entry of slotNoteEntries) {
        const n = entry.note;
        if (n.startTick >= mStart && n.startTick < mEnd) {
          filtered.push({
            slotIdx: entry.slotIdx,
            muted: entry.muted,
            note: {
              ...n,
              startTick: n.startTick - mStart,
              durationTick: Math.max(1, Math.min(n.durationTick, mEnd - n.startTick)),
            },
          });
        }
      }
      slotNoteEntries = filtered;

      const cutTempos: TempoPoint[] = [];
      let lastBefore: TempoPoint | null = null;
      let hasAtZero = false;
      for (const tp of mergedTempoMap) {
        if (tp.absTick < mStart) {
          lastBefore = tp;
        } else if (tp.absTick < mEnd) {
          if (tp.absTick === mStart) hasAtZero = true;
          cutTempos.push({ ...tp, absTick: tp.absTick - mStart });
        }
      }
      if (lastBefore && !hasAtZero) {
        cutTempos.unshift({ ...lastBefore, absTick: 0 });
      }
      if (cutTempos.length === 0) {
        cutTempos.push({ ...mergedTempoMap[0], absTick: 0 });
      }
      mergedTempoMap = cutTempos;
    } else {
      const gap = Math.max(0, mEnd - mStart);
      const remDur = Math.max(0, uncutTotal - gap);
      const remRatio = Math.min(1, remDur / uncutTotal);
      totalNoteCount = Math.round(totalNoteCount * remRatio);
      totalActiveNoteCount = Math.round(totalActiveNoteCount * remRatio);
      estimatedBytes = Math.max(256, Math.round(estimatedBytes * remRatio));
      for (let i = 0; i < slotStats.length; i++) {
        slotStats[i].estNotes = Math.round(slotStats[i].estNotes * remRatio);
        slotStats[i].estBytes = Math.round(slotStats[i].estBytes * remRatio);
        slotSpans[i].noteCount = slotStats[i].estNotes;
      }
      maxDurationTicks = remDur;

      const filtered: Array<{ note: MidiNote; slotIdx: number; muted: boolean }> = [];
      for (const entry of slotNoteEntries) {
        const n = entry.note;
        if (n.startTick < mStart) {
          filtered.push({
            slotIdx: entry.slotIdx,
            muted: entry.muted,
            note: {
              ...n,
              durationTick: Math.max(1, Math.min(n.durationTick, mStart - n.startTick)),
            },
          });
        } else if (n.startTick >= mEnd) {
          filtered.push({
            slotIdx: entry.slotIdx,
            muted: entry.muted,
            note: {
              ...n,
              startTick: n.startTick - gap,
            },
          });
        }
      }
      slotNoteEntries = filtered;

      const cutTempos: TempoPoint[] = [];
      let gapTempo: TempoPoint | null = null;
      for (const tp of mergedTempoMap) {
        if (tp.absTick < mStart) {
          cutTempos.push(tp);
        } else if (tp.absTick < mEnd) {
          gapTempo = tp;
        } else {
          if (gapTempo) {
            cutTempos.push({ ...gapTempo, absTick: mStart });
            gapTempo = null;
          }
          cutTempos.push({ ...tp, absTick: tp.absTick - gap });
        }
      }
      if (gapTempo) {
        cutTempos.push({ ...gapTempo, absTick: mStart });
      }
      if (cutTempos.length === 0) {
        cutTempos.push({ ...mergedTempoMap[0], absTick: 0 });
      }
      mergedTempoMap = cutTempos;
    }
  }

  // Apply Master Whole-Sequence Loop (supporting repeatCount, masterLoopEndSec, and first-N masterLoopTracks)
  const masterLoop = resolveMasterLoopPlan(options, maxDurationTicks, targetPpq, mergedTempoMap);
  if (masterLoop.hasLoop) {
    const tracksLimit =
      options.masterLoopTracks !== undefined &&
      options.masterLoopTracks !== null &&
      options.masterLoopTracks >= 1
        ? Math.min(Math.floor(options.masterLoopTracks), Math.max(1, activeSlots.length || includedSlots.length))
        : includedSlots.length;
    const masterScale =
      masterLoop.targetEndTicks !== null && masterLoop.cycleTicks > 0
        ? masterLoop.targetEndTicks / masterLoop.cycleTicks
        : masterLoop.repeatCount;

    const slotIsLooped = new Array<boolean>(slotStats.length).fill(false);
    let activeOrdinal = 0;
    let newTotalNotes = 0;
    let newActiveNotes = 0;
    let newEstBytes = 14 + (options.format === 1 ? 64 : 24);
    for (let i = 0; i < slotStats.length; i++) {
      if (!slotStats[i].muted && activeOrdinal < tracksLimit) {
        slotIsLooped[i] = true;
        slotStats[i].estNotes = Math.round(slotStats[i].estNotes * masterScale);
        slotStats[i].estBytes = Math.round(slotStats[i].estBytes * masterScale);
        slotSpans[i].noteCount = slotStats[i].estNotes;
        slotSpans[i].endTick =
          masterLoop.targetEndTicks !== null
            ? masterLoop.targetEndTicks
            : slotSpans[i].endTick + (masterLoop.repeatCount - 1) * masterLoop.cycleTicks;
      }
      if (!slotStats[i].muted) activeOrdinal++;
      newTotalNotes += slotStats[i].estNotes;
      if (!slotStats[i].muted) newActiveNotes += slotStats[i].estNotes;
      newEstBytes += slotStats[i].estBytes;
    }
    totalNoteCount = newTotalNotes;
    totalActiveNoteCount = newActiveNotes;
    estimatedBytes = newEstBytes;
    maxDurationTicks = masterLoop.finalDurationTicks;

    // Repeat tempo events across master cycles
    const loopedTempos: TempoPoint[] = [];
    const tempoRepLimit = Math.min(256, masterLoop.repeatCount);
    for (let rep = 0; rep < tempoRepLimit; rep++) {
      const base = rep * masterLoop.cycleTicks;
      for (const tp of mergedTempoMap) {
        const absTick = base + tp.absTick;
        if (masterLoop.targetEndTicks !== null && absTick >= masterLoop.targetEndTicks) continue;
        loopedTempos.push({ ...tp, absTick });
      }
    }
    if (loopedTempos.length > 0) {
      loopedTempos.sort((a, b) => a.absTick - b.absTick);
      mergedTempoMap = loopedTempos;
    }

    // Repeat preview note samples (unlooped / muted remain at cycle 0 only)
    const expanded: Array<{ note: MidiNote; slotIdx: number; muted: boolean }> = [];
    const loopedEntries = slotNoteEntries.filter((e) => slotIsLooped[e.slotIdx]);
    const unloopedEntries = slotNoteEntries.filter((e) => !slotIsLooped[e.slotIdx]);
    for (const e of unloopedEntries) {
      expanded.push(e);
    }
    if (loopedEntries.length > 0) {
      const budget = Math.max(256, PREVIEW_SAMPLE_CAP - unloopedEntries.length);
      const maxRepsFit = Math.max(1, Math.floor(budget / loopedEntries.length));
      const repStride = Math.max(1, Math.floor(masterLoop.repeatCount / maxRepsFit));
      for (let rep = 0; rep < masterLoop.repeatCount && expanded.length < PREVIEW_SAMPLE_CAP; rep += repStride) {
        const base = rep * masterLoop.cycleTicks;
        for (const e of loopedEntries) {
          const n = e.note;
          const startTick = base + n.startTick;
          if (masterLoop.targetEndTicks !== null && startTick >= masterLoop.targetEndTicks) continue;
          const durTick =
            masterLoop.targetEndTicks !== null
              ? Math.max(1, Math.min(n.durationTick, masterLoop.targetEndTicks - startTick))
              : n.durationTick;
          expanded.push({
            slotIdx: e.slotIdx,
            muted: e.muted,
            note: {
              ...n,
              startTick,
              durationTick: durTick,
            },
          });
          if (expanded.length >= PREVIEW_SAMPLE_CAP) break;
        }
      }
    }
    slotNoteEntries = expanded;
  }

  let sampledEntries = slotNoteEntries;
  if (sampledEntries.length > PREVIEW_SAMPLE_CAP) {
    const stride = Math.ceil(sampledEntries.length / PREVIEW_SAMPLE_CAP);
    sampledEntries = sampledEntries.filter((_, i) => i % stride === 0);
  }

  const cumSec = buildCumTempoSeconds(targetPpq, mergedTempoMap);
  for (const e of sampledEntries) {
    e.note.startSec = tickToSecondsFast(e.note.startTick, targetPpq, mergedTempoMap, cumSec);
  }
  sampledEntries.sort((a, b) => a.note.startTick - b.note.startTick || a.note.pitch - b.note.pitch);
  const mergedNotes = sampledEntries.map((e) => e.note);
  const playbackNotes = sampledEntries.filter((e) => !e.muted).map((e) => e.note);

  const durationSeconds = tickToSecondsFast(maxDurationTicks, targetPpq, mergedTempoMap, cumSec);

  return {
    bytes: null,
    targetPpq,
    activeSlotCount: activeSlots.length,
    mutedSlotCount: includedSlots.length - activeSlots.length,
    activeNoteCount: totalActiveNoteCount,
    playbackNotes,
    slotSpans,
    isStreamingEstimate: true,
    estimatedOutputBytes: estimatedBytes,
    parsed: {
      format: options.format,
      ppq: targetPpq,
      tracks: [],
      notes: mergedNotes,
      tempoMap: mergedTempoMap,
      timeSignatures: tempoReferenceSlots[0].parsed!.timeSignatures,
      initialBpm: Math.round(mergedTempoMap[0].bpm * 10) / 10,
      durationTicks: maxDurationTicks,
      durationSeconds,
      channelsUsed: Array.from(channelsSet).sort((a, b) => a - b),
      trackCount: options.format === 1 ? includedSlots.length + 1 : 1,
      noteCount: totalNoteCount,
      isStreaming: true,
    },
  };
}

// ---------- Zero-Heap-Bloat / OPFS Disk Output Sink Writer ----------

interface TrackReservation {
  headerRef: number; // byte offset in OPFS or part index in BlobSink
  startTotalBytes: number;
  headerBuf?: Uint8Array<ArrayBuffer>;
}

class StreamingMidiWriter {
  private readonly parts: BlobPart[] = [];
  private activeBuf: Uint8Array<ArrayBuffer> = new Uint8Array(WRITE_CHUNK_SIZE);
  private activePos = 0;
  private totalWritten = 0;
  private outRunningStatus = 0;
  private currentTrackStartBytes = 0;
  private mthdHeaderBuf: Uint8Array<ArrayBuffer> | null = null;

  private opfsHandle: OpfsSyncAccessHandle | null = null;
  private opfsFileHandle: OpfsFileHandle | null = null;
  private opfsCursor = 0;

  private constructor(
    opfsHandle: OpfsSyncAccessHandle | null,
    opfsFileHandle: OpfsFileHandle | null
  ) {
    this.opfsHandle = opfsHandle;
    this.opfsFileHandle = opfsFileHandle;
  }

  static async create(estimatedOutputBytes: number): Promise<StreamingMidiWriter> {
    if (IS_WORKER && estimatedOutputBytes >= 64 * 1024 * 1024) {
      try {
        const storage = (navigator as unknown as {
          storage?: {
            getDirectory?: () => Promise<OpfsDirHandle>;
            estimate?: () => Promise<{ quota?: number; usage?: number }>;
          };
        }).storage;

        if (storage?.getDirectory) {
          let quotaOk = true;
          if (storage.estimate) {
            const est = await storage.estimate();
            if (typeof est.quota === 'number' && typeof est.usage === 'number') {
              const free = est.quota - est.usage;
              if (free < estimatedOutputBytes * 1.1) {
                quotaOk = false;
              }
            }
          }
          if (quotaOk) {
            const dir = await storage.getDirectory();
            // Remove older temp merge files so repeated exports never leak disk space
            if (dir.keys) {
              try {
                for await (const key of dir.keys()) {
                  if (key.startsWith('_midi_merge_tmp_')) {
                    await dir.removeEntry(key);
                  }
                }
              } catch {
                // Ignore cleanup iteration errors
              }
            }
            const fileName = `_midi_merge_tmp_${Date.now()}.mid`;
            const fileHandle = await dir.getFileHandle(fileName, { create: true });
            if (fileHandle.createSyncAccessHandle) {
              const syncHandle = await fileHandle.createSyncAccessHandle();
              syncHandle.truncate(0);
              return new StreamingMidiWriter(syncHandle, fileHandle);
            }
          }
        }
      } catch {
        // Fallback smoothly to zero-heap-bloat Blob sink
      }
    }
    return new StreamingMidiWriter(null, null);
  }

  get totalBytes(): number {
    return this.totalWritten;
  }

  get currentTrackBodyBytes(): number {
    return this.totalWritten - this.currentTrackStartBytes;
  }

  resetRunningStatus(): void {
    this.outRunningStatus = 0;
  }

  setRunningStatus(status: number): void {
    this.outRunningStatus = status;
  }

  getScratchBuffer(): Uint8Array<ArrayBuffer> {
    return this.activeBuf;
  }

  getScratchPos(): number {
    return this.activePos;
  }

  commitScratchPos(newPos: number): void {
    const added = newPos - this.activePos;
    this.activePos = newPos;
    this.totalWritten += added;
  }

  flushActive(): void {
    if (this.activePos === 0) return;
    const slice = this.activeBuf.subarray(0, this.activePos);
    if (this.opfsHandle) {
      this.opfsHandle.write(slice, { at: this.opfsCursor });
      this.opfsCursor += this.activePos;
    } else {
      // Immediately copy into out-of-V8-heap Blink Blob and reuse activeBuf!
      this.parts.push(new Blob([slice]));
    }
    this.activePos = 0;
  }

  writeMThdHeader(format: number, trackCount: number, ppq: number): void {
    const header = new Uint8Array(14);
    header[0] = 0x4d; // M
    header[1] = 0x54; // T
    header[2] = 0x68; // h
    header[3] = 0x64; // d
    header[4] = 0;
    header[5] = 0;
    header[6] = 0;
    header[7] = 6;
    header[8] = (format >> 8) & 0xff;
    header[9] = format & 0xff;
    header[10] = (trackCount >> 8) & 0xff;
    header[11] = trackCount & 0xff;
    header[12] = (ppq >> 8) & 0xff;
    header[13] = ppq & 0xff;

    if (this.opfsHandle) {
      this.opfsHandle.write(header, { at: 0 });
      this.opfsCursor = 14;
    } else {
      this.mthdHeaderBuf = header;
      this.parts.push(header);
    }
    this.totalWritten = 14;
  }

  patchMThdTrackCount(trackCount: number): void {
    const hi = (trackCount >> 8) & 0xff;
    const lo = trackCount & 0xff;
    if (this.opfsHandle) {
      this.opfsHandle.write(new Uint8Array([hi, lo]), { at: 10 });
    } else if (this.mthdHeaderBuf) {
      this.mthdHeaderBuf[10] = hi;
      this.mthdHeaderBuf[11] = lo;
    }
  }

  writeByte(b: number): void {
    if (this.activePos >= WRITE_CHUNK_SIZE) {
      this.flushActive();
    }
    this.activeBuf[this.activePos++] = b & 0xff;
    this.totalWritten++;
  }

  writeBytes(bytes: Uint8Array): void {
    let offset = 0;
    while (offset < bytes.length) {
      if (this.activePos >= WRITE_CHUNK_SIZE) {
        this.flushActive();
      }
      const space = WRITE_CHUNK_SIZE - this.activePos;
      const toCopy = Math.min(space, bytes.length - offset);
      this.activeBuf.set(bytes.subarray(offset, offset + toCopy), this.activePos);
      this.activePos += toCopy;
      this.totalWritten += toCopy;
      offset += toCopy;
    }
  }

  writeVarInt(value: number): void {
    const v = value <= 0 ? 0 : value >= 0x0fffffff ? 0x0fffffff : value | 0;
    if (v < 0x80) {
      this.writeByte(v);
      return;
    }
    if (v < 0x4000) {
      this.writeByte(((v >> 7) & 0x7f) | 0x80);
      this.writeByte(v & 0x7f);
      return;
    }
    if (v < 0x200000) {
      this.writeByte(((v >> 14) & 0x7f) | 0x80);
      this.writeByte(((v >> 7) & 0x7f) | 0x80);
      this.writeByte(v & 0x7f);
      return;
    }
    this.writeByte(((v >> 21) & 0x7f) | 0x80);
    this.writeByte(((v >> 14) & 0x7f) | 0x80);
    this.writeByte(((v >> 7) & 0x7f) | 0x80);
    this.writeByte(v & 0x7f);
  }

  writeChannelEvent(
    delta: number,
    status: number,
    data1: number,
    data2: number,
    hasData2: boolean
  ): void {
    const d = delta <= 0 ? 0 : delta >= 0x0fffffff ? 0x0fffffff : delta | 0;
    const useRunning = status === this.outRunningStatus;
    if (this.activePos + 7 <= WRITE_CHUNK_SIZE) {
      const buf = this.activeBuf;
      let p = this.activePos;
      if (d < 0x80) {
        buf[p++] = d;
      } else if (d < 0x4000) {
        buf[p++] = ((d >> 7) & 0x7f) | 0x80;
        buf[p++] = d & 0x7f;
      } else if (d < 0x200000) {
        buf[p++] = ((d >> 14) & 0x7f) | 0x80;
        buf[p++] = ((d >> 7) & 0x7f) | 0x80;
        buf[p++] = d & 0x7f;
      } else {
        buf[p++] = ((d >> 21) & 0x7f) | 0x80;
        buf[p++] = ((d >> 14) & 0x7f) | 0x80;
        buf[p++] = ((d >> 7) & 0x7f) | 0x80;
        buf[p++] = d & 0x7f;
      }
      if (!useRunning) {
        buf[p++] = status;
        this.outRunningStatus = status;
      }
      buf[p++] = data1;
      if (hasData2) {
        buf[p++] = data2;
      }
      this.totalWritten += p - this.activePos;
      this.activePos = p;
      return;
    }

    this.writeVarInt(d);
    if (!useRunning) {
      this.writeByte(status);
      this.outRunningStatus = status;
    }
    this.writeByte(data1);
    if (hasData2) this.writeByte(data2);
  }

  reserveTrackHeader(): TrackReservation {
    this.flushActive();
    this.outRunningStatus = 0;

    if (this.opfsHandle) {
      const headerOffset = this.opfsCursor;
      const header = new Uint8Array([0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 0]);
      this.opfsHandle.write(header, { at: headerOffset });
      this.opfsCursor += 8;
      this.totalWritten += 8;
      this.currentTrackStartBytes = this.totalWritten;
      return { headerRef: headerOffset, startTotalBytes: this.totalWritten };
    }

    const headerBuf = new Uint8Array([0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 0]);
    const headerPartIndex = this.parts.length;
    this.parts.push(headerBuf);
    this.totalWritten += 8;
    this.currentTrackStartBytes = this.totalWritten;
    return { headerRef: headerPartIndex, startTotalBytes: this.totalWritten, headerBuf };
  }

  finalizeTrackHeader(reservation: TrackReservation): void {
    this.flushActive();
    this.outRunningStatus = 0;
    const bodyLen = (this.totalWritten - reservation.startTotalBytes) >>> 0;
    const lenBytes = new Uint8Array([
      (bodyLen >>> 24) & 0xff,
      (bodyLen >>> 16) & 0xff,
      (bodyLen >>> 8) & 0xff,
      bodyLen & 0xff,
    ]);

    if (this.opfsHandle) {
      this.opfsHandle.write(lenBytes, { at: reservation.headerRef + 4 });
    } else if (reservation.headerBuf) {
      reservation.headerBuf[4] = lenBytes[0];
      reservation.headerBuf[5] = lenBytes[1];
      reservation.headerBuf[6] = lenBytes[2];
      reservation.headerBuf[7] = lenBytes[3];
      // Convert small header array to Blob so no Uint8Arrays remain in parts
      this.parts[reservation.headerRef] = new Blob([reservation.headerBuf]);
    }
  }

  async finishToBlob(): Promise<Blob> {
    this.flushActive();
    if (this.opfsHandle && this.opfsFileHandle) {
      this.opfsHandle.flush();
      this.opfsHandle.close();
      this.opfsHandle = null;
      return await this.opfsFileHandle.getFile();
    }
    if (this.mthdHeaderBuf) {
      this.parts[0] = new Blob([this.mthdHeaderBuf]);
      this.mthdHeaderBuf = null;
    }
    return new Blob(this.parts, { type: 'audio/midi' });
  }

  abortCleanup(): void {
    if (this.opfsHandle) {
      try {
        this.opfsHandle.close();
      } catch {
        // Ignore close error
      }
      this.opfsHandle = null;
    }
  }
}

// ---------- Direct Single-Track Synchronous Buffer Transformer (Tier 2) ----------

interface SingleTransformState {
  srcAbsTick: number;
  lastWrittenTick: number;
  inRunningStatus: number;
  outRunningStatus: number;
  notesWritten: number;
  processedEvents: number;
  hitSlow: boolean;
  ended: boolean;
}

function transformSingleTrackBufferSync(
  inBuf: Uint8Array<ArrayBufferLike>,
  inStart: number,
  inLen: number,
  writer: StreamingMidiWriter,
  state: SingleTransformState,
  scaleIsUnity: boolean,
  scaleFactor: number,
  tickOffset: number,
  overrideCh: number,
  hasTranspose: boolean,
  transposeVal: number,
  preserveDrums: boolean,
  hasVelScale: boolean,
  velScaleVal: number
): number {
  const safeInEnd = inLen - 12;
  let inPos = inStart;
  let srcAbsTick = state.srcAbsTick;
  let lastWrittenTick = state.lastWrittenTick;
  let inRS = state.inRunningStatus;
  let outRS = state.outRunningStatus;
  let notesWritten = state.notesWritten;
  let processed = state.processedEvents;
  let hitSlow = false;

  let outBuf = writer.getScratchBuffer();
  let outPos = writer.getScratchPos();
  const safeOutLimit = WRITE_CHUNK_SIZE - 12;

  while (inPos <= safeInEnd) {
    // Stop cleanly before MTrk uint32 limit (~3.8 GB) so caller can split into continuation track
    if (writer.currentTrackBodyBytes + (outPos - writer.getScratchPos()) >= MAX_MTRK_BODY_BYTES) {
      break;
    }

    if (outPos >= safeOutLimit) {
      writer.commitScratchPos(outPos);
      writer.flushActive();
      outBuf = writer.getScratchBuffer();
      outPos = writer.getScratchPos();
    }

    const evStart = inPos;
    const savedSrcTick = srcAbsTick;
    const savedInRS = inRS;

    let delta = inBuf[inPos++];
    if (delta >= 0x80) {
      delta &= 0x7f;
      let b = inBuf[inPos++];
      delta = (delta << 7) | (b & 0x7f);
      if (b >= 0x80) {
        b = inBuf[inPos++];
        delta = (delta << 7) | (b & 0x7f);
        if (b >= 0x80) {
          b = inBuf[inPos++];
          delta = (delta << 7) | (b & 0x7f);
        }
      }
    }
    srcAbsTick += delta;

    let statusByte = inBuf[inPos];
    if (statusByte >= 0x80) {
      if (statusByte >= 0xf0) {
        inPos = evStart;
        srcAbsTick = savedSrcTick;
        inRS = savedInRS;
        hitSlow = true;
        break;
      }
      inPos++;
      inRS = statusByte;
    } else {
      if (inRS === 0) {
        state.ended = true;
        break;
      }
      statusByte = inRS;
    }

    const statusType = statusByte & 0xf0;
    const origCh = statusByte & 0x0f;
    let d1 = inBuf[inPos++] & 0x7f;
    const hasD2 = statusType !== 0xc0 && statusType !== 0xd0;
    let d2 = hasD2 ? inBuf[inPos++] & 0x7f : 0;

    const ch = overrideCh >= 0 ? overrideCh : origCh;
    if (hasTranspose) {
      if (statusType === 0x80 || statusType === 0x90 || statusType === 0xa0) {
        const isDrum = ch === 9 || (overrideCh < 0 && origCh === 9);
        if (!(preserveDrums && isDrum)) {
          const t = d1 + transposeVal;
          d1 = t < 0 ? 0 : t > 127 ? 127 : t;
        }
      }
    }
    if (hasVelScale && statusType === 0x90 && d2 > 0) {
      const v = Math.round(d2 * velScaleVal);
      d2 = v < 1 ? 1 : v > 127 ? 127 : v;
    }
    if (statusType === 0x90 && d2 > 0) {
      notesWritten++;
    }

    const outAbsTick = scaleIsUnity
      ? srcAbsTick + tickOffset
      : Math.max(0, Math.round(srcAbsTick * scaleFactor) + tickOffset);
    const outTick = outAbsTick > lastWrittenTick ? outAbsTick : lastWrittenTick;
    let outDelta = outTick - lastWrittenTick;
    if (outDelta >= 0x0fffffff) outDelta = 0x0fffffff;
    lastWrittenTick = outTick;

    // Encode delta VLQ straight into outBuf
    if (outDelta < 0x80) {
      outBuf[outPos++] = outDelta;
    } else if (outDelta < 0x4000) {
      outBuf[outPos++] = ((outDelta >> 7) & 0x7f) | 0x80;
      outBuf[outPos++] = outDelta & 0x7f;
    } else if (outDelta < 0x200000) {
      outBuf[outPos++] = ((outDelta >> 14) & 0x7f) | 0x80;
      outBuf[outPos++] = ((outDelta >> 7) & 0x7f) | 0x80;
      outBuf[outPos++] = outDelta & 0x7f;
    } else {
      outBuf[outPos++] = ((outDelta >> 21) & 0x7f) | 0x80;
      outBuf[outPos++] = ((outDelta >> 14) & 0x7f) | 0x80;
      outBuf[outPos++] = ((outDelta >> 7) & 0x7f) | 0x80;
      outBuf[outPos++] = outDelta & 0x7f;
    }

    const outStatus = statusType | ch;
    if (outStatus !== outRS) {
      outBuf[outPos++] = outStatus;
      outRS = outStatus;
    }
    outBuf[outPos++] = d1;
    if (hasD2) {
      outBuf[outPos++] = d2;
    }
    processed++;
  }

  writer.commitScratchPos(outPos);
  writer.setRunningStatus(outRS);

  state.srcAbsTick = srcAbsTick;
  state.lastWrittenTick = lastWrittenTick;
  state.inRunningStatus = inRS;
  state.outRunningStatus = outRS;
  state.notesWritten = notesWritten;
  state.processedEvents = processed;
  state.hitSlow = hitSlow;
  return inPos;
}

// ---------- K-Way Min-Heap Event Stream Merger (Tier 3) ----------

interface MutableStreamEvent {
  absTick: number;
  priority: number;
  kind: 'channel' | 'meta' | 'sysex';
  statusType: number;
  channel: number;
  data1: number;
  data2: number;
  hasData2: boolean;
  metaType: number;
  statusByte: number;
  payload: Uint8Array;
}

class TrackEventCursor {
  private readonly reader: BufferedByteStream;
  private srcAbsTick = 0;
  private runningStatus = 0;
  private exhausted = false;
  private readonly scaleIsUnity: boolean;
  private readonly hasTranspose: boolean;
  private readonly transposeVal: number;
  private readonly hasVelScale: boolean;
  private readonly velScaleVal: number;
  private readonly overrideCh: number | null;
  readonly current: MutableStreamEvent = {
    absTick: 0,
    priority: 9,
    kind: 'channel',
    statusType: 0x90,
    channel: 0,
    data1: 0,
    data2: 0,
    hasData2: true,
    metaType: 0,
    statusByte: 0xf0,
    payload: new Uint8Array(0),
  };

  constructor(
    source: ByteSource,
    span: TrackByteSpan,
    private readonly scaleFactor: number,
    private readonly tickOffset: number,
    slot: MidiSlotConfig,
    private readonly preserveDrums: boolean,
    private readonly includeTempoAndTimeSig: boolean,
    private readonly overrideMasterTempo: boolean,
    private readonly isMuted = false,
    private readonly mutedChannelMap: ReadonlyMap<number, number> | null = null,
    private readonly sharedMutedChannels: ReadonlySet<number> | null = null
  ) {
    this.reader = new BufferedByteStream(source, span.dataEnd, span.dataStart, CURSOR_CHUNK_SIZE);
    this.scaleIsUnity = scaleFactor === 1;
    this.hasTranspose = slot.transpose !== 0;
    this.transposeVal = slot.transpose;
    this.hasVelScale = slot.velocityScale !== 1;
    this.velScaleVal = slot.velocityScale;
    this.overrideCh = slot.channelOverride === 'original' ? null : slot.channelOverride;
  }

  get done(): boolean {
    return this.exhausted;
  }

  tryAdvanceSync(): boolean | null {
    if (this.reader.remaining <= 0) {
      this.exhausted = true;
      return false;
    }
    if (this.reader.bufferedRemaining < 10) {
      return null;
    }

    const buf = this.reader.rawBuffer;
    let pos = this.reader.rawLocalOffset;
    const evStart = pos;
    const savedTick = this.srcAbsTick;
    const savedRS = this.runningStatus;

    let delta = buf[pos++];
    if (delta >= 0x80) {
      delta &= 0x7f;
      let b = buf[pos++];
      delta = (delta << 7) | (b & 0x7f);
      if (b >= 0x80) {
        b = buf[pos++];
        delta = (delta << 7) | (b & 0x7f);
        if (b >= 0x80) {
          b = buf[pos++];
          delta = (delta << 7) | (b & 0x7f);
        }
      }
    }
    this.srcAbsTick += delta;

    let statusByte = buf[pos];
    if (statusByte >= 0x80) {
      if (statusByte >= 0xf0) {
        this.reader.commitLocalOffset(evStart);
        this.srcAbsTick = savedTick;
        this.runningStatus = savedRS;
        return null;
      }
      pos++;
      this.runningStatus = statusByte;
    } else {
      if (this.runningStatus === 0) {
        this.exhausted = true;
        return false;
      }
      statusByte = this.runningStatus;
    }

    const outTick = this.scaleIsUnity
      ? this.srcAbsTick + this.tickOffset
      : Math.max(0, Math.round(this.srcAbsTick * this.scaleFactor) + this.tickOffset);

    const statusType = statusByte & 0xf0;
    const origChannel = statusByte & 0x0f;
    let data1 = buf[pos++] & 0x7f;
    const hasData2 = statusType !== 0xc0 && statusType !== 0xd0;
    let data2 = hasData2 ? buf[pos++] & 0x7f : 0;

    this.reader.commitLocalOffset(pos);

    const baseChannel = this.overrideCh !== null ? this.overrideCh : origChannel;
    const channel = this.mutedChannelMap?.get(baseChannel) ?? baseChannel;
    if (this.isMuted && statusType === 0xb0 && (data1 === 7 || data1 === 11 || data1 === 121)) {
      return this.tryAdvanceSync();
    }
    if (this.hasTranspose) {
      const isNote = statusType === 0x80 || statusType === 0x90 || statusType === 0xa0;
      const isDrum = baseChannel === 9 || (this.overrideCh === null && origChannel === 9);
      if (isNote && !(this.preserveDrums && isDrum)) {
        data1 = Math.max(0, Math.min(127, data1 + this.transposeVal));
      }
    }
    if (statusType === 0x90 && data2 > 0) {
      if (this.isMuted && this.sharedMutedChannels?.has(channel)) {
        data2 = 1;
      } else if (this.hasVelScale) {
        data2 = Math.max(1, Math.min(127, Math.round(data2 * this.velScaleVal)));
      }
    }

    const cur = this.current;
    cur.absTick = outTick < 0 ? 0 : outTick;
    cur.kind = 'channel';
    cur.statusType = statusType;
    cur.channel = channel;
    cur.data1 = data1;
    cur.data2 = data2;
    cur.hasData2 = hasData2;
    cur.priority =
      statusType === 0x80 || (statusType === 0x90 && data2 === 0)
        ? 5
        : statusType === 0xc0
          ? 6
          : statusType === 0xb0
            ? 7
            : statusType === 0x90
              ? 8
              : 9;
    return true;
  }

  async advance(): Promise<boolean> {
    while (this.reader.remaining > 0) {
      if (this.reader.bufferedRemaining < 10) {
        await this.reader.ensureBuffered(Math.min(10, this.reader.remaining));
      }
      const fast = this.reader.bufferedRemaining >= 10;
      const delta = fast ? this.reader.fastVarInt() : await this.reader.readVarInt();
      this.srcAbsTick += delta;
      if (this.reader.remaining <= 0) break;

      const peek = fast ? this.reader.fastPeekUint8() : await this.reader.peekUint8();
      let statusByte: number;
      if ((peek & 0x80) !== 0) {
        statusByte = fast ? this.reader.fastUint8() : await this.reader.readUint8();
        if (statusByte >= 0x80 && statusByte <= 0xef) {
          this.runningStatus = statusByte;
        } else if (statusByte === 0xf0 || statusByte === 0xf7 || statusByte === 0xff) {
          this.runningStatus = 0;
        }
      } else {
        if (this.runningStatus === 0) {
          this.exhausted = true;
          return false;
        }
        statusByte = this.runningStatus;
      }

      const outTick = Math.max(0, Math.round(this.srcAbsTick * this.scaleFactor) + this.tickOffset);

      if (statusByte === 0xff) {
        const metaType = await this.reader.readUint8();
        const len = await this.reader.readVarInt();
        if (metaType === 0x2f) {
          await this.reader.skip(len);
          this.exhausted = true;
          return false;
        }
        if (metaType === 0x03) {
          await this.reader.skip(len);
          continue;
        }
        const isTempoOrSig = metaType === 0x51 || metaType === 0x58 || metaType === 0x59;
        if (isTempoOrSig) {
          if (!this.includeTempoAndTimeSig || (this.overrideMasterTempo && metaType === 0x51)) {
            await this.reader.skip(len);
            continue;
          }
        }
        const payload = await this.reader.readBytes(len);
        this.current.absTick = outTick;
        this.current.kind = 'meta';
        this.current.metaType = metaType;
        this.current.payload = payload;
        this.current.priority =
          metaType === 0x58 || metaType === 0x59 ? 1 : metaType === 0x51 ? 2 : 3;
        return true;
      } else if (statusByte === 0xf0 || statusByte === 0xf7) {
        const len = await this.reader.readVarInt();
        const payload = await this.reader.readBytes(len);
        if (this.isMuted && isResetSysexEvent(statusByte, payload)) {
          continue;
        }
        this.current.absTick = outTick;
        this.current.kind = 'sysex';
        this.current.statusByte = statusByte;
        this.current.payload = payload;
        this.current.priority = 4;
        return true;
      } else if (statusByte >= 0x80 && statusByte <= 0xef) {
        const statusType = statusByte & 0xf0;
        const origChannel = statusByte & 0x0f;
        let data1 = (fast ? this.reader.fastUint8() : await this.reader.readUint8()) & 0x7f;
        const hasData2 = statusType !== 0xc0 && statusType !== 0xd0;
        let data2 = hasData2
          ? (fast ? this.reader.fastUint8() : await this.reader.readUint8()) & 0x7f
          : 0;

        const baseChannel = this.overrideCh !== null ? this.overrideCh : origChannel;
        const channel = this.mutedChannelMap?.get(baseChannel) ?? baseChannel;
        if (this.isMuted && statusType === 0xb0 && (data1 === 7 || data1 === 11 || data1 === 121)) {
          continue;
        }
        const isNote = statusType === 0x80 || statusType === 0x90 || statusType === 0xa0;
        const isDrum = baseChannel === 9 || (this.overrideCh === null && origChannel === 9);

        if (isNote && this.hasTranspose && !(this.preserveDrums && isDrum)) {
          data1 = Math.max(0, Math.min(127, data1 + this.transposeVal));
        }
        if (statusType === 0x90 && data2 > 0) {
          if (this.isMuted && this.sharedMutedChannels?.has(channel)) {
            data2 = 1;
          } else if (this.hasVelScale) {
            data2 = Math.max(1, Math.min(127, Math.round(data2 * this.velScaleVal)));
          }
        }

        this.current.absTick = outTick;
        this.current.kind = 'channel';
        this.current.statusType = statusType;
        this.current.channel = channel;
        this.current.data1 = data1;
        this.current.data2 = data2;
        this.current.hasData2 = hasData2;
        this.current.priority =
          statusType === 0x80 || (statusType === 0x90 && data2 === 0)
            ? 5
            : statusType === 0xc0
              ? 6
              : statusType === 0xb0
                ? 7
                : statusType === 0x90
                  ? 8
                  : 9;
        return true;
      }
    }

    this.exhausted = true;
    return false;
  }
}

class CursorMinHeap {
  private readonly items: TrackEventCursor[] = [];

  get size(): number {
    return this.items.length;
  }

  private lessThan(a: TrackEventCursor, b: TrackEventCursor): boolean {
    if (a.current.absTick !== b.current.absTick) {
      return a.current.absTick < b.current.absTick;
    }
    return a.current.priority < b.current.priority;
  }

  push(cursor: TrackEventCursor): void {
    this.items.push(cursor);
    this.bubbleUp(this.items.length - 1);
  }

  peek(): TrackEventCursor | undefined {
    return this.items[0];
  }

  pop(): TrackEventCursor | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      this.sinkDown(0);
    }
    return top;
  }

  replaceTop(cursor: TrackEventCursor): void {
    this.items[0] = cursor;
    this.sinkDown(0);
  }

  private bubbleUp(idx: number): void {
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.lessThan(this.items[idx], this.items[parent])) {
        const tmp = this.items[idx];
        this.items[idx] = this.items[parent];
        this.items[parent] = tmp;
        idx = parent;
      } else {
        break;
      }
    }
  }

  private sinkDown(idx: number): void {
    const len = this.items.length;
    while (true) {
      const left = idx * 2 + 1;
      const right = left + 1;
      let smallest = idx;
      if (left < len && this.lessThan(this.items[left], this.items[smallest])) {
        smallest = left;
      }
      if (right < len && this.lessThan(this.items[right], this.items[smallest])) {
        smallest = right;
      }
      if (smallest === idx) break;
      const tmp = this.items[idx];
      this.items[idx] = this.items[smallest];
      this.items[smallest] = tmp;
      idx = smallest;
    }
  }
}

function writeStreamEvent(
  writer: StreamingMidiWriter,
  ev: MutableStreamEvent,
  lastTick: number
): number {
  const tick = ev.absTick > lastTick ? Math.round(ev.absTick) : lastTick;
  const delta = tick - lastTick;

  if (ev.kind === 'channel') {
    writer.writeChannelEvent(
      delta,
      (ev.statusType & 0xf0) | (ev.channel & 0x0f),
      ev.data1 & 0x7f,
      ev.data2 & 0x7f,
      ev.hasData2
    );
  } else if (ev.kind === 'meta') {
    writer.resetRunningStatus();
    writer.writeVarInt(delta);
    writer.writeByte(0xff);
    writer.writeByte(ev.metaType & 0x7f);
    writer.writeVarInt(ev.payload.length);
    writer.writeBytes(ev.payload);
  } else {
    writer.resetRunningStatus();
    writer.writeVarInt(delta);
    writer.writeByte(ev.statusByte);
    writer.writeVarInt(ev.payload.length);
    writer.writeBytes(ev.payload);
  }

  return tick;
}

/**
 * Low-overhead streaming cut sink: wraps StreamingMidiWriter to enforce
 * either per-slot trim ('keep') or master timeline ('keep' / 'remove')
 * with ~2 KB open-note tracking, program change preservation, and early stop.
 */
class CutFilterSink {
  private readonly openNotes = new Uint8Array(2048);
  private readonly savedPrograms = new Int16Array(16).fill(-1);
  private readonly programAtBoundary = new Uint8Array(16);
  private emittedBoundaryState: boolean;
  private enteredGap = false;
  private flushedGap = false;
  private endedEarly = false;
  lastOutTick = 0;
  notesWritten = 0;

  constructor(
    private readonly writer: StreamingMidiWriter,
    private readonly operation: CutOperation,
    private readonly startTick: number,
    private readonly endTick: number,
    private readonly hasFiniteEnd: boolean,
    private readonly initialStateTick = 0,
    private readonly clipAtAbsTick: number | null = null
  ) {
    this.emittedBoundaryState = operation === 'keep' && startTick === 0;
  }

  get stoppedEarly(): boolean {
    return this.endedEarly;
  }

  private writeNoteOff(tick: number, ch: number, pitch: number): void {
    const outTick = tick > this.lastOutTick ? tick : this.lastOutTick;
    this.writer.writeChannelEvent(outTick - this.lastOutTick, 0x80 | ch, pitch, 0, true);
    this.lastOutTick = outTick;
  }

  private flushOpenNotesAt(tick: number): void {
    const safeTick = this.clipAtAbsTick !== null ? Math.min(tick, this.clipAtAbsTick) : tick;
    for (let key = 0; key < 2048; key++) {
      while (this.openNotes[key] > 0) {
        this.openNotes[key]--;
        this.writeNoteOff(safeTick, (key >> 7) & 0x0f, key & 0x7f);
      }
    }
  }

  private flushSavedProgramsAt(tick: number): void {
    if (this.clipAtAbsTick !== null && tick >= this.clipAtAbsTick) return;
    for (let ch = 0; ch < 16; ch++) {
      if (this.savedPrograms[ch] >= 0 && !this.programAtBoundary[ch]) {
        const outTick = tick > this.lastOutTick ? tick : this.lastOutTick;
        this.writer.writeChannelEvent(outTick - this.lastOutTick, 0xc0 | ch, this.savedPrograms[ch], 0, false);
        this.lastOutTick = outTick;
        this.savedPrograms[ch] = -1;
      }
    }
  }

  emitEvent(ev: MutableStreamEvent, baseOffsetTick = 0): void {
    if (this.endedEarly) return;

    const absTick = ev.absTick;
    const isNoteOn = ev.kind === 'channel' && ev.statusType === 0x90 && ev.data2 > 0;
    const isNoteOff =
      ev.kind === 'channel' &&
      (ev.statusType === 0x80 || (ev.statusType === 0x90 && ev.data2 === 0));

    if (this.operation === 'keep') {
      const s = this.startTick;
      const e = this.endTick;

      if (absTick < s) {
        if (ev.kind === 'channel' && ev.statusType === 0xc0) {
          this.savedPrograms[ev.channel & 0x0f] = ev.data1 & 0x7f;
        }
        return;
      }

      if (this.hasFiniteEnd && (absTick > e || (absTick === e && !isNoteOff))) {
        if (absTick > e) {
          this.flushOpenNotesAt(baseOffsetTick + (e - s));
          this.endedEarly = true;
        }
        return;
      }

      const outTick = baseOffsetTick + (absTick - s);
      if (this.clipAtAbsTick !== null && (outTick > this.clipAtAbsTick || (outTick === this.clipAtAbsTick && !isNoteOff))) {
        if (outTick > this.clipAtAbsTick) {
          this.flushOpenNotesAt(this.clipAtAbsTick);
          this.endedEarly = true;
        }
        return;
      }

      if (outTick > baseOffsetTick && !this.emittedBoundaryState) {
        this.emittedBoundaryState = true;
        this.flushSavedProgramsAt(baseOffsetTick);
      }

      if (ev.kind === 'channel') {
        const ch = ev.channel & 0x0f;
        const d1 = ev.data1 & 0x7f;
        const key = (ch << 7) | d1;
        if (outTick === baseOffsetTick && !this.emittedBoundaryState && ev.statusType === 0xc0) {
          this.programAtBoundary[ch] = 1;
        }
        if (isNoteOn) {
          if (this.openNotes[key] < 255) this.openNotes[key]++;
          this.notesWritten++;
        } else if (isNoteOff) {
          if (this.openNotes[key] === 0) return;
          this.openNotes[key]--;
        }
        const monotonicTick = outTick > this.lastOutTick ? outTick : this.lastOutTick;
        this.writer.writeChannelEvent(
          monotonicTick - this.lastOutTick,
          (ev.statusType & 0xf0) | ch,
          d1,
          ev.data2 & 0x7f,
          ev.hasData2
        );
        this.lastOutTick = monotonicTick;
      } else {
        this.writer.resetRunningStatus();
        const monotonicTick = outTick > this.lastOutTick ? outTick : this.lastOutTick;
        this.writer.writeVarInt(monotonicTick - this.lastOutTick);
        this.lastOutTick = monotonicTick;
        if (ev.kind === 'meta') {
          this.writer.writeByte(0xff);
          this.writer.writeByte(ev.metaType & 0x7f);
        } else {
          this.writer.writeByte(ev.statusByte);
        }
        this.writer.writeVarInt(ev.payload.length);
        this.writer.writeBytes(ev.payload);
      }
      return;
    }

    // operation === 'remove': delete (startTick, endTick)
    const s = this.startTick;
    const e = this.endTick;
    const gap = Math.max(0, e - s);

    if (absTick < s || (absTick === s && isNoteOff)) {
      const outTick = baseOffsetTick + absTick;
      if (this.clipAtAbsTick !== null && (outTick > this.clipAtAbsTick || (outTick === this.clipAtAbsTick && !isNoteOff))) {
        if (outTick > this.clipAtAbsTick) {
          this.flushOpenNotesAt(this.clipAtAbsTick);
          this.endedEarly = true;
        }
        return;
      }
      if (ev.kind === 'channel') {
        const ch = ev.channel & 0x0f;
        const d1 = ev.data1 & 0x7f;
        const key = (ch << 7) | d1;
        if (isNoteOn) {
          if (this.openNotes[key] < 255) this.openNotes[key]++;
          this.notesWritten++;
        } else if (isNoteOff) {
          if (this.openNotes[key] === 0) return;
          this.openNotes[key]--;
        }
        const monotonicTick = outTick > this.lastOutTick ? outTick : this.lastOutTick;
        this.writer.writeChannelEvent(
          monotonicTick - this.lastOutTick,
          (ev.statusType & 0xf0) | ch,
          d1,
          ev.data2 & 0x7f,
          ev.hasData2
        );
        this.lastOutTick = monotonicTick;
      } else {
        this.writer.resetRunningStatus();
        const monotonicTick = outTick > this.lastOutTick ? outTick : this.lastOutTick;
        this.writer.writeVarInt(monotonicTick - this.lastOutTick);
        this.lastOutTick = monotonicTick;
        if (ev.kind === 'meta') {
          this.writer.writeByte(0xff);
          this.writer.writeByte(ev.metaType & 0x7f);
        } else {
          this.writer.writeByte(ev.statusByte);
        }
        this.writer.writeVarInt(ev.payload.length);
        this.writer.writeBytes(ev.payload);
      }
      return;
    }

    if (absTick < e) {
      if (!this.enteredGap) {
        this.enteredGap = true;
        this.flushOpenNotesAt(baseOffsetTick + s);
      }
      if (ev.kind === 'channel' && ev.statusType === 0xc0) {
        this.savedPrograms[ev.channel & 0x0f] = ev.data1 & 0x7f;
      }
      return;
    }

    if (!this.flushedGap) {
      this.flushedGap = true;
      if (!this.enteredGap) {
        this.enteredGap = true;
        this.flushOpenNotesAt(baseOffsetTick + s);
      }
      this.flushSavedProgramsAt(baseOffsetTick + s);
    }

    const outTick = baseOffsetTick + Math.max(s, absTick - gap);
    if (this.clipAtAbsTick !== null && (outTick > this.clipAtAbsTick || (outTick === this.clipAtAbsTick && !isNoteOff))) {
      if (outTick > this.clipAtAbsTick) {
        this.flushOpenNotesAt(this.clipAtAbsTick);
        this.endedEarly = true;
      }
      return;
    }
    if (ev.kind === 'channel') {
      const ch = ev.channel & 0x0f;
      const d1 = ev.data1 & 0x7f;
      const key = (ch << 7) | d1;
      if (isNoteOn) {
        if (this.openNotes[key] < 255) this.openNotes[key]++;
        this.notesWritten++;
      } else if (isNoteOff) {
        if (this.openNotes[key] === 0) return;
        this.openNotes[key]--;
      }
      const monotonicTick = outTick > this.lastOutTick ? outTick : this.lastOutTick;
      this.writer.writeChannelEvent(
        monotonicTick - this.lastOutTick,
        (ev.statusType & 0xf0) | ch,
        d1,
        ev.data2 & 0x7f,
        ev.hasData2
      );
      this.lastOutTick = monotonicTick;
    } else {
      this.writer.resetRunningStatus();
      const monotonicTick = outTick > this.lastOutTick ? outTick : this.lastOutTick;
      this.writer.writeVarInt(monotonicTick - this.lastOutTick);
      this.lastOutTick = monotonicTick;
      if (ev.kind === 'meta') {
        this.writer.writeByte(0xff);
        this.writer.writeByte(ev.metaType & 0x7f);
      } else {
        this.writer.writeByte(ev.statusByte);
      }
      this.writer.writeVarInt(ev.payload.length);
      this.writer.writeBytes(ev.payload);
    }
  }

  finalize(baseOffsetTick = 0): void {
    if (this.operation === 'keep') {
      if (!this.emittedBoundaryState) {
        this.emittedBoundaryState = true;
        this.flushSavedProgramsAt(baseOffsetTick);
      }
      const rawEndTick = this.hasFiniteEnd
        ? Math.max(this.lastOutTick, baseOffsetTick + (this.endTick - this.startTick))
        : this.lastOutTick;
      const endTick =
        this.clipAtAbsTick !== null ? Math.min(rawEndTick, this.clipAtAbsTick) : rawEndTick;
      this.flushOpenNotesAt(endTick);
    } else {
      if (!this.flushedGap && this.enteredGap) {
        this.flushedGap = true;
        this.flushSavedProgramsAt(baseOffsetTick + this.startTick);
      }
      const endTick =
        this.clipAtAbsTick !== null
          ? Math.min(this.lastOutTick, this.clipAtAbsTick)
          : this.lastOutTick;
      this.flushOpenNotesAt(endTick);
    }
    void this.initialStateTick;
  }
}

async function getSlotByteSourceAndSpans(
  slot: MidiSlotConfig
): Promise<{ source: ByteSource; spans: TrackByteSpan[] }> {
  if (slot.sourceBlob && slot.parsed?.trackByteSpans) {
    return {
      source: createBlobSource(slot.sourceBlob),
      spans: slot.parsed.trackByteSpans,
    };
  }
  const parsed = slot.parsed!;
  const bytes = writeMidiFile({
    format: parsed.format === 2 ? 1 : parsed.format,
    ppq: parsed.ppq,
    tracks: parsed.tracks,
  });
  const source = createUint8Source(bytes);
  const reader = new BufferedByteStream(source);
  await reader.skip(8);
  await reader.readUint16();
  const numTracks = await reader.readUint16();
  await reader.readUint16();
  const spans: TrackByteSpan[] = [];
  for (let t = 0; t < numTracks; t++) {
    const id = await reader.readAscii(4);
    const len = await reader.readUint32();
    const dataStart = reader.position;
    const dataEnd = Math.min(bytes.length, dataStart + len);
    if (id === 'MTrk') {
      spans.push({ trackIndex: t, name: parsed.tracks[t]?.name ?? `Track ${t + 1}`, dataStart, dataEnd });
    }
    await reader.seek(dataEnd);
  }
  return { source, spans };
}

export interface StreamMergeProgress {
  processedEvents: number;
  totalEstimatedNotes: number;
  fraction: number;
  stageLabel: string;
}

export interface StreamMergeOutput {
  blob: Blob;
  totalBytes: number;
  trackCount: number;
  noteCount: number;
  format: 0 | 1;
  ppq: number;
}

export async function streamMergeMidiSlots(
  slots: MidiSlotConfig[],
  options: MergeOptions,
  hooks?: {
    onProgress?: (info: StreamMergeProgress) => void;
    signal?: AbortSignal;
  }
): Promise<StreamMergeOutput | null> {
  const includedSlots = resolveIncludedSlots(slots);
  if (includedSlots.length === 0) return null;

  const anySolo = includedSlots.some((s) => s.solo);
  const slotMutedFlags = includedSlots.map((s) => isSlotMuted(s, anySolo));
  const activeSlots = includedSlots.filter((_, i) => !slotMutedFlags[i]);
  const tempoReferenceSlots = activeSlots.length > 0 ? activeSlots : includedSlots;
  const firstActiveIdx = slotMutedFlags.findIndex((m) => !m);
  const conductorTempoSlotIdx = firstActiveIdx >= 0 ? firstActiveIdx : 0;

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

  const slotInputs = await Promise.all(
    includedSlots.map(async (slot, idx) => ({
      slot,
      isMuted: slotMutedFlags[idx],
      ...(await getSlotByteSourceAndSpans(slot)),
    }))
  );

  interface SlotSchedule {
    slot: MidiSlotConfig;
    isMuted: boolean;
    silentChannels: number[];
    mutedChannelMap: Map<number, number> | null;
    sharedMutedChannels: Set<number> | null;
    source: ByteSource;
    spans: TrackByteSpan[];
    scaleFactor: number;
    tickOffset: number;
    slotCut: ReturnType<typeof resolveSlotCutTicks>;
    slotLoop: ReturnType<typeof resolveSlotLoopPlan>;
  }

  const layerConductor = buildLayerConductorTempoMap(tempoReferenceSlots, targetPpq, options.masterBpmOverride);
  const schedules: SlotSchedule[] = [];
  let chainCursor = 0;
  let uncutMaxDurationTick = 0;

  for (let idx = 0; idx < slotInputs.length; idx++) {
    const { slot, isMuted, source, spans } = slotInputs[idx];
    const parsed = slot.parsed!;
    const scaleFactor = targetPpq / parsed.ppq;
    const slotCut = resolveSlotCutTicks(slot, scaleFactor, targetPpq);
    const slotLoop = resolveSlotLoopPlan(slot, slotCut.durationTicks, targetPpq);
    const finalSlotDur = slotLoop.finalDurationTicks;

    let tickOffset = 0;
    if (options.mode === 'layer') {
      tickOffset = resolveSlotLayerOffsetTicks(
        slot,
        targetPpq,
        layerConductor.tempoMap,
        layerConductor.cumSec
      );
    } else {
      tickOffset = chainCursor;
      if (options.alignChainToBar && idx > 0) {
        const ts = parsed.timeSignatures[0] ?? { numerator: 4, denominator: 4 };
        const barTicks = Math.max(targetPpq, Math.round(targetPpq * ts.numerator * (4 / ts.denominator)));
        const rem = tickOffset % barTicks;
        if (rem !== 0) tickOffset += barTicks - rem;
      }
      chainCursor = tickOffset + finalSlotDur + Math.max(0, Math.round(options.chainGapBeats * targetPpq));
    }

    const spanEnd = tickOffset + finalSlotDur;
    if (spanEnd > uncutMaxDurationTick) {
      uncutMaxDurationTick = spanEnd;
    }

    const mutedRemap = isMuted ? buildMutedChannelRemap(slot, activeUsedChannels) : null;
    const silentChannels = mutedRemap?.silentChannels ?? [];
    const mutedChannelMap = mutedRemap?.channelMap ?? null;
    const sharedMutedChannels =
      mutedRemap && mutedRemap.sharedChannels.length > 0 ? new Set(mutedRemap.sharedChannels) : null;

    schedules.push({
      slot,
      isMuted,
      silentChannels,
      mutedChannelMap,
      sharedMutedChannels,
      source,
      spans,
      scaleFactor,
      tickOffset,
      slotCut,
      slotLoop,
    });
  }

  let conductorTempos: TempoPoint[] = [];
  if (options.masterBpmOverride !== null) {
    const mpqn = Math.max(
      10_000,
      Math.min(16_777_215, Math.round(60_000_000 / Math.max(20, Math.min(300, options.masterBpmOverride))))
    );
    conductorTempos.push({ absTick: 0, mpqn, bpm: options.masterBpmOverride });
  } else {
    schedules.forEach((sched, idx) => {
      if (options.mode === 'layer' && idx !== conductorTempoSlotIdx) return;
      const parsed = sched.slot.parsed!;
      const rawDur = Math.round(parsed.durationTicks * sched.scaleFactor);
      const cutEnd = sched.slotCut.endTick ?? rawDur;
      const singleTempos: TempoPoint[] = [];
      let lastBeforeCut: TempoPoint | null = null;
      let hasAtCutStart = false;
      for (const tp of parsed.tempoMap) {
        const t = Math.round(tp.absTick * sched.scaleFactor);
        if (sched.slotCut.hasCut) {
          if (t < sched.slotCut.startTick) {
            lastBeforeCut = tp;
          } else if (t < cutEnd) {
            if (t === sched.slotCut.startTick) hasAtCutStart = true;
            singleTempos.push({
              absTick: t - sched.slotCut.startTick,
              mpqn: tp.mpqn,
              bpm: tp.bpm,
            });
          }
        } else {
          singleTempos.push({
            absTick: t,
            mpqn: tp.mpqn,
            bpm: tp.bpm,
          });
        }
      }
      if (sched.slotCut.hasCut && lastBeforeCut && !hasAtCutStart) {
        singleTempos.push({
          absTick: 0,
          mpqn: lastBeforeCut.mpqn,
          bpm: lastBeforeCut.bpm,
        });
      }
      const slotLoopEndCap = sched.slotLoop.targetEndTicks ?? Number.POSITIVE_INFINITY;
      for (let rep = 0; rep < sched.slotLoop.repeatCount; rep++) {
        const shift = rep * sched.slotLoop.cycleTicks;
        for (const tp of singleTempos) {
          const relTick = tp.absTick + shift;
          if (relTick < slotLoopEndCap) {
            conductorTempos.push({
              absTick: relTick + sched.tickOffset,
              mpqn: tp.mpqn,
              bpm: tp.bpm,
            });
          }
        }
      }
    });
    conductorTempos.sort((a, b) => a.absTick - b.absTick);
  }
  if (conductorTempos.length === 0 || conductorTempos[0].absTick > 0) {
    const fallbackBpm = tempoReferenceSlots[0].parsed!.initialBpm || 120;
    conductorTempos.unshift({ absTick: 0, mpqn: Math.round(60_000_000 / fallbackBpm), bpm: fallbackBpm });
  }

  const masterCut = resolveMasterCutTicks(
    options.masterCut,
    targetPpq,
    conductorTempos,
    uncutMaxDurationTick
  );

  const postCutDurationTick = masterCut.hasCut
    ? masterCut.operation === 'keep'
      ? Math.max(0, masterCut.endTick - masterCut.startTick)
      : Math.max(0, uncutMaxDurationTick - Math.max(0, masterCut.endTick - masterCut.startTick))
    : uncutMaxDurationTick;

  let postCutConductorTempos = conductorTempos;
  if (masterCut.hasCut) {
    const mStart = masterCut.startTick;
    const mEnd = masterCut.endTick;
    const cutTempos: TempoPoint[] = [];
    if (masterCut.operation === 'keep') {
      let lastBefore: TempoPoint | null = null;
      let hasZero = false;
      for (const tp of conductorTempos) {
        if (tp.absTick < mStart) lastBefore = tp;
        else if (tp.absTick < mEnd) {
          if (tp.absTick === mStart) hasZero = true;
          cutTempos.push({ ...tp, absTick: tp.absTick - mStart });
        }
      }
      if (lastBefore && !hasZero) cutTempos.unshift({ ...lastBefore, absTick: 0 });
    } else {
      const gap = Math.max(0, mEnd - mStart);
      let gapTp: TempoPoint | null = null;
      for (const tp of conductorTempos) {
        if (tp.absTick < mStart) cutTempos.push(tp);
        else if (tp.absTick < mEnd) gapTp = tp;
        else {
          if (gapTp) {
            cutTempos.push({ ...gapTp, absTick: mStart });
            gapTp = null;
          }
          cutTempos.push({ ...tp, absTick: tp.absTick - gap });
        }
      }
      if (gapTp) cutTempos.push({ ...gapTp, absTick: mStart });
    }
    if (cutTempos.length === 0) cutTempos.push({ ...conductorTempos[0], absTick: 0 });
    postCutConductorTempos = cutTempos;
  }

  const masterLoop = resolveMasterLoopPlan(
    options,
    postCutDurationTick,
    targetPpq,
    postCutConductorTempos
  );
  const masterTracksLimit =
    options.masterLoopTracks !== undefined &&
    options.masterLoopTracks !== null &&
    options.masterLoopTracks >= 1
      ? Math.min(Math.floor(options.masterLoopTracks), Math.max(1, activeSlots.length || schedules.length))
      : schedules.length;

  const scheduleInMasterLoop = new Array<boolean>(schedules.length).fill(false);
  let activeMasterOrdinal = 0;
  for (let i = 0; i < schedules.length; i++) {
    if (!schedules[i].isMuted) {
      if (masterLoop.hasLoop && activeMasterOrdinal < masterTracksLimit) {
        scheduleInMasterLoop[i] = true;
      }
      activeMasterOrdinal++;
    }
  }

  const masterLoopMultiplier =
    masterLoop.hasLoop && masterLoop.cycleTicks > 0
      ? masterLoop.finalDurationTicks / masterLoop.cycleTicks
      : 1;
  let totalEstimatedNotes = 0;
  let estimatedOutputBytes = 0;
  for (let i = 0; i < schedules.length; i++) {
    const sc = schedules[i];
    const sRatio = sc.slotLoop.cycleTicks > 0 ? sc.slotLoop.finalDurationTicks / sc.slotLoop.cycleTicks : 1;
    const mRatio = scheduleInMasterLoop[i] ? masterLoopMultiplier : 1;
    const factor = sRatio * mRatio;
    totalEstimatedNotes += Math.round((sc.slot.parsed?.noteCount ?? 0) * factor);
    estimatedOutputBytes += Math.round(Math.max(0, sc.slot.fileSizeBytes) * factor);
  }

  const writer = await StreamingMidiWriter.create(estimatedOutputBytes);
  let actualTrackCount = options.format === 1 ? schedules.length + 1 : 1;
  writer.writeMThdHeader(
    options.format,
    actualTrackCount,
    Math.max(24, Math.min(32767, Math.round(targetPpq)))
  );

  const writeTrackName = (name: string) => {
    const bytes = new TextEncoder().encode(name);
    writer.resetRunningStatus();
    writer.writeVarInt(0);
    writer.writeByte(0xff);
    writer.writeByte(0x03);
    writer.writeVarInt(bytes.length);
    writer.writeBytes(bytes);
  };

  const writeEndOfTrack = (delta = 0) => {
    writer.resetRunningStatus();
    writer.writeVarInt(delta);
    writer.writeByte(0xff);
    writer.writeByte(0x2f);
    writer.writeByte(0x00);
  };

  const writeTempoEvents = (events: TempoPoint[], lastTickStart: number): number => {
    writer.resetRunningStatus();
    let last = lastTickStart;
    for (const tp of events) {
      const tick = Math.max(last, Math.round(tp.absTick));
      writer.writeVarInt(tick - last);
      writer.writeByte(0xff);
      writer.writeByte(0x51);
      writer.writeByte(3);
      writer.writeByte((tp.mpqn >> 16) & 0xff);
      writer.writeByte((tp.mpqn >> 8) & 0xff);
      writer.writeByte(tp.mpqn & 0xff);
      last = tick;
    }
    return last;
  };

  let processedEvents = 0;
  let actualNotesWritten = 0;
  let lastProgressMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let lastYieldMs = lastProgressMs;

  const checkAbortAndYield = async (stageLabel: string, notesOverride?: number) => {
    if (hooks?.signal?.aborted) {
      writer.abortCleanup();
      throw new DOMException('Merge cancelled by user.', 'AbortError');
    }
    const notesNow = notesOverride ?? actualNotesWritten;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - lastProgressMs >= 100) {
      lastProgressMs = now;
      hooks?.onProgress?.({
        processedEvents,
        totalEstimatedNotes,
        fraction: Math.min(0.99, notesNow / Math.max(1, totalEstimatedNotes)),
        stageLabel,
      });
    }
    if (!IS_WORKER && now - lastYieldMs >= 16) {
      lastYieldMs = now;
      await yieldToMain();
    }
  };

  try {
    if (options.format === 1) {
      // Write Conductor & Tempo (applying Master Cut and Master Loop to tempo/time-sig map)
      const conductorRes = writer.reserveTrackHeader();
      writeTrackName('Conductor & Tempo');

      const conductorEvents: MidiEvent[] = [];
      const ts = schedules[0]?.slot.parsed?.timeSignatures[0];
      if (ts) {
        conductorEvents.push({
          kind: 'meta',
          absTick: 0,
          metaType: 0x58,
          data: new Uint8Array([
            ts.numerator,
            Math.max(0, Math.round(Math.log2(Math.max(1, ts.denominator)))),
            24,
            8,
          ]),
        });
      }
      for (const tp of conductorTempos) {
        conductorEvents.push({
          kind: 'meta',
          absTick: Math.max(0, Math.round(tp.absTick)),
          metaType: 0x51,
          data: new Uint8Array([(tp.mpqn >> 16) & 0xff, (tp.mpqn >> 8) & 0xff, tp.mpqn & 0xff]),
        });
      }
      const postCutConductor = masterCut.hasCut
        ? cutEventsList(
            conductorEvents,
            masterCut.startTick,
            masterCut.endTick,
            masterCut.operation,
            uncutMaxDurationTick
          ).events
        : conductorEvents;

      const finalConductorEvents = masterLoop.hasLoop
        ? repeatEventsList(
            postCutConductor,
            masterLoop.cycleTicks,
            masterLoop.repeatCount,
            masterLoop.targetEndTicks
          ).events
        : postCutConductor;

      if (!finalConductorEvents.some((e) => e.kind === 'meta' && e.metaType === 0x51 && e.absTick === 0)) {
        const fb = tempoReferenceSlots[0].parsed!.initialBpm || 120;
        const mpqn = Math.round(60_000_000 / fb);
        finalConductorEvents.unshift({
          kind: 'meta',
          absTick: 0,
          metaType: 0x51,
          data: new Uint8Array([(mpqn >> 16) & 0xff, (mpqn >> 8) & 0xff, mpqn & 0xff]),
        });
      }

      let condLastTick = 0;
      for (const cev of finalConductorEvents) {
        const cm = cev as MidiMetaEvent;
        const tick = Math.max(condLastTick, Math.round(cm.absTick));
        writer.resetRunningStatus();
        writer.writeVarInt(tick - condLastTick);
        writer.writeByte(0xff);
        writer.writeByte(cm.metaType);
        writer.writeVarInt(cm.data.length);
        writer.writeBytes(cm.data);
        condLastTick = tick;
      }
      writeEndOfTrack();
      writer.finalizeTrackHeader(conductorRes);

      for (let slotIdx = 0; slotIdx < schedules.length; slotIdx++) {
        const sched = schedules[slotIdx];
        const cleanLabel = (sched.slot.fileName || `Slot ${sched.slot.id}`).replace(/\.(mid|midi)$/i, '');
        const trackName = `S${String(sched.slot.id).padStart(2, '0')} ${cleanLabel}${sched.isMuted ? ' [MUTED]' : ''}`;
        const slotStage = `Merging Slot ${String(sched.slot.id).padStart(2, '0')}`;
        const slotInMasterLoop = scheduleInMasterLoop[slotIdx];
        const hasAnyCutOrLoop =
          sched.slotCut.hasCut || sched.slotLoop.hasLoop || masterCut.hasCut || slotInMasterLoop;

        // Tier 1: Zero-Parse Raw Binary Copy when single clean uncut & unlooped track fits < 3.8 GB
        if (!sched.isMuted && !hasAnyCutOrLoop && sched.spans.length === 1) {
          const span = sched.spans[0];
          const canRawCopy =
            sched.scaleFactor === 1 &&
            sched.slot.channelOverride === 'original' &&
            sched.slot.transpose === 0 &&
            sched.slot.velocityScale === 1 &&
            !span.hasStrippedMeta &&
            span.eotPos !== undefined &&
            span.eotPos - span.dataStart <= MAX_MTRK_BODY_BYTES - 1024 &&
            (sched.tickOffset === 0 ||
              (span.firstDelta !== undefined &&
                span.firstBodyStart !== undefined &&
                span.firstDelta + sched.tickOffset <= 0x0fffffff));

          if (canRawCopy) {
            const res = writer.reserveTrackHeader();
            writeTrackName(trackName);

            let copyCursor = span.dataStart;
            const copyEnd = span.eotPos!;
            if (sched.tickOffset > 0 && span.firstDelta !== undefined && span.firstBodyStart !== undefined) {
              writer.writeVarInt(span.firstDelta + sched.tickOffset);
              copyCursor = span.firstBodyStart;
            }

            let pendingSlice =
              copyCursor < copyEnd
                ? sched.source.readSlice(copyCursor, Math.min(copyEnd, copyCursor + IO_CHUNK_SIZE))
                : null;

            while (copyCursor < copyEnd && pendingSlice !== null) {
              const chunk = await pendingSlice;
              copyCursor += chunk.length;
              pendingSlice =
                copyCursor < copyEnd
                  ? sched.source.readSlice(copyCursor, Math.min(copyEnd, copyCursor + IO_CHUNK_SIZE))
                  : null;

              writer.writeBytes(chunk);
              if (chunk.length === 0) break;

              const fracDone = (copyCursor - span.dataStart) / Math.max(1, copyEnd - span.dataStart);
              if (hooks?.signal?.aborted) {
                writer.abortCleanup();
                throw new DOMException('Merge cancelled by user.', 'AbortError');
              }
              const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
              if (now - lastProgressMs >= 100) {
                lastProgressMs = now;
                hooks?.onProgress?.({
                  processedEvents,
                  totalEstimatedNotes,
                  fraction: Math.min(0.99, fracDone),
                  stageLabel: `${slotStage} (Fast Copy)`,
                });
              }
              if (!IS_WORKER && now - lastYieldMs >= 16) {
                lastYieldMs = now;
                await yieldToMain();
              }
            }

            writeEndOfTrack(span.eotDelta ?? 0);
            writer.finalizeTrackHeader(res);
            const slotNoteCount = sched.slot.parsed?.noteCount ?? 0;
            actualNotesWritten += slotNoteCount;
            processedEvents += slotNoteCount * 2;
            continue;
          }

          // Tier 2: Direct Single-Track Synchronous Tight-Loop Transformer (uncut & unlooped)
          if (!sched.isMuted) {
          let res = writer.reserveTrackHeader();
          writeTrackName(trackName);

          const streamReader = new BufferedByteStream(
            sched.source,
            span.dataEnd,
            span.dataStart,
            IO_CHUNK_SIZE
          );
          const scaleIsUnity = sched.scaleFactor === 1;
          const overrideCh = sched.slot.channelOverride === 'original' ? -1 : sched.slot.channelOverride;
          const hasTranspose = sched.slot.transpose !== 0;
          const hasVelScale = sched.slot.velocityScale !== 1;

          const state: SingleTransformState = {
            srcAbsTick: 0,
            lastWrittenTick: 0,
            inRunningStatus: 0,
            outRunningStatus: 0,
            notesWritten: 0,
            processedEvents: 0,
            hitSlow: false,
            ended: false,
          };

          while (!state.ended && streamReader.remaining > 0) {
            if (writer.currentTrackBodyBytes >= MAX_MTRK_BODY_BYTES) {
              writeEndOfTrack(0);
              writer.finalizeTrackHeader(res);
              actualTrackCount++;
              res = writer.reserveTrackHeader();
              writeTrackName(`${trackName} (Part)`);
              state.lastWrittenTick = 0;
              state.outRunningStatus = 0;
            }

            if (streamReader.bufferedRemaining >= 12) {
              const nextPos = transformSingleTrackBufferSync(
                streamReader.rawBuffer,
                streamReader.rawLocalOffset,
                streamReader.rawBuffer.length,
                writer,
                state,
                scaleIsUnity,
                sched.scaleFactor,
                sched.tickOffset,
                overrideCh,
                hasTranspose,
                sched.slot.transpose,
                options.preserveDrumChannelTranspose,
                hasVelScale,
                sched.slot.velocityScale
              );
              streamReader.commitLocalOffset(nextPos);
              await checkAbortAndYield(slotStage, actualNotesWritten + state.notesWritten);

              if (!state.hitSlow && !state.ended && streamReader.remaining > 0 && streamReader.bufferedRemaining < 12) {
                await streamReader.ensureBuffered(Math.min(12, streamReader.remaining));
              }
              if (!state.hitSlow) {
                continue;
              }
            }

            if (streamReader.bufferedRemaining < 12 && streamReader.remaining >= 1) {
              await streamReader.ensureBuffered(Math.min(12, streamReader.remaining));
            }
            if (streamReader.remaining <= 0) break;

            const delta = await streamReader.readVarInt();
            state.srcAbsTick += delta;
            if (streamReader.remaining <= 0) break;

            const peek = await streamReader.peekUint8();
            let statusByte: number;
            if ((peek & 0x80) !== 0) {
              statusByte = await streamReader.readUint8();
              if (statusByte >= 0x80 && statusByte <= 0xef) {
                state.inRunningStatus = statusByte;
              } else if (statusByte === 0xf0 || statusByte === 0xf7 || statusByte === 0xff) {
                state.inRunningStatus = 0;
              }
            } else {
              if (state.inRunningStatus === 0) {
                break;
              }
              statusByte = state.inRunningStatus;
            }

            const outAbsTick = scaleIsUnity
              ? state.srcAbsTick + sched.tickOffset
              : Math.max(0, Math.round(state.srcAbsTick * sched.scaleFactor) + sched.tickOffset);
            const outTick = outAbsTick > state.lastWrittenTick ? outAbsTick : state.lastWrittenTick;

            if (statusByte === 0xff) {
              const metaType = await streamReader.readUint8();
              const len = await streamReader.readVarInt();
              if (metaType === 0x2f) {
                await streamReader.skip(len);
                state.ended = true;
                break;
              }
              if (metaType === 0x03 || metaType === 0x51 || metaType === 0x58 || metaType === 0x59) {
                await streamReader.skip(len);
                continue;
              }
              const payload = await streamReader.readBytes(len);
              writer.resetRunningStatus();
              state.outRunningStatus = 0;
              writer.writeVarInt(outTick - state.lastWrittenTick);
              state.lastWrittenTick = outTick;
              writer.writeByte(0xff);
              writer.writeByte(metaType & 0x7f);
              writer.writeVarInt(payload.length);
              writer.writeBytes(payload);
            } else if (statusByte === 0xf0 || statusByte === 0xf7) {
              const len = await streamReader.readVarInt();
              const payload = await streamReader.readBytes(len);
              writer.resetRunningStatus();
              state.outRunningStatus = 0;
              writer.writeVarInt(outTick - state.lastWrittenTick);
              state.lastWrittenTick = outTick;
              writer.writeByte(statusByte);
              writer.writeVarInt(payload.length);
              writer.writeBytes(payload);
            } else if (statusByte >= 0x80 && statusByte <= 0xef) {
              const statusType = statusByte & 0xf0;
              const origCh = statusByte & 0x0f;
              let d1 = (await streamReader.readUint8()) & 0x7f;
              const hasD2 = statusType !== 0xc0 && statusType !== 0xd0;
              let d2 = hasD2 ? (await streamReader.readUint8()) & 0x7f : 0;

              const ch = overrideCh >= 0 ? overrideCh : origCh;
              if (hasTranspose && (statusType === 0x80 || statusType === 0x90 || statusType === 0xa0)) {
                const isDrum = ch === 9 || (overrideCh < 0 && origCh === 9);
                if (!(options.preserveDrumChannelTranspose && isDrum)) {
                  d1 = Math.max(0, Math.min(127, d1 + sched.slot.transpose));
                }
              }
              if (hasVelScale && statusType === 0x90 && d2 > 0) {
                d2 = Math.max(1, Math.min(127, Math.round(d2 * sched.slot.velocityScale)));
              }
              if (statusType === 0x90 && d2 > 0) {
                state.notesWritten++;
              }

              const outStatus = statusType | ch;
              writer.writeChannelEvent(outTick - state.lastWrittenTick, outStatus, d1, d2, hasD2);
              state.outRunningStatus = outStatus;
              state.lastWrittenTick = outTick;
              state.processedEvents++;
            }
          }

          actualNotesWritten += state.notesWritten;
          processedEvents += state.processedEvents;
          writeEndOfTrack(0);
          writer.finalizeTrackHeader(res);
          continue;
          }
        }

        // Tier 3: Streams Slot Cut -> Slot Loop -> Master Cut -> Master Loop with O(1) cursor memory
        let res = writer.reserveTrackHeader();
        writeTrackName(trackName);

        if (sched.isMuted && sched.silentChannels.length > 0) {
          for (const ch of sched.silentChannels) {
            writer.writeChannelEvent(0, 0xb0 | (ch & 0x0f), 7, 0, true);
            writer.writeChannelEvent(0, 0xb0 | (ch & 0x0f), 11, 0, true);
          }
        }

        const synthEv: MutableStreamEvent = {
          absTick: 0,
          priority: 5,
          kind: 'channel',
          statusType: 0x80,
          channel: 0,
          data1: 0,
          data2: 0,
          hasData2: true,
          metaType: 0,
          statusByte: 0xf0,
          payload: new Uint8Array(0),
        };

        const mReps = slotInMasterLoop ? masterLoop.repeatCount : 1;
        const trackMaxFinalTick = slotInMasterLoop ? masterLoop.targetEndTicks : null;
        let lastTick = 0;

        const nonCutMasterClipSink =
          !masterCut.hasCut && trackMaxFinalTick !== null
            ? new CutFilterSink(writer, 'keep', 0, trackMaxFinalTick, true, 0)
            : null;

        const slotLoopHardEnd = sched.slotLoop.targetEndTicks;
        const slotStart = sched.slotCut.startTick;
        const slotEnd = sched.slotCut.endTick ?? Number.POSITIVE_INFINITY;

        for (let mRep = 0; mRep < mReps; mRep++) {
          const masterBaseOffset = mRep * masterLoop.cycleTicks;
          if (trackMaxFinalTick !== null && masterBaseOffset >= trackMaxFinalTick) break;

          const masterSink = masterCut.hasCut
            ? new CutFilterSink(
                writer,
                masterCut.operation,
                masterCut.startTick,
                masterCut.endTick,
                true,
                0,
                trackMaxFinalTick
              )
            : null;
          if (masterSink) masterSink.lastOutTick = lastTick;

          const emitIntoMaster = (ev: MutableStreamEvent) => {
            if (masterSink) {
              masterSink.emitEvent(ev, masterBaseOffset);
            } else if (nonCutMasterClipSink) {
              const saved = ev.absTick;
              ev.absTick = saved + masterBaseOffset;
              nonCutMasterClipSink.emitEvent(ev, 0);
              ev.absTick = saved;
            } else {
              if (ev.kind === 'channel' && ev.statusType === 0x90 && ev.data2 > 0) {
                actualNotesWritten++;
              }
              const saved = ev.absTick;
              ev.absTick = saved + masterBaseOffset;
              lastTick = writeStreamEvent(writer, ev, lastTick);
              ev.absTick = saved;
            }
          };

          const slotLoopOpen = slotLoopHardEnd !== null ? new Uint8Array(2048) : null;
          let slotLoopStopped = false;

          for (let sRep = 0; sRep < sched.slotLoop.repeatCount; sRep++) {
            if (masterSink?.stoppedEarly || nonCutMasterClipSink?.stoppedEarly || slotLoopStopped) break;
            const sLoopOffset = sRep * sched.slotLoop.cycleTicks;
            if (slotLoopHardEnd !== null && sLoopOffset >= slotLoopHardEnd) break;

            const heap = new CursorMinHeap();
            for (const span of sched.spans) {
              const cursor = new TrackEventCursor(
                sched.source,
                span,
                sched.scaleFactor,
                0,
                sched.slot,
                options.preserveDrumChannelTranspose,
                false,
                true,
                sched.isMuted,
                sched.mutedChannelMap,
                sched.sharedMutedChannels
              );
              if (await cursor.advance()) {
                heap.push(cursor);
              }
            }

            const slotCutOpen = sched.slotCut.hasCut ? new Uint8Array(2048) : null;
            const slotCutProg = sched.slotCut.hasCut ? new Int16Array(16).fill(-1) : null;
            const slotCutProgZero = sched.slotCut.hasCut ? new Uint8Array(16) : null;
            let slotFlushedStart = !sched.slotCut.hasCut;

            const forwardSlotEvent = (placedRelToZero: number, ev: MutableStreamEvent) => {
              if (slotLoopStopped) return;
              const isNoteOn = ev.kind === 'channel' && ev.statusType === 0x90 && ev.data2 > 0;
              const isNoteOff =
                ev.kind === 'channel' &&
                (ev.statusType === 0x80 || (ev.statusType === 0x90 && ev.data2 === 0));

              if (slotLoopHardEnd !== null) {
                if (placedRelToZero > slotLoopHardEnd || (placedRelToZero === slotLoopHardEnd && !isNoteOff)) {
                  if (placedRelToZero > slotLoopHardEnd) {
                    slotLoopStopped = true;
                  }
                  return;
                }
                if (slotLoopOpen && ev.kind === 'channel') {
                  const key = ((ev.channel & 0x0f) << 7) | (ev.data1 & 0x7f);
                  if (isNoteOn) {
                    if (slotLoopOpen[key] < 255) slotLoopOpen[key]++;
                  } else if (isNoteOff) {
                    if (slotLoopOpen[key] === 0) return;
                    slotLoopOpen[key]--;
                  }
                }
              }

              const saved = ev.absTick;
              ev.absTick = sched.tickOffset + placedRelToZero;
              emitIntoMaster(ev);
              ev.absTick = saved;
            };

            while (heap.size > 0) {
              if (masterSink?.stoppedEarly || nonCutMasterClipSink?.stoppedEarly || slotLoopStopped) break;

              if (writer.currentTrackBodyBytes >= MAX_MTRK_BODY_BYTES) {
                writeEndOfTrack(0);
                writer.finalizeTrackHeader(res);
                actualTrackCount++;
                res = writer.reserveTrackHeader();
                writeTrackName(`${trackName} (Part)`);
                lastTick = 0;
                if (masterSink) masterSink.lastOutTick = 0;
                if (nonCutMasterClipSink) nonCutMasterClipSink.lastOutTick = 0;
              }

              const cursor = heap.peek()!;
              const ev = cursor.current;
              const localT = ev.absTick;

              if (sched.slotCut.hasCut && slotCutOpen && slotCutProg && slotCutProgZero) {
                const isNoteOn = ev.kind === 'channel' && ev.statusType === 0x90 && ev.data2 > 0;
                const isNoteOff =
                  ev.kind === 'channel' &&
                  (ev.statusType === 0x80 || (ev.statusType === 0x90 && ev.data2 === 0));

                if (localT > slotEnd || (localT === slotEnd && !isNoteOff && Number.isFinite(slotEnd))) {
                  if (localT > slotEnd) {
                    break;
                  }
                } else if (localT < slotStart) {
                  if (ev.kind === 'channel' && ev.statusType === 0xc0) {
                    slotCutProg[ev.channel & 0x0f] = ev.data1 & 0x7f;
                  }
                } else {
                  const cutRel = localT - slotStart;
                  if (cutRel > 0 && !slotFlushedStart) {
                    slotFlushedStart = true;
                    for (let ch = 0; ch < 16; ch++) {
                      if (slotCutProg[ch] >= 0 && !slotCutProgZero[ch]) {
                        synthEv.absTick = 0;
                        synthEv.statusType = 0xc0;
                        synthEv.channel = ch;
                        synthEv.data1 = slotCutProg[ch];
                        synthEv.data2 = 0;
                        synthEv.hasData2 = false;
                        forwardSlotEvent(sLoopOffset, synthEv);
                      }
                    }
                  }
                  if (ev.kind === 'channel') {
                    const key = ((ev.channel & 0x0f) << 7) | (ev.data1 & 0x7f);
                    if (cutRel === 0 && !slotFlushedStart && ev.statusType === 0xc0) {
                      slotCutProgZero[ev.channel & 0x0f] = 1;
                    }
                    let allow = true;
                    if (isNoteOn) {
                      if (slotCutOpen[key] < 255) slotCutOpen[key]++;
                    } else if (isNoteOff) {
                      if (slotCutOpen[key] === 0) allow = false;
                      else slotCutOpen[key]--;
                    }
                    if (allow) {
                      forwardSlotEvent(sLoopOffset + cutRel, ev);
                    }
                  } else {
                    forwardSlotEvent(sLoopOffset + cutRel, ev);
                  }
                }
              } else {
                forwardSlotEvent(sLoopOffset + localT, ev);
              }

              processedEvents++;
              if ((processedEvents & 0x3ffff) === 0 && processedEvents > 0) {
                const liveNotes =
                  actualNotesWritten +
                  (masterSink ? masterSink.notesWritten : 0) +
                  (nonCutMasterClipSink ? nonCutMasterClipSink.notesWritten : 0);
                await checkAbortAndYield(slotStage, liveNotes);
              }
              const syncRes = cursor.tryAdvanceSync();
              const hasMore = syncRes !== null ? syncRes : await cursor.advance();
              if (hasMore) {
                heap.replaceTop(cursor);
              } else {
                heap.pop();
              }
            }

            if (sched.slotCut.hasCut && slotCutOpen && !slotLoopStopped) {
              const endCutRel = Number.isFinite(slotEnd) ? slotEnd - slotStart : sched.slotLoop.cycleTicks;
              const clippedEndRel = slotLoopHardEnd !== null ? Math.min(endCutRel, slotLoopHardEnd - sLoopOffset) : endCutRel;
              if (!slotFlushedStart && slotCutProg && slotCutProgZero) {
                for (let ch = 0; ch < 16; ch++) {
                  if (slotCutProg[ch] >= 0 && !slotCutProgZero[ch]) {
                    synthEv.absTick = 0;
                    synthEv.statusType = 0xc0;
                    synthEv.channel = ch;
                    synthEv.data1 = slotCutProg[ch];
                    synthEv.data2 = 0;
                    synthEv.hasData2 = false;
                    forwardSlotEvent(sLoopOffset, synthEv);
                  }
                }
              }
              for (let key = 0; key < 2048; key++) {
                while (slotCutOpen[key] > 0) {
                  slotCutOpen[key]--;
                  synthEv.absTick = 0;
                  synthEv.statusType = 0x80;
                  synthEv.channel = (key >> 7) & 0x0f;
                  synthEv.data1 = key & 0x7f;
                  synthEv.data2 = 0;
                  synthEv.hasData2 = true;
                  forwardSlotEvent(sLoopOffset + Math.max(0, clippedEndRel), synthEv);
                }
              }
            }
          }

          // Flush any lingering notes clipped by slotLoop targetEndTicks
          if (slotLoopOpen && slotLoopHardEnd !== null) {
            for (let key = 0; key < 2048; key++) {
              while (slotLoopOpen[key] > 0) {
                slotLoopOpen[key]--;
                synthEv.absTick = sched.tickOffset + slotLoopHardEnd;
                synthEv.statusType = 0x80;
                synthEv.channel = (key >> 7) & 0x0f;
                synthEv.data1 = key & 0x7f;
                synthEv.data2 = 0;
                synthEv.hasData2 = true;
                emitIntoMaster(synthEv);
              }
            }
          }

          if (masterSink) {
            masterSink.finalize(masterBaseOffset);
            actualNotesWritten += masterSink.notesWritten;
            lastTick = masterSink.lastOutTick;
          }
        }

        if (nonCutMasterClipSink) {
          nonCutMasterClipSink.finalize(0);
          actualNotesWritten += nonCutMasterClipSink.notesWritten;
        }

        writeEndOfTrack();
        writer.finalizeTrackHeader(res);
      }

      if (actualTrackCount !== schedules.length + 1) {
        writer.patchMThdTrackCount(actualTrackCount);
      }
    } else {
      // Output Format 0
      const res = writer.reserveTrackHeader();
      writeTrackName('Merged MIDI (Type 0)');

      const allMutedSilentSet = new Set<number>();
      for (const sched of schedules) {
        if (sched.isMuted) {
          for (const ch of sched.silentChannels) {
            allMutedSilentSet.add(ch & 0x0f);
          }
        }
      }
      const allMutedSilentList = Array.from(allMutedSilentSet);
      for (const ch of allMutedSilentList) {
        writer.writeChannelEvent(0, 0xb0 | ch, 7, 0, true);
        writer.writeChannelEvent(0, 0xb0 | ch, 11, 0, true);
      }

      const masterHardEnd = masterLoop.hasLoop ? masterLoop.targetEndTicks : null;
      const nonCutMasterClipSink =
        !masterCut.hasCut && masterHardEnd !== null
          ? new CutFilterSink(writer, 'keep', 0, masterHardEnd, true, 0)
          : null;

      let lastTick = 0;
      const tempoMutableEv: MutableStreamEvent = {
        absTick: 0,
        priority: 2,
        kind: 'meta',
        statusType: 0,
        channel: 0,
        data1: 0,
        data2: 0,
        hasData2: false,
        metaType: 0x51,
        statusByte: 0xff,
        payload: new Uint8Array(3),
      };

      const mReps = masterLoop.hasLoop ? masterLoop.repeatCount : 1;

      for (let mRep = 0; mRep < mReps; mRep++) {
        const masterBaseOffset = mRep * masterLoop.cycleTicks;
        if (masterHardEnd !== null && masterBaseOffset >= masterHardEnd) break;

        const repEntries = schedules
          .map((sched, slotIdx) => ({ sched, slotIdx }))
          .filter(({ slotIdx }) => mRep === 0 || scheduleInMasterLoop[slotIdx]);
        if (repEntries.length === 0) break;

        const masterSink = masterCut.hasCut
          ? new CutFilterSink(
              writer,
              masterCut.operation,
              masterCut.startTick,
              masterCut.endTick,
              true,
              0,
              masterHardEnd
            )
          : null;
        if (masterSink) masterSink.lastOutTick = lastTick;

        let tempoIdx = 0;

        const emitType0Event = (ev: MutableStreamEvent) => {
          if (masterSink) {
            masterSink.emitEvent(ev, masterBaseOffset);
          } else if (nonCutMasterClipSink) {
            const saved = ev.absTick;
            ev.absTick = saved + masterBaseOffset;
            nonCutMasterClipSink.emitEvent(ev, 0);
            ev.absTick = saved;
          } else {
            if (ev.kind === 'channel' && ev.statusType === 0x90 && ev.data2 > 0) {
              actualNotesWritten++;
            }
            const saved = ev.absTick;
            ev.absTick = saved + masterBaseOffset;
            lastTick = writeStreamEvent(writer, ev, lastTick);
            ev.absTick = saved;
          }
        };

        const emitType0Tempo = (tp: TempoPoint) => {
          tempoMutableEv.absTick = Math.round(tp.absTick);
          tempoMutableEv.payload = new Uint8Array([
            (tp.mpqn >> 16) & 0xff,
            (tp.mpqn >> 8) & 0xff,
            tp.mpqn & 0xff,
          ]);
          emitType0Event(tempoMutableEv);
        };

        const runHeapForRep = async (
          targetEntries: Array<{ sched: SlotSchedule; slotIdx: number }>,
          stageLabel: string,
          maxTempoTick = Number.POSITIVE_INFINITY
        ) => {
          interface SlotLoopGroup {
            sched: SlotSchedule;
            sRep: number;
            activeCursors: number;
            slotCutOpen: Uint8Array | null;
            slotCutProg: Int16Array | null;
            slotCutProgZero: Uint8Array | null;
            flushedStart: boolean;
            slotLoopOpen: Uint8Array | null;
            stoppedLoop: boolean;
          }
          interface CursorWrap {
            cursor: TrackEventCursor;
            group: SlotLoopGroup;
          }

          const heap = new CursorMinHeap();
          const cursorToWrap = new Map<TrackEventCursor, CursorWrap>();

          const synthEv: MutableStreamEvent = {
            absTick: 0,
            priority: 5,
            kind: 'channel',
            statusType: 0x80,
            channel: 0,
            data1: 0,
            data2: 0,
            hasData2: true,
            metaType: 0,
            statusByte: 0xf0,
            payload: new Uint8Array(0),
          };

          const enqueueSlotRep = async (group: SlotLoopGroup) => {
            if (group.sRep >= group.sched.slotLoop.repeatCount || group.stoppedLoop) return;
            const sLoopOffset = group.sRep * group.sched.slotLoop.cycleTicks;
            const hardEnd = group.sched.slotLoop.targetEndTicks;
            if (hardEnd !== null && sLoopOffset >= hardEnd) return;

            group.slotCutOpen = group.sched.slotCut.hasCut ? new Uint8Array(2048) : null;
            group.slotCutProg = group.sched.slotCut.hasCut ? new Int16Array(16).fill(-1) : null;
            group.slotCutProgZero = group.sched.slotCut.hasCut ? new Uint8Array(16) : null;
            group.flushedStart = !group.sched.slotCut.hasCut;

            const slotStart = group.sched.slotCut.startTick;
            const slotEnd = group.sched.slotCut.endTick ?? Number.POSITIVE_INFINITY;

            for (const span of group.sched.spans) {
              const cursor = new TrackEventCursor(
                group.sched.source,
                span,
                group.sched.scaleFactor,
                0,
                group.sched.slot,
                options.preserveDrumChannelTranspose,
                false,
                true,
                group.sched.isMuted,
                group.sched.mutedChannelMap,
                group.sched.sharedMutedChannels
              );
              if (await cursor.advance()) {
                let valid = true;
                if (group.sched.slotCut.hasCut) {
                  while (cursor.current.absTick < slotStart) {
                    if (cursor.current.kind === 'channel' && cursor.current.statusType === 0xc0 && group.slotCutProg) {
                      group.slotCutProg[cursor.current.channel & 0x0f] = cursor.current.data1 & 0x7f;
                    }
                    const sr = cursor.tryAdvanceSync();
                    const more = sr !== null ? sr : await cursor.advance();
                    if (!more) {
                      valid = false;
                      break;
                    }
                  }
                  if (valid) {
                    const rawT = cursor.current.absTick;
                    const isNoteOff =
                      cursor.current.kind === 'channel' &&
                      (cursor.current.statusType === 0x80 ||
                        (cursor.current.statusType === 0x90 && cursor.current.data2 === 0));
                    if (rawT > slotEnd || (rawT === slotEnd && !isNoteOff && Number.isFinite(slotEnd))) {
                      valid = false;
                    } else {
                      cursor.current.absTick = group.sched.tickOffset + sLoopOffset + (rawT - slotStart);
                    }
                  }
                } else {
                  cursor.current.absTick = group.sched.tickOffset + sLoopOffset + cursor.current.absTick;
                }

                if (valid && hardEnd !== null) {
                  const relTick = cursor.current.absTick - group.sched.tickOffset;
                  const isNoteOff =
                    cursor.current.kind === 'channel' &&
                    (cursor.current.statusType === 0x80 ||
                      (cursor.current.statusType === 0x90 && cursor.current.data2 === 0));
                  if (relTick > hardEnd || (relTick === hardEnd && !isNoteOff)) {
                    valid = false;
                  }
                }

                if (valid) {
                  group.activeCursors++;
                  cursorToWrap.set(cursor, { cursor, group });
                  heap.push(cursor);
                }
              }
            }

            if (group.activeCursors === 0 && group.sRep + 1 < group.sched.slotLoop.repeatCount) {
              group.sRep++;
              await enqueueSlotRep(group);
            }
          };

          const finishCycleAndAdvanceGroup = async (group: SlotLoopGroup) => {
            if (group.activeCursors > 0) return;
            const hardEnd = group.sched.slotLoop.targetEndTicks;
            const sLoopOffset = group.sRep * group.sched.slotLoop.cycleTicks;

            if (group.sched.slotCut.hasCut && group.slotCutOpen && !group.stoppedLoop) {
              const slotEnd = group.sched.slotCut.endTick ?? Number.POSITIVE_INFINITY;
              const endCutRel = Number.isFinite(slotEnd)
                ? slotEnd - group.sched.slotCut.startTick
                : group.sched.slotLoop.cycleTicks;
              const cappedRel = hardEnd !== null ? Math.min(endCutRel, hardEnd - sLoopOffset) : endCutRel;
              const flushT = group.sched.tickOffset + sLoopOffset + Math.max(0, cappedRel);
              if (!group.flushedStart && group.slotCutProg && group.slotCutProgZero) {
                for (let ch = 0; ch < 16; ch++) {
                  if (group.slotCutProg[ch] >= 0 && !group.slotCutProgZero[ch]) {
                    synthEv.absTick = group.sched.tickOffset + sLoopOffset;
                    synthEv.statusType = 0xc0;
                    synthEv.channel = ch;
                    synthEv.data1 = group.slotCutProg[ch];
                    synthEv.data2 = 0;
                    synthEv.hasData2 = false;
                    emitType0Event(synthEv);
                  }
                }
              }
              for (let k = 0; k < 2048; k++) {
                while (group.slotCutOpen[k] > 0) {
                  group.slotCutOpen[k]--;
                  synthEv.absTick = flushT;
                  synthEv.statusType = 0x80;
                  synthEv.channel = (k >> 7) & 0x0f;
                  synthEv.data1 = k & 0x7f;
                  synthEv.data2 = 0;
                  synthEv.hasData2 = true;
                  emitType0Event(synthEv);
                }
              }
            }

            if (group.sRep + 1 < group.sched.slotLoop.repeatCount && !group.stoppedLoop) {
              group.sRep++;
              await enqueueSlotRep(group);
            } else if (group.slotLoopOpen && hardEnd !== null) {
              const flushT = group.sched.tickOffset + hardEnd;
              for (let k = 0; k < 2048; k++) {
                while (group.slotLoopOpen[k] > 0) {
                  group.slotLoopOpen[k]--;
                  synthEv.absTick = flushT;
                  synthEv.statusType = 0x80;
                  synthEv.channel = (k >> 7) & 0x0f;
                  synthEv.data1 = k & 0x7f;
                  synthEv.data2 = 0;
                  synthEv.hasData2 = true;
                  emitType0Event(synthEv);
                }
              }
            }
          };

          if (mRep === 0) {
            for (const { sched } of targetEntries) {
              if (sched.isMuted && sched.tickOffset > 0 && sched.silentChannels.length > 0) {
                for (const ch of sched.silentChannels) {
                  synthEv.absTick = sched.tickOffset;
                  synthEv.kind = 'channel';
                  synthEv.statusType = 0xb0;
                  synthEv.channel = ch & 0x0f;
                  synthEv.data1 = 7;
                  synthEv.data2 = 0;
                  synthEv.hasData2 = true;
                  emitType0Event(synthEv);
                  synthEv.data1 = 11;
                  emitType0Event(synthEv);
                }
              }
            }
          }
          for (const { sched } of targetEntries) {
            const group: SlotLoopGroup = {
              sched,
              sRep: 0,
              activeCursors: 0,
              slotCutOpen: null,
              slotCutProg: null,
              slotCutProgZero: null,
              flushedStart: !sched.slotCut.hasCut,
              slotLoopOpen: sched.slotLoop.targetEndTicks !== null ? new Uint8Array(2048) : null,
              stoppedLoop: false,
            };
            await enqueueSlotRep(group);
          }

          while (
            heap.size > 0 ||
            (tempoIdx < conductorTempos.length && conductorTempos[tempoIdx].absTick <= maxTempoTick)
          ) {
            if (masterSink?.stoppedEarly || nonCutMasterClipSink?.stoppedEarly) break;
            const nextCursor = heap.peek();
            const nextTempo =
              tempoIdx < conductorTempos.length && conductorTempos[tempoIdx].absTick <= maxTempoTick
                ? conductorTempos[tempoIdx]
                : undefined;

            if (nextTempo && (!nextCursor || nextTempo.absTick <= nextCursor.current.absTick)) {
              emitType0Tempo(nextTempo);
              tempoIdx++;
            } else if (nextCursor) {
              const wrap = cursorToWrap.get(nextCursor)!;
              const group = wrap.group;
              const sched = group.sched;
              const ev = nextCursor.current;
              const sLoopOffset = group.sRep * sched.slotLoop.cycleTicks;
              const hardEnd = sched.slotLoop.targetEndTicks;

              let allow = !group.stoppedLoop;
              const isNoteOn = ev.kind === 'channel' && ev.statusType === 0x90 && ev.data2 > 0;
              const isNoteOff =
                ev.kind === 'channel' &&
                (ev.statusType === 0x80 || (ev.statusType === 0x90 && ev.data2 === 0));

              if (allow && hardEnd !== null) {
                const relTick = ev.absTick - sched.tickOffset;
                if (relTick > hardEnd || (relTick === hardEnd && !isNoteOff)) {
                  allow = false;
                  if (relTick > hardEnd) group.stoppedLoop = true;
                }
              }

              if (allow && sched.slotCut.hasCut && group.slotCutOpen && group.slotCutProg && group.slotCutProgZero) {
                const cycOrigin = sched.tickOffset + sLoopOffset;
                if (ev.absTick > cycOrigin && !group.flushedStart) {
                  group.flushedStart = true;
                  for (let ch = 0; ch < 16; ch++) {
                    if (group.slotCutProg[ch] >= 0 && !group.slotCutProgZero[ch]) {
                      synthEv.absTick = cycOrigin;
                      synthEv.statusType = 0xc0;
                      synthEv.channel = ch;
                      synthEv.data1 = group.slotCutProg[ch];
                      synthEv.data2 = 0;
                      synthEv.hasData2 = false;
                      emitType0Event(synthEv);
                    }
                  }
                }
                if (ev.kind === 'channel') {
                  const key = ((ev.channel & 0x0f) << 7) | (ev.data1 & 0x7f);
                  if (ev.absTick === cycOrigin && !group.flushedStart && ev.statusType === 0xc0) {
                    group.slotCutProgZero[ev.channel & 0x0f] = 1;
                  }
                  if (isNoteOn) {
                    if (group.slotCutOpen[key] < 255) group.slotCutOpen[key]++;
                  } else if (isNoteOff) {
                    if (group.slotCutOpen[key] === 0) allow = false;
                    else group.slotCutOpen[key]--;
                  }
                }
              }

              if (allow && hardEnd !== null && group.slotLoopOpen && ev.kind === 'channel') {
                const key = ((ev.channel & 0x0f) << 7) | (ev.data1 & 0x7f);
                if (isNoteOn) {
                  if (group.slotLoopOpen[key] < 255) group.slotLoopOpen[key]++;
                } else if (isNoteOff) {
                  if (group.slotLoopOpen[key] === 0) allow = false;
                  else group.slotLoopOpen[key]--;
                }
              }

              if (allow) {
                emitType0Event(ev);
                if (
                  !sched.isMuted &&
                  allMutedSilentList.length > 0 &&
                  ((ev.kind === 'sysex' && isResetSysexEvent(ev.statusByte, ev.payload)) ||
                    (ev.kind === 'channel' && ev.statusType === 0xb0 && ev.data1 === 121 && allMutedSilentSet.has(ev.channel)))
                ) {
                  const resetTick = ev.absTick;
                  for (const ch of allMutedSilentList) {
                    synthEv.absTick = resetTick;
                    synthEv.kind = 'channel';
                    synthEv.statusType = 0xb0;
                    synthEv.channel = ch;
                    synthEv.data1 = 7;
                    synthEv.data2 = 0;
                    synthEv.hasData2 = true;
                    emitType0Event(synthEv);
                    synthEv.data1 = 11;
                    emitType0Event(synthEv);
                  }
                }
              }

              processedEvents++;
              if ((processedEvents & 0x3ffff) === 0) {
                const liveNotes =
                  actualNotesWritten +
                  (masterSink ? masterSink.notesWritten : 0) +
                  (nonCutMasterClipSink ? nonCutMasterClipSink.notesWritten : 0);
                await checkAbortAndYield(stageLabel, liveNotes);
              }

              let hasMore = false;
              if (!group.stoppedLoop) {
                const syncRes = nextCursor.tryAdvanceSync();
                hasMore = syncRes !== null ? syncRes : await nextCursor.advance();
                if (hasMore) {
                  if (sched.slotCut.hasCut) {
                    const slotStart = sched.slotCut.startTick;
                    const slotEnd = sched.slotCut.endTick ?? Number.POSITIVE_INFINITY;
                    const rawT = nextCursor.current.absTick;
                    const nextOff =
                      nextCursor.current.kind === 'channel' &&
                      (nextCursor.current.statusType === 0x80 ||
                        (nextCursor.current.statusType === 0x90 && nextCursor.current.data2 === 0));
                    if (rawT > slotEnd || (rawT === slotEnd && !nextOff && Number.isFinite(slotEnd))) {
                      hasMore = false;
                    } else {
                      nextCursor.current.absTick = sched.tickOffset + sLoopOffset + (rawT - slotStart);
                    }
                  } else {
                    nextCursor.current.absTick = sched.tickOffset + sLoopOffset + nextCursor.current.absTick;
                  }
                }
                if (hasMore && hardEnd !== null) {
                  const relNext = nextCursor.current.absTick - sched.tickOffset;
                  const nextOff =
                    nextCursor.current.kind === 'channel' &&
                    (nextCursor.current.statusType === 0x80 ||
                      (nextCursor.current.statusType === 0x90 && nextCursor.current.data2 === 0));
                  if (relNext > hardEnd || (relNext === hardEnd && !nextOff)) {
                    hasMore = false;
                    if (relNext > hardEnd) group.stoppedLoop = true;
                  }
                }
              }

              if (hasMore) {
                heap.replaceTop(nextCursor);
              } else {
                heap.pop();
                cursorToWrap.delete(nextCursor);
                group.activeCursors--;
                await finishCycleAndAdvanceGroup(group);
              }
            }
          }
        };

        if (options.mode === 'layer') {
          await runHeapForRep(repEntries, 'Merging Type 0 Stream');
        } else {
          for (const entry of repEntries) {
            if (masterSink?.stoppedEarly || nonCutMasterClipSink?.stoppedEarly) break;
            const schedEndTick = entry.sched.tickOffset + entry.sched.slotLoop.finalDurationTicks;
            await runHeapForRep(
              [entry],
              `Chaining Slot ${String(entry.sched.slot.id).padStart(2, '0')}`,
              schedEndTick
            );
          }
          while (tempoIdx < conductorTempos.length) {
            if (masterSink?.stoppedEarly || nonCutMasterClipSink?.stoppedEarly) break;
            emitType0Tempo(conductorTempos[tempoIdx++]);
          }
        }

        if (masterSink) {
          masterSink.finalize(masterBaseOffset);
          actualNotesWritten += masterSink.notesWritten;
          lastTick = masterSink.lastOutTick;
        }
      }

      if (nonCutMasterClipSink) {
        nonCutMasterClipSink.finalize(0);
        actualNotesWritten += nonCutMasterClipSink.notesWritten;
      }

      writeEndOfTrack();
      writer.finalizeTrackHeader(res);
    }

    hooks?.onProgress?.({
      processedEvents,
      totalEstimatedNotes,
      fraction: 1,
      stageLabel: 'Finalizing MIDI Output',
    });

    const blob = await writer.finishToBlob();

    return {
      blob,
      totalBytes: writer.totalBytes,
      trackCount: actualTrackCount,
      noteCount: actualNotesWritten,
      format: options.format,
      ppq: targetPpq,
    };
  } catch (err) {
    writer.abortCleanup();
    throw err;
  }
}
