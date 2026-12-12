import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, FolderPlus, Layers, Trash2 } from 'lucide-react';
import { WebAudioMidiPlayer } from './audio/midiPlayer';
import { Header } from './components/Header';
import { MergedTimeline } from './components/MergedTimeline';
import { MergeInspector } from './components/MergeInspector';
import { SlotFilter, SlotRack } from './components/SlotRack';
import { DEMO_PRESETS } from './midi/demoTracks';
import { mergeMidiSlots, resolveActiveSlots } from './midi/merger';
import { parseMidiFile } from './midi/parser';
import {
  STREAMING_FILE_THRESHOLD_BYTES,
  STREAMING_NOTE_THRESHOLD,
  StreamMergeProgress,
  buildStreamingPreviewMergeResult,
} from './midi/streaming';
import { fastMergeMidiSlots, fastParseMidiBlob } from './midi/workerClient';
import { MergeOptions, MidiSlotConfig } from './midi/types';

const SLOT_COUNT = 1000;

function createEmptySlot(id: number): MidiSlotConfig {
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

function createInitialSlots(): MidiSlotConfig[] {
  return Array.from({ length: SLOT_COUNT }, (_, i) => createEmptySlot(i + 1));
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

export default function App() {
  const [slots, setSlots] = useState<MidiSlotConfig[]>(createInitialSlots);
  const [options, setOptions] = useState<MergeOptions>(DEFAULT_OPTIONS);
  const [outputFileName, setOutputFileName] = useState('merged_output.mid');

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [loop, setLoop] = useState(false);
  const [volume, setVolume] = useState(0.75);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);
  const [exportProgress, setExportProgress] = useState<StreamMergeProgress | null>(null);
  const [slotFilter, setSlotFilter] = useState<SlotFilter>('1-100');

  const batchInputRef = useRef<HTMLInputElement>(null);
  const playerRef = useRef<WebAudioMidiPlayer | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const slotsRef = useRef<MidiSlotConfig[]>(slots);
  slotsRef.current = slots;

  const mergeResult = useMemo(() => {
    const active = resolveActiveSlots(slots);
    if (active.length === 0) return null;
    try {
      const totalNotes = active.reduce((sum, s) => sum + (s.parsed?.noteCount ?? 0), 0);
      const hasStreamingSlot = active.some((s) => s.parsed?.isStreaming);
      if (hasStreamingSlot || totalNotes > STREAMING_NOTE_THRESHOLD) {
        return buildStreamingPreviewMergeResult(slots, options);
      }
      return mergeMidiSlots(slots, options);
    } catch {
      return buildStreamingPreviewMergeResult(slots, options);
    }
  }, [slots, options]);
  const loadedCount = useMemo(() => slots.filter((s) => s.parsed !== null).length, [slots]);
  const anySoloActive = useMemo(
    () => slots.some((s) => s.parsed !== null && s.enabled && s.solo),
    [slots]
  );

  // Initialize Web Audio Player once
  useEffect(() => {
    const player = new WebAudioMidiPlayer({
      onTimeUpdate: (sec) => setCurrentTime(sec),
      onStateChange: (playing) => setIsPlaying(playing),
    });
    playerRef.current = player;
    return () => {
      player.dispose();
      playerRef.current = null;
    };
  }, []);

  // Keep player sequence synced with merged output
  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    if (mergeResult) {
      player.setSequence(mergeResult.parsed.notes, mergeResult.parsed.durationSeconds);
    } else {
      player.setSequence([], 0);
      setCurrentTime(0);
    }
  }, [mergeResult]);

  useEffect(() => {
    playerRef.current?.setLoop(loop);
  }, [loop]);

  useEffect(() => {
    playerRef.current?.setVolume(volume);
  }, [volume]);

  const loadFilesStartingAt = useCallback(async (startIndex: number, fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    const currentSlots = slotsRef.current;
    const assignedTargets: Array<{ slotIdx: number; file: File }> = [];
    const occupied = currentSlots.map((s) => s.parsed !== null || s.scanProgress != null);
    let cursor = startIndex;

    files.forEach((file, idx) => {
      if (idx > 0) {
        let found = occupied.findIndex((isOcc, i) => i >= cursor && !isOcc);
        if (found === -1) {
          found = cursor < SLOT_COUNT ? cursor : -1;
        }
        if (found === -1) return;
        cursor = found;
      }
      if (cursor >= SLOT_COUNT) return;
      assignedTargets.push({ slotIdx: cursor, file });
      occupied[cursor] = true;
      cursor++;
    });

    if (assignedTargets.length === 0) return;

    // Mark large files as scanning immediately
    const hasLargeFiles = assignedTargets.some(({ file }) => file.size > STREAMING_FILE_THRESHOLD_BYTES);
    if (hasLargeFiles) {
      setSlots((prev) => {
        const next = [...prev];
        for (const { slotIdx, file } of assignedTargets) {
          if (file.size > STREAMING_FILE_THRESHOLD_BYTES) {
            next[slotIdx] = {
              ...createEmptySlot(next[slotIdx].id),
              fileName: file.name,
              fileSizeBytes: file.size,
              scanProgress: 0.01,
            };
          }
        }
        return next;
      });
    }

    await Promise.all(
      assignedTargets.map(async ({ slotIdx, file }) => {
        try {
          const parsed = await fastParseMidiBlob(file, (frac) => {
            if (file.size > STREAMING_FILE_THRESHOLD_BYTES) {
              setSlots((prev) => {
                const next = [...prev];
                next[slotIdx] = { ...next[slotIdx], scanProgress: frac };
                return next;
              });
            }
          });
          setSlots((prev) => {
            const next = [...prev];
            next[slotIdx] = {
              ...createEmptySlot(next[slotIdx].id),
              fileName: file.name,
              fileSizeBytes: file.size,
              sourceBlob: parsed.isStreaming ? file : null,
              parsed,
              scanProgress: null,
              error: null,
            };
            return next;
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Unable to parse MIDI file.';
          setSlots((prev) => {
            const next = [...prev];
            next[slotIdx] = {
              ...createEmptySlot(next[slotIdx].id),
              scanProgress: null,
              error: `${file.name}: ${message}`,
            };
            return next;
          });
        }
      })
    );
  }, []);

  const handleLoadPreset = useCallback((slotIndex: number, presetId: string) => {
    const preset = DEMO_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    const bytes = preset.buildBytes();
    const parsed = parseMidiFile(bytes);

    setSlots((prev) => {
      const next = [...prev];
      const current = next[slotIndex];
      next[slotIndex] = {
        ...createEmptySlot(current.id),
        fileName: preset.fileName,
        fileSizeBytes: bytes.length,
        parsed,
        channelOverride: preset.defaultChannel,
      };
      return next;
    });
  }, []);

  const handleLoadDemoKit = useCallback(() => {
    const kit = DEMO_PRESETS.slice(0, 4);
    setSlots((prev) => {
      const next = prev.map((s) => createEmptySlot(s.id));
      kit.forEach((preset, idx) => {
        const bytes = preset.buildBytes();
        const parsed = parseMidiFile(bytes);
        next[idx] = {
          ...createEmptySlot(idx + 1),
          fileName: preset.fileName,
          fileSizeBytes: bytes.length,
          parsed,
          channelOverride: preset.defaultChannel,
        };
      });
      return next;
    });
    setDownloadNotice(null);
  }, []);

  const handleUpdateSlot = useCallback((slotIndex: number, patch: Partial<MidiSlotConfig>) => {
    setSlots((prev) => {
      const next = [...prev];
      next[slotIndex] = { ...next[slotIndex], ...patch };
      return next;
    });
  }, []);

  const handleClearSlot = useCallback((slotIndex: number) => {
    setSlots((prev) => {
      const next = [...prev];
      next[slotIndex] = createEmptySlot(next[slotIndex].id);
      return next;
    });
  }, []);

  const handleMoveSlot = useCallback((slotIndex: number, direction: -1 | 1) => {
    const targetIndex = slotIndex + direction;
    if (targetIndex < 0 || targetIndex >= SLOT_COUNT) return;
    setSlots((prev) => {
      const next = [...prev];
      const a = next[slotIndex];
      const b = next[targetIndex];
      next[slotIndex] = { ...b, id: slotIndex + 1 };
      next[targetIndex] = { ...a, id: targetIndex + 1 };
      return next;
    });
  }, []);

  const handleClearAll = useCallback(() => {
    playerRef.current?.stop();
    setSlots(createInitialSlots());
    setDownloadNotice(null);
  }, []);

  const handleCancelExport = useCallback(() => {
    exportAbortRef.current?.abort();
    exportAbortRef.current = null;
    setExportProgress(null);
  }, []);

  const triggerBlobDownload = (blob: Blob, finalName: string) => {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = finalName;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const handleDownload = useCallback(async () => {
    if (!mergeResult || mergeResult.parsed.noteCount === 0 || exportProgress !== null) return;
    const rawName = outputFileName.trim() || 'merged_output.mid';
    const finalName = /\.(mid|midi)$/i.test(rawName) ? rawName : `${rawName}.mid`;

    if (mergeResult.bytes !== null && !mergeResult.isStreamingEstimate) {
      const blob = new Blob([new Uint8Array(mergeResult.bytes)], { type: 'audio/midi' });
      triggerBlobDownload(blob, finalName);
      setDownloadNotice(
        `Exported "${finalName}" (${mergeResult.parsed.trackCount} tracks, ${mergeResult.parsed.noteCount.toLocaleString()} notes).`
      );
      return;
    }

    const controller = new AbortController();
    exportAbortRef.current = controller;
    const startMs = performance.now();
    setExportProgress({
      processedEvents: 0,
      totalEstimatedNotes: mergeResult.parsed.noteCount,
      fraction: 0,
      stageLabel: 'Initializing Stream',
    });

    try {
      const out = await fastMergeMidiSlots(slots, options, {
        signal: controller.signal,
        onProgress: (info) => setExportProgress(info),
      });
      if (out) {
        const elapsedSec = ((performance.now() - startMs) / 1000).toFixed(2);
        triggerBlobDownload(out.blob, finalName);
        setDownloadNotice(
          `Exported "${finalName}" (${out.trackCount} tracks, ${out.noteCount.toLocaleString()} notes in ${elapsedSec}s).`
        );
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setDownloadNotice(
          `Export failed: ${err instanceof Error ? err.message : 'Unexpected stream error.'}`
        );
      }
    } finally {
      exportAbortRef.current = null;
      setExportProgress(null);
    }
  }, [mergeResult, outputFileName, exportProgress, slots, options]);

  const handleTogglePlay = useCallback(() => {
    const player = playerRef.current;
    if (!player) return;
    if (player.isPlaying) {
      player.pause();
    } else {
      player.play();
    }
  }, []);

  const handleStop = useCallback(() => {
    playerRef.current?.stop();
  }, []);

  const handleSeek = useCallback((sec: number) => {
    playerRef.current?.seek(sec);
  }, []);

  const handleToggleLoop = useCallback(() => {
    setLoop((v) => !v);
  }, []);

  const handleUpdateOptions = useCallback((patch: Partial<MergeOptions>) => {
    setOptions((prev) => ({ ...prev, ...patch }));
  }, []);

  return (
    <div id="top" className="min-h-screen bg-[#F5F6F8] text-[#111827]">
      <Header
        canDownload={mergeResult !== null && mergeResult.parsed.noteCount > 0}
        onDownload={handleDownload}
      />

      <main className="mx-auto max-w-[1400px] px-4 py-6 sm:px-6">
        {/* Workspace Title & Action Bar */}
        <div className="mb-5 flex flex-wrap items-end justify-between gap-4 border-b border-[#DFE3EA] pb-4">
          <div>
            <h1 className="font-display text-2xl font-bold tracking-tight text-[#111827] text-balance">
              1,000-Slot MIDI Combiner
            </h1>
            <p className="mt-1 text-sm text-[#4B5563]">
              <span className="font-mono tabular-nums">{loadedCount} / 1,000 slots loaded</span>
              <span className="mx-2 text-[#9CA3AF]" aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {mergeResult ? `${mergeResult.parsed.noteCount.toLocaleString()} active notes` : '0 active notes'}
              </span>
              <span className="mx-2 text-[#9CA3AF]" aria-hidden="true">·</span>
              <span>
                Mode: {options.mode === 'layer' ? 'Layer (Simultaneous)' : 'Chain (Sequential)'}
              </span>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={batchInputRef}
              type="file"
              accept=".mid,.midi,audio/midi,audio/x-midi"
              multiple
              aria-label="Add multiple MIDI files to empty slots"
              className="sr-only"
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  const files = Array.from(e.target.files);
                  e.target.value = '';
                  const firstEmpty = slotsRef.current.findIndex(
                    (s) => s.parsed === null && s.scanProgress == null
                  );
                  void loadFilesStartingAt(firstEmpty === -1 ? 0 : firstEmpty, files);
                }
              }}
            />

            <button
              type="button"
              onClick={() => batchInputRef.current?.click()}
              className="inline-flex h-9 items-center gap-1.5 rounded border border-[#D1D5DB] bg-white px-3.5 text-xs font-medium text-[#111827] hover:bg-[#F3F4F6] focus-visible:outline-2 focus-visible:outline-[#1D4ED8] whitespace-nowrap"
            >
              <FolderPlus className="h-3.5 w-3.5 text-[#4B5563]" aria-hidden="true" />
              <span>Add MIDI Files</span>
            </button>

            <button
              type="button"
              onClick={handleLoadDemoKit}
              className="inline-flex h-9 items-center gap-1.5 rounded border border-[#D1D5DB] bg-white px-3.5 text-xs font-medium text-[#111827] hover:bg-[#F3F4F6] focus-visible:outline-2 focus-visible:outline-[#1D4ED8] whitespace-nowrap"
            >
              <Layers className="h-3.5 w-3.5 text-[#4B5563]" aria-hidden="true" />
              <span>Load 4-Part Demo</span>
            </button>

            <button
              type="button"
              onClick={handleClearAll}
              disabled={loadedCount === 0}
              className="inline-flex h-9 items-center gap-1.5 rounded border border-[#D1D5DB] bg-white px-3.5 text-xs font-medium text-[#374151] hover:border-red-300 hover:bg-red-50 hover:text-red-700 disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Clear All</span>
            </button>
          </div>
        </div>

        {downloadNotice && (
          <div
            role="status"
            className="mb-4 flex items-center justify-between gap-3 rounded-md border border-emerald-300 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-900"
          >
            <span>{downloadNotice}</span>
            <button
              type="button"
              onClick={() => setDownloadNotice(null)}
              className="underline hover:no-underline shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Two-Column Studio Workbench */}
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start">
          <div className="space-y-6 lg:col-span-8">
            <MergedTimeline
              mergeResult={mergeResult}
              isPlaying={isPlaying}
              currentTime={currentTime}
              loop={loop}
              volume={volume}
              onTogglePlay={handleTogglePlay}
              onStop={handleStop}
              onSeek={handleSeek}
              onToggleLoop={handleToggleLoop}
              onVolumeChange={setVolume}
              onLoadDemoKit={handleLoadDemoKit}
            />

            <SlotRack
              slots={slots}
              slotFilter={slotFilter}
              loadedCount={loadedCount}
              mergeMode={options.mode}
              anySoloActive={anySoloActive}
              onSelectFilter={setSlotFilter}
              onLoadFiles={loadFilesStartingAt}
              onLoadPreset={handleLoadPreset}
              onUpdate={handleUpdateSlot}
              onClear={handleClearSlot}
              onMove={handleMoveSlot}
            />
          </div>

          <div className="lg:col-span-4">
            <MergeInspector
              options={options}
              outputFileName={outputFileName}
              mergeResult={mergeResult}
              exportProgress={exportProgress}
              onUpdateOptions={handleUpdateOptions}
              onFileNameChange={setOutputFileName}
              onDownload={handleDownload}
              onCancelExport={handleCancelExport}
            />
          </div>
        </div>

        {/* Bottom Export Bar */}
        <section
          aria-label="Download Merged MIDI"
          className="mt-8 flex flex-wrap items-center justify-between gap-4 rounded-md border border-[#DFE3EA] bg-white px-5 py-4"
        >
          <div className="min-w-0">
            <h2 className="font-display text-sm font-semibold text-[#111827]">
              Ready to Export
            </h2>
            <p className="mt-0.5 font-mono text-xs text-[#4B5563] tabular-nums">
              {exportProgress
                ? `${exportProgress.stageLabel} · ${Math.round(exportProgress.fraction * 100)}% (${exportProgress.processedEvents.toLocaleString()} events)`
                : mergeResult
                  ? `${mergeResult.activeSlotCount} active slots · ${mergeResult.parsed.trackCount} output tracks · ${mergeResult.parsed.noteCount.toLocaleString()} notes · SMF Type ${mergeResult.parsed.format}`
                  : 'Load at least one MIDI file into slots 001–1000 to enable export.'}
            </p>
          </div>

          <button
            type="button"
            onClick={handleDownload}
            disabled={!mergeResult || mergeResult.parsed.noteCount === 0 || exportProgress !== null}
            className="inline-flex h-10 items-center gap-2 rounded-md bg-[#1D4ED8] px-5 text-sm font-medium text-white transition-colors hover:bg-[#1E40AF] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1D4ED8] disabled:cursor-not-allowed disabled:bg-[#E5E7EB] disabled:text-[#6B7280] whitespace-nowrap shrink-0"
          >
            <Download className="h-4 w-4" aria-hidden="true" />
            <span>{exportProgress ? 'Merging Stream...' : 'Download the Merged MIDI'}</span>
          </button>
        </section>
      </main>
    </div>
  );
}
