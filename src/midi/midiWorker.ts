import { createBlobSource, streamMergeMidiSlots, streamParseMidiSource } from './streaming';
import { MergeOptions, MidiSlotConfig } from './types';

type WorkerRequest =
  | { type: 'parse'; id: number; file: Blob }
  | { type: 'merge'; id: number; slots: MidiSlotConfig[]; options: MergeOptions }
  | { type: 'abort'; id: number };

const activeAborts = new Map<number, AbortController>();

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;

  if (msg.type === 'abort') {
    const controller = activeAborts.get(msg.id);
    if (controller) {
      controller.abort();
      activeAborts.delete(msg.id);
    }
    return;
  }

  if (msg.type === 'parse') {
    try {
      const parsed = await streamParseMidiSource(createBlobSource(msg.file), (fraction) => {
        self.postMessage({ type: 'progress', id: msg.id, fraction });
      });
      const transfers: Transferable[] = [];
      if (parsed.densityGrid && parsed.densityGrid.byteLength > 0) {
        transfers.push(parsed.densityGrid.buffer);
      }
      const workerScope = self as unknown as {
        postMessage(message: unknown, transfer?: Transferable[]): void;
      };
      workerScope.postMessage({ type: 'parsed', id: msg.id, parsed }, transfers);
    } catch (err) {
      const error = err instanceof Error ? err.message : 'Unable to parse MIDI file.';
      self.postMessage({ type: 'error', id: msg.id, error });
    }
    return;
  }

  if (msg.type === 'merge') {
    const controller = new AbortController();
    activeAborts.set(msg.id, controller);
    try {
      const output = await streamMergeMidiSlots(msg.slots, msg.options, {
        signal: controller.signal,
        onProgress: (info) => {
          self.postMessage({ type: 'merge-progress', id: msg.id, info });
        },
      });
      self.postMessage({ type: 'merged', id: msg.id, output });
    } catch (err) {
      const aborted = err instanceof DOMException && err.name === 'AbortError';
      const error = err instanceof Error ? err.message : 'Unexpected stream error.';
      self.postMessage({ type: 'error', id: msg.id, error, aborted });
    } finally {
      activeAborts.delete(msg.id);
    }
  }
};
