import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Download, FolderPlus, Layers, Trash2 } from 'lucide-react';
import { WebAudioMidiPlayer } from './audio/midiPlayer';
import { Header } from './components/Header';
import { MergedTimeline } from './components/MergedTimeline';
import { MergeInspector } from './components/MergeInspector';
import { SlotFilter, SlotRack } from './components/SlotRack';
import { DEMO_PRESETS } from './midi/demoTracks';
import {
  SlotMuteSnapshot,
  applySlotPatch,
  clearAllSlotMutes,
  mergeMidiSlots,
  muteAllLoadedSlots,
  resolveIncludedSlots,
  restoreSlotMuteSnapshot,
} from './midi/merger';
import { parseMidiFile } from './midi/parser';
import {
  mapCutPlayerTimeToTimelineTime,
  mapTimelineTimeToCutPlayerTime,
} from './midi/cutter';
import {
  STREAMING_FILE_THRESHOLD_BYTES,
  STREAMING_NOTE_THRESHOLD,
  StreamMergeProgress,
  buildStreamingPreviewMergeResult,
} from './midi/streaming';
import { fastMergeMidiSlots, fastParseMidiBlob } from './midi/workerClient';
import { formatClockTime } from './midi/timecode';
import { buildVisualTimelineSpans } from './midi/timelineView';
import { MasterCutRange, MergeOptions, MidiSlotConfig } from './midi/types';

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
    cutStartBeats: 0,
    cutEndBeats: null,
  };
}

function createInitialSlots(): MidiSlotConfig[] {
  return Array.from({ length: SLOT_COUNT }, (_, i) => createEmptySlot(i + 1));
}

const DEFAULT_MASTER_CUT: MasterCutRange = {
  enabled: false,
  operation: 'keep',
  startSec: 0,
  endSec: null,
};

const DEFAULT_OPTIONS: MergeOptions = {
  mode: 'layer',
  format: 1,
  targetPpq: 480,
  chainGapBeats: 0,
  alignChainToBar: false,
  masterBpmOverride: null,
  preserveDrumChannelTranspose: true,
  masterCut: DEFAULT_MASTER_CUT,
  masterLoopCount: 1,
  masterLoopEndSec: null,
  masterLoopTracks: null,
};

function estimateEffectiveNotes(active: MidiSlotConfig[], opts: MergeOptions): number {
  const mEnd = opts.masterLoopEndSec;
  const masterRepsRaw = Math.max(1, opts.masterLoopCount ?? 1);
  const trackLimit =
    opts.masterLoopTracks !== undefined && opts.masterLoopTracks !== null && opts.masterLoopTracks >= 1
      ? opts.masterLoopTracks
      : active.length;
  return active.reduce((sum, s, i) => {
    const durSec = Math.max(0.1, s.parsed?.durationSeconds ?? 1);
    const slotEndReps =
      s.loopEndSec !== undefined && s.loopEndSec !== null
        ? Math.max(1, Math.ceil(s.loopEndSec / durSec))
        : 1;
    const sReps = Math.max(1, s.loopCount ?? 1, slotEndReps);
    const mEndReps = mEnd !== undefined && mEnd !== null ? Math.max(1, Math.ceil(mEnd / durSec)) : 1;
    const mReps = i < trackLimit ? Math.max(masterRepsRaw, mEndReps) : 1;
    return sum + (s.parsed?.noteCount ?? 0) * sReps * mReps;
  }, 0);
}

export default function App() {
  const [slots, setSlots] = useState<MidiSlotConfig[]>(createInitialSlots);
  const [options, setOptions] = useState<MergeOptions>(DEFAULT_OPTIONS);
  const [outputFileName, setOutputFileName] = useState('merged_output.mid');

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [loop, setLoop] = useState(false);
  const [volume, setVolume] = useState(0.75);
  const [isMuted, setIsMuted] = useState(false);
  const [downloadNotice, setDownloadNotice] = useState<string | null>(null);
  const [exportProgress, setExportProgress] = useState<StreamMergeProgress | null>(null);
  const [slotFilter, setSlotFilter] = useState<SlotFilter>('1-100');

  const batchInputRef = useRef<HTMLInputElement>(null);
  const playerRef = useRef<WebAudioMidiPlayer | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);
  const slotsRef = useRef<MidiSlotConfig[]>(slots);
  slotsRef.current = slots;
  const masterMuteSnapshotRef = useRef<SlotMuteSnapshot | null>(null);
  const timeSubscribersRef = useRef<Set<(timelineSec: number) => void>>(new Set());
  const timelineMapParamsRef = useRef<{
    masterCut: MasterCutRange;
    uncutDuration: number;
    cutSingleDur: number;
  }>({
    masterCut: DEFAULT_MASTER_CUT,
    uncutDuration: 0,
    cutSingleDur: 0,
  });

  const baseOptions = useMemo<MergeOptions>(
    () => ({
      mode: options.mode,
      format: options.format,
      targetPpq: options.targetPpq,
      chainGapBeats: options.chainGapBeats,
      alignChainToBar: options.alignChainToBar,
      masterBpmOverride: options.masterBpmOverride,
      preserveDrumChannelTranspose: options.preserveDrumChannelTranspose,
    }),
    [
      options.mode,
      options.format,
      options.targetPpq,
      options.chainGapBeats,
      options.alignChainToBar,
      options.masterBpmOverride,
      options.preserveDrumChannelTranspose,
    ]
  );

  const uncutMergeResult = useMemo(() => {
    const included = resolveIncludedSlots(slots);
    if (included.length === 0) return null;
    try {
      const totalNotes = estimateEffectiveNotes(included, baseOptions);
      const hasStreamingSlot = included.some((s) => s.parsed?.isStreaming);
      if (hasStreamingSlot || totalNotes > STREAMING_NOTE_THRESHOLD) {
        return buildStreamingPreviewMergeResult(slots, baseOptions);
      }
      return mergeMidiSlots(slots, baseOptions);
    } catch {
      return buildStreamingPreviewMergeResult(slots, baseOptions);
    }
  }, [slots, baseOptions]);

  const isMasterLoopActive =
    (options.masterLoopCount ?? 1) > 1 ||
    (options.masterLoopEndSec !== undefined && options.masterLoopEndSec !== null);

  const mergeResult = useMemo(() => {
    if ((!options.masterCut?.enabled && !isMasterLoopActive) || !uncutMergeResult) {
      return uncutMergeResult;
    }
    const included = resolveIncludedSlots(slots);
    if (included.length === 0) return null;
    try {
      const totalNotes = estimateEffectiveNotes(included, options);
      const hasStreamingSlot = included.some((s) => s.parsed?.isStreaming);
      if (hasStreamingSlot || totalNotes > STREAMING_NOTE_THRESHOLD) {
        return buildStreamingPreviewMergeResult(slots, options);
      }
      return mergeMidiSlots(slots, options);
    } catch {
      return buildStreamingPreviewMergeResult(slots, options);
    }
  }, [slots, options, isMasterLoopActive, uncutMergeResult]);

  const {
    loadedCount,
    anySoloActive,
    loadedEnabledSlots,
    mutedLoadedCount,
    activeTrackCount,
    activeTrackMap,
    slotLoopLabels,
  } = useMemo(() => {
    let loaded = 0;
    let soloFound = false;
    const enabledLoaded: MidiSlotConfig[] = [];

    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      if (s.parsed === null) continue;
      loaded++;
      if (s.enabled) {
        enabledLoaded.push(s);
        if (s.solo) soloFound = true;
      }
    }

    let mutedLoaded = 0;
    let activeCount = 0;
    const trackMap = new Map<number, number>();
    const labels: Record<number, string> = {};

    for (let i = 0; i < enabledLoaded.length; i++) {
      const s = enabledLoaded[i];
      trackMap.set(s.id, i + 1);
      if (soloFound ? !s.solo : s.muted) {
        mutedLoaded++;
      } else {
        activeCount++;
      }
      if (s.loopEndSec !== undefined && s.loopEndSec !== null && Number.isFinite(s.loopEndSec)) {
        labels[s.id] = `-> ${formatClockTime(s.loopEndSec)}`;
      } else if ((s.loopCount ?? 1) > 1) {
        labels[s.id] = `${s.loopCount}x`;
      }
    }

    return {
      loadedCount: loaded,
      anySoloActive: soloFound,
      loadedEnabledSlots: enabledLoaded,
      mutedLoadedCount: mutedLoaded,
      activeTrackCount: activeCount,
      activeTrackMap: trackMap,
      slotLoopLabels: labels,
    };
  }, [slots]);

  const visualTimelineSpans = useMemo(
    () => buildVisualTimelineSpans(slots, mergeResult, anySoloActive),
    [slots, mergeResult, anySoloActive]
  );
  const uncutVisualSpans = useMemo(
    () =>
      options.masterCut?.enabled
        ? buildVisualTimelineSpans(slots, uncutMergeResult, anySoloActive)
        : visualTimelineSpans,
    [options.masterCut?.enabled, slots, uncutMergeResult, anySoloActive, visualTimelineSpans]
  );

  // Initialize Web Audio Player once
  useEffect(() => {
    const player = new WebAudioMidiPlayer({
      onTimeUpdate: (sec) => {
        const { masterCut, uncutDuration, cutSingleDur } = timelineMapParamsRef.current;
        const mapped = masterCut.enabled
          ? mapCutPlayerTimeToTimelineTime(
              cutSingleDur > 0 && sec > cutSingleDur ? sec % cutSingleDur : sec,
              masterCut,
              uncutDuration
            )
          : sec;
        for (const cb of timeSubscribersRef.current) {
          cb(mapped);
        }
        // Only commit React state when paused/stopped/seeked so playback runs at native rAF (up to 240Hz) with 0 React re-renders
        if (!playerRef.current?.isPlaying) {
          setCurrentTime(sec);
        }
      },
      onStateChange: (playing) => {
        setIsPlaying(playing);
        if (!playing && playerRef.current) {
          setCurrentTime(playerRef.current.currentTime);
        }
      },
    });
    playerRef.current = player;
    return () => {
      player.dispose();
      playerRef.current = null;
    };
  }, []);

  const subscribeTimelineTime = useCallback((cb: (timelineSec: number) => void) => {
    timeSubscribersRef.current.add(cb);
    return () => {
      timeSubscribersRef.current.delete(cb);
    };
  }, []);

  // Keep player sequence synced with merged output
  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    if (mergeResult) {
      player.setSequence(
        mergeResult.playbackNotes ?? mergeResult.parsed.notes,
        mergeResult.parsed.durationSeconds,
        player.isPlaying
      );
    } else {
      player.setSequence([], 0);
      setCurrentTime(0);
    }
  }, [mergeResult]);

  useEffect(() => {
    playerRef.current?.setLoop(loop);
  }, [loop]);

  useEffect(() => {
    playerRef.current?.setVolume(isMuted ? 0 : volume);
  }, [volume, isMuted]);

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

    const pendingUpdates = new Map<number, Partial<MidiSlotConfig>>();
    let flushRaf: number | null = null;

    const flushPending = () => {
      flushRaf = null;
      if (pendingUpdates.size === 0) return;
      const snapshot = Array.from(pendingUpdates.entries());
      pendingUpdates.clear();
      setSlots((prev) => {
        const next = [...prev];
        for (const [idx, patch] of snapshot) {
          next[idx] = { ...next[idx], ...patch };
        }
        return next;
      });
    };

    const scheduleFlush = () => {
      if (flushRaf !== null) return;
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        flushRaf = window.requestAnimationFrame(flushPending);
      } else {
        flushPending();
      }
    };

    await Promise.all(
      assignedTargets.map(async ({ slotIdx, file }) => {
        try {
          const parsed = await fastParseMidiBlob(file, (frac) => {
            if (file.size > STREAMING_FILE_THRESHOLD_BYTES) {
              const existing = pendingUpdates.get(slotIdx);
              if (!existing || !existing.parsed) {
                pendingUpdates.set(slotIdx, { scanProgress: frac });
                scheduleFlush();
              }
            }
          });
          pendingUpdates.set(slotIdx, {
            ...createEmptySlot(currentSlots[slotIdx].id),
            fileName: file.name,
            fileSizeBytes: file.size,
            sourceBlob: parsed.isStreaming ? file : null,
            parsed,
            scanProgress: null,
            error: null,
          });
          scheduleFlush();
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Unable to parse MIDI file.';
          pendingUpdates.set(slotIdx, {
            ...createEmptySlot(currentSlots[slotIdx].id),
            scanProgress: null,
            error: `${file.name}: ${message}`,
          });
          scheduleFlush();
        }
      })
    );
    if (flushRaf !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(flushRaf);
    }
    flushPending();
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
    if (patch.muted === false || patch.solo === true) {
      masterMuteSnapshotRef.current = null;
      setIsMuted(false);
    }
    setSlots((prev) => applySlotPatch(prev, slotIndex, patch));
  }, []);

  const handleUnmuteAllSlots = useCallback(() => {
    masterMuteSnapshotRef.current = null;
    setIsMuted(false);
    setSlots((prev) => clearAllSlotMutes(prev));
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

  const handleSplitSlot = useCallback((slotIndex: number, splitSec: number) => {
    setSlots((prev) => {
      const src = prev[slotIndex];
      if (!src || !src.parsed) return prev;
      const totalSec = src.parsed.durationSeconds;
      const startS = Math.max(0, src.cutStartSec ?? 0);
      const endS = src.cutEndSec !== undefined && src.cutEndSec !== null ? Math.min(totalSec, src.cutEndSec) : totalSec;
      const clampedSplit = Math.round(splitSec * 100) / 100;
      if (clampedSplit <= startS + 0.05 || clampedSplit >= endS - 0.05) {
        return prev;
      }

      let targetIdx = prev.findIndex(
        (s, i) => i > slotIndex && s.parsed === null && s.scanProgress == null
      );
      if (targetIdx === -1) {
        targetIdx = prev.findIndex((s) => s.parsed === null && s.scanProgress == null);
      }
      if (targetIdx === -1) return prev;

      const next = [...prev];
      const baseName = (src.fileName || `Slot ${src.id}`).replace(/\.(mid|midi)$/i, '');
      const baseOffsetSec =
        src.offsetSec !== undefined
          ? src.offsetSec
          : src.offsetBeats > 0
            ? (src.offsetBeats * 60) / Math.max(20, src.parsed.initialBpm)
            : 0;

      next[slotIndex] = {
        ...src,
        cutEndSec: clampedSplit,
      };
      next[targetIdx] = {
        ...src,
        id: targetIdx + 1,
        muted: false,
        fileName: `${baseName}_part2.mid`,
        cutStartSec: clampedSplit,
        cutEndSec: src.cutEndSec ?? null,
        offsetSec:
          options.mode === 'layer'
            ? Math.round((baseOffsetSec + (clampedSplit - startS)) * 100) / 100
            : 0,
      };
      return next;
    });
  }, [options.mode]);

  const handleClearAll = useCallback(() => {
    playerRef.current?.stop();
    setSlots(createInitialSlots());
    setOptions((prev) => ({
      ...prev,
      masterCut: DEFAULT_MASTER_CUT,
      masterLoopCount: 1,
      masterLoopEndSec: null,
      masterLoopTracks: null,
    }));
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
    if (!mergeResult || exportProgress !== null) return;
    const rawName = outputFileName.trim() || 'merged_output.mid';
    const finalName = /\.(mid|midi)$/i.test(rawName) ? rawName : `${rawName}.mid`;
    const mutedTag =
      (mergeResult.mutedSlotCount ?? 0) > 0 ? ` · ${mergeResult.mutedSlotCount} muted` : '';

    if (mergeResult.bytes !== null && !mergeResult.isStreamingEstimate) {
      const blob = new Blob([new Uint8Array(mergeResult.bytes)], { type: 'audio/midi' });
      triggerBlobDownload(blob, finalName);
      setDownloadNotice(
        `Exported "${finalName}" (${mergeResult.parsed.trackCount} tracks${mutedTag}, ${mergeResult.parsed.noteCount.toLocaleString()} notes).`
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
          `Exported "${finalName}" (${out.trackCount} tracks${mutedTag}, ${out.noteCount.toLocaleString()} notes in ${elapsedSec}s).`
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

  const uncutDuration = uncutMergeResult?.parsed.durationSeconds ?? 0;
  const masterCutState = options.masterCut ?? DEFAULT_MASTER_CUT;
  const cutSingleDur = useMemo(() => {
    if (!masterCutState.enabled || uncutDuration <= 0) return uncutDuration;
    const s = Math.max(0, Math.min(uncutDuration, masterCutState.startSec));
    const e =
      masterCutState.endSec !== null
        ? Math.max(s, Math.min(uncutDuration, masterCutState.endSec))
        : uncutDuration;
    return masterCutState.operation === 'keep'
      ? Math.max(0.05, e - s)
      : Math.max(0.05, uncutDuration - (e - s));
  }, [masterCutState, uncutDuration]);

  const timelineCurrentTime = masterCutState.enabled
    ? mapCutPlayerTimeToTimelineTime(
        cutSingleDur > 0 && currentTime > cutSingleDur ? currentTime % cutSingleDur : currentTime,
        masterCutState,
        uncutDuration
      )
    : currentTime;
  timelineMapParamsRef.current = {
    masterCut: masterCutState,
    uncutDuration,
    cutSingleDur,
  };

  const handleSeek = useCallback(
    (timelineSec: number) => {
      if (masterCutState.enabled) {
        const playerSec = mapTimelineTimeToCutPlayerTime(
          timelineSec,
          options.masterCut,
          uncutMergeResult?.parsed.durationSeconds ?? 0
        );
        playerRef.current?.seek(playerSec);
      } else {
        playerRef.current?.seek(timelineSec);
      }
    },
    [masterCutState.enabled, options.masterCut, uncutMergeResult]
  );

  const handleUpdateMasterCut = useCallback((patch: Partial<MasterCutRange>) => {
    setOptions((prev) => ({
      ...prev,
      masterCut: {
        ...(prev.masterCut ?? DEFAULT_MASTER_CUT),
        ...patch,
      },
    }));
  }, []);

  const handleResetMasterCut = useCallback(() => {
    setOptions((prev) => ({
      ...prev,
      masterCut: DEFAULT_MASTER_CUT,
    }));
  }, []);

  const handleUpdateMasterLoop = useCallback(
    (patch: {
      masterLoopCount?: number;
      masterLoopEndSec?: number | null;
      masterLoopTracks?: number | null;
    }) => {
      setOptions((prev) => ({
        ...prev,
        ...patch,
      }));
    },
    []
  );

  const handleResetMasterLoop = useCallback(() => {
    setOptions((prev) => ({
      ...prev,
      masterLoopCount: 1,
      masterLoopEndSec: null,
      masterLoopTracks: null,
    }));
  }, []);

  const handleToggleLoop = useCallback(() => {
    setLoop((v) => !v);
  }, []);

  const handleToggleMute = useCallback(() => {
    const nextMuted = !isMuted;
    setIsMuted(nextMuted);
    if (nextMuted) {
      playerRef.current?.setVolume(0);
      const { slots: mutedSlots, snapshot } = muteAllLoadedSlots(slotsRef.current);
      masterMuteSnapshotRef.current = snapshot;
      setSlots(mutedSlots);
    } else {
      const snapshot = masterMuteSnapshotRef.current;
      masterMuteSnapshotRef.current = null;
      if (snapshot) {
        setSlots((prevSlots) => restoreSlotMuteSnapshot(prevSlots, snapshot));
      } else {
        setSlots((prevSlots) => clearAllSlotMutes(prevSlots));
      }
    }
  }, [isMuted]);

  const handleVolumeChange = useCallback((vol: number) => {
    setVolume(vol);
    if (vol > 0 && masterMuteSnapshotRef.current) {
      const snapshot = masterMuteSnapshotRef.current;
      masterMuteSnapshotRef.current = null;
      setIsMuted(false);
      setSlots((prevSlots) => restoreSlotMuteSnapshot(prevSlots, snapshot));
    } else if (vol > 0) {
      setIsMuted(false);
    }
  }, []);

  const handleUpdateOptions = useCallback((patch: Partial<MergeOptions>) => {
    setOptions((prev) => ({ ...prev, ...patch }));
  }, []);

  return (
    <div id="top" className="min-h-screen bg-[#F5F6F8] text-[#111827]">
      <Header
        canDownload={mergeResult !== null}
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
                {mergeResult
                  ? `${(mergeResult.activeNoteCount ?? mergeResult.parsed.noteCount).toLocaleString()} active notes`
                  : '0 active notes'}
                {mutedLoadedCount > 0 && mergeResult
                  ? ` · ${mergeResult.parsed.noteCount.toLocaleString()} in file (${mutedLoadedCount} muted)`
                  : mutedLoadedCount > 0
                    ? ` (${mutedLoadedCount} muted)`
                    : ''}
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
              uncutMergeResult={uncutMergeResult}
              visualSlotSpans={options.masterCut?.enabled ? uncutVisualSpans : visualTimelineSpans}
              loadedTimelineSlots={loadedEnabledSlots}
              outputFormat={options.format}
              masterCut={masterCutState}
              masterLoopCount={options.masterLoopCount ?? 1}
              masterLoopEndSec={options.masterLoopEndSec ?? null}
              masterLoopTracks={options.masterLoopTracks ?? null}
              activeTrackCount={activeTrackCount}
              slotLoopLabels={slotLoopLabels}
              isPlaying={isPlaying}
              currentTime={timelineCurrentTime}
              subscribeTimeUpdate={subscribeTimelineTime}
              loop={loop}
              volume={volume}
              isMuted={isMuted}
              onTogglePlay={handleTogglePlay}
              onStop={handleStop}
              onSeek={handleSeek}
              onToggleLoop={handleToggleLoop}
              onToggleMute={handleToggleMute}
              onVolumeChange={handleVolumeChange}
              onLoadDemoKit={handleLoadDemoKit}
              onUpdateMasterCut={handleUpdateMasterCut}
              onResetMasterCut={handleResetMasterCut}
              onUpdateMasterLoop={handleUpdateMasterLoop}
              onResetMasterLoop={handleResetMasterLoop}
            />

            <SlotRack
              slots={slots}
              slotFilter={slotFilter}
              loadedCount={loadedCount}
              mergeMode={options.mode}
              anySoloActive={anySoloActive}
              activeTrackMap={activeTrackMap}
              masterLoopTracksLimit={options.masterLoopTracks ?? null}
              masterLoopActive={isMasterLoopActive}
              onSelectFilter={setSlotFilter}
              onLoadFiles={loadFilesStartingAt}
              onLoadPreset={handleLoadPreset}
              onUpdate={handleUpdateSlot}
              onUnmuteAll={handleUnmuteAllSlots}
              onClear={handleClearSlot}
              onMove={handleMoveSlot}
              onSplit={handleSplitSlot}
            />
          </div>

          <div className="lg:col-span-4">
            <MergeInspector
              options={options}
              outputFileName={outputFileName}
              mergeResult={mergeResult}
              loadedSlotCount={loadedEnabledSlots.length}
              mutedSlotCount={mutedLoadedCount}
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
                  ? `${mergeResult.activeSlotCount} active${mutedLoadedCount > 0 ? ` + ${mutedLoadedCount} muted` : ''} slots · ${mergeResult.parsed.trackCount} output tracks · ${mergeResult.parsed.noteCount.toLocaleString()} notes · SMF Type ${mergeResult.parsed.format}`
                  : 'Load at least one MIDI file into slots 001–1000 to enable export.'}
            </p>
          </div>

          <button
            type="button"
            onClick={handleDownload}
            disabled={!mergeResult || exportProgress !== null}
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
