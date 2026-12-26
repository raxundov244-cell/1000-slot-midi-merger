import { resolveIncludedSlots } from './merger';
import {
  StreamMergeOutput,
  StreamMergeProgress,
  createBlobSource,
  streamMergeMidiSlots,
  streamParseMidiSource,
} from './streaming';
import { MergeOptions, MidiSlotConfig, ParsedMidi } from './types';

type WorkerResponse =
  | { type: 'progress'; id: number; fraction: number }
  | { type: 'parsed'; id: number; parsed: ParsedMidi }
  | { type: 'merge-progress'; id: number; info: StreamMergeProgress }
  | { type: 'merged'; id: number; output: StreamMergeOutput | null }
  | { type: 'error'; id: number; error: string; aborted?: boolean };

interface PendingTask {
  resolve: (val: unknown) => void;
  reject: (err: unknown) => void;
  onParseProgress?: (fraction: number) => void;
  onMergeProgress?: (info: StreamMergeProgress) => void;
}

const POOL_SIZE =
  typeof navigator !== 'undefined' && navigator.hardwareConcurrency
    ? Math.max(2, Math.min(4, navigator.hardwareConcurrency))
    : 2;

const workers: Worker[] = [];
let nextWorkerIdx = 0;
let nextRequestId = 1;
const pendingTasks = new Map<number, PendingTask>();

function attachWorkerListeners(worker: Worker): void {
  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const msg = event.data;
    const task = pendingTasks.get(msg.id);
    if (!task) return;

    if (msg.type === 'progress') {
      task.onParseProgress?.(msg.fraction);
      return;
    }
    if (msg.type === 'merge-progress') {
      task.onMergeProgress?.(msg.info);
      return;
    }

    pendingTasks.delete(msg.id);
    if (msg.type === 'parsed') {
      task.resolve(msg.parsed);
    } else if (msg.type === 'merged') {
      task.resolve(msg.output);
    } else if (msg.type === 'error') {
      if (msg.aborted) {
        task.reject(new DOMException('Merge cancelled by user.', 'AbortError'));
      } else {
        task.reject(new Error(msg.error));
      }
    }
  };
}

function getWorker(): { worker: Worker; idx: number } | null {
  if (typeof Worker === 'undefined') return null;
  try {
    if (workers.length < POOL_SIZE) {
      const w = new Worker(new URL('./midiWorker.ts', import.meta.url), { type: 'module' });
      attachWorkerListeners(w);
      workers.push(w);
      return { worker: w, idx: workers.length - 1 };
    }
    const idx = nextWorkerIdx % workers.length;
    nextWorkerIdx++;
    return { worker: workers[idx], idx };
  } catch {
    return null;
  }
}

export async function fastParseMidiBlob(
  file: Blob,
  onProgress?: (fraction: number) => void
): Promise<ParsedMidi> {
  const chosen = getWorker();
  if (!chosen) {
    return streamParseMidiSource(createBlobSource(file), onProgress);
  }

  const id = nextRequestId++;
  return new Promise<ParsedMidi>((resolve, reject) => {
    pendingTasks.set(id, {
      resolve: resolve as (val: unknown) => void,
      reject,
      onParseProgress: onProgress,
    });
    try {
      chosen.worker.postMessage({ type: 'parse', id, file });
    } catch {
      pendingTasks.delete(id);
      streamParseMidiSource(createBlobSource(file), onProgress).then(resolve, reject);
    }
  });
}

export async function fastMergeMidiSlots(
  slots: MidiSlotConfig[],
  options: MergeOptions,
  hooks?: {
    onProgress?: (info: StreamMergeProgress) => void;
    signal?: AbortSignal;
  }
): Promise<StreamMergeOutput | null> {
  const included = resolveIncludedSlots(slots);
  if (included.length === 0) return null;

  const chosen = getWorker();
  if (!chosen) {
    return streamMergeMidiSlots(included, options, hooks);
  }

  // Strip heavy preview arrays before sending slot configs across worker boundary
  const lightweightSlots: MidiSlotConfig[] = included.map((s) => ({
    ...s,
    parsed: s.parsed
      ? {
          ...s.parsed,
          notes: [],
          densityGrid: undefined,
          tracks: s.parsed.isStreaming ? [] : s.parsed.tracks,
        }
      : null,
  }));

  const id = nextRequestId++;
  return new Promise<StreamMergeOutput | null>((resolve, reject) => {
    const abortHandler = () => {
      chosen.worker.postMessage({ type: 'abort', id });
    };

    if (hooks?.signal) {
      if (hooks.signal.aborted) {
        reject(new DOMException('Merge cancelled by user.', 'AbortError'));
        return;
      }
      hooks.signal.addEventListener('abort', abortHandler, { once: true });
    }

    pendingTasks.set(id, {
      resolve: (val) => {
        hooks?.signal?.removeEventListener('abort', abortHandler);
        resolve(val as StreamMergeOutput | null);
      },
      reject: (err) => {
        hooks?.signal?.removeEventListener('abort', abortHandler);
        reject(err);
      },
      onMergeProgress: hooks?.onProgress,
    });

    try {
      chosen.worker.postMessage({ type: 'merge', id, slots: lightweightSlots, options });
    } catch {
      hooks?.signal?.removeEventListener('abort', abortHandler);
      pendingTasks.delete(id);
      streamMergeMidiSlots(included, options, hooks).then(resolve, reject);
    }
  });
}
