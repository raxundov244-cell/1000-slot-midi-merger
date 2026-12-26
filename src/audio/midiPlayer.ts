import { MidiNote } from '../midi/types';

export interface PlayerCallbacks {
  onTimeUpdate: (seconds: number) => void;
  onStateChange: (playing: boolean) => void;
}

const MIDI_FREQ_TABLE = new Float32Array(128);
for (let p = 0; p < 128; p++) {
  MIDI_FREQ_TABLE[p] = 440 * Math.pow(2, (p - 69) / 12);
}

function midiToFreq(pitch: number): number {
  const clamped = pitch < 0 ? 0 : pitch > 127 ? 127 : pitch | 0;
  return MIDI_FREQ_TABLE[clamped];
}

const MAX_ACTIVE_VOICES = 36;

export class WebAudioMidiPlayer {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  private notes: MidiNote[] = [];
  private totalDuration = 0;
  private playing = false;
  private loop = false;
  private volume = 0.75;

  private startOffsetSec = 0;
  private audioStartTime = 0;
  private nextNoteIndex = 0;
  private rafId: number | null = null;
  private schedulerId: number | null = null;
  private activeNodes = new Set<AudioNode>();
  private recentTriggerMap = new Map<number, number>();

  constructor(private readonly callbacks: PlayerCallbacks) {}

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.volume;
      this.masterGain.connect(this.ctx.destination);

      // Prebuild white noise buffer for drum synthesis
      const length = this.ctx.sampleRate * 0.5;
      const buf = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < length; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      this.noiseBuffer = buf;
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  setSequence(notes: MidiNote[], totalDuration: number, preservePlayback = false): void {
    const wasPlaying = this.playing;
    if (wasPlaying && (!preservePlayback || totalDuration <= 0)) {
      this.pause();
    }
    let alreadySorted = true;
    for (let i = 1; i < notes.length; i++) {
      if (notes[i].startSec < notes[i - 1].startSec) {
        alreadySorted = false;
        break;
      }
    }
    this.notes = alreadySorted ? notes : [...notes].sort((a, b) => a.startSec - b.startSec);
    this.totalDuration = Math.max(0, totalDuration);
    if (this.startOffsetSec > this.totalDuration) {
      this.startOffsetSec = 0;
      this.callbacks.onTimeUpdate(0);
    }
    if (wasPlaying && preservePlayback && this.totalDuration > 0 && this.ctx) {
      const pos = Math.min(this.totalDuration, this.currentTime);
      this.clearTimers();
      this.stopAllVoices();
      this.startOffsetSec = pos;
      this.audioStartTime = this.ctx.currentTime;
      this.nextNoteIndex = this.findStartIndex(pos);
      this.startScheduler();
      this.startRaf();
    }
  }

  setLoop(loop: boolean): void {
    this.loop = loop;
  }

  setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.masterGain && this.ctx) {
      if (this.volume === 0) {
        this.masterGain.gain.cancelScheduledValues(this.ctx.currentTime);
        this.masterGain.gain.setValueAtTime(0, this.ctx.currentTime);
        this.stopAllVoices();
      } else {
        this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.015);
      }
    }
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  get currentTime(): number {
    if (!this.playing || !this.ctx) {
      return this.startOffsetSec;
    }
    return Math.min(this.totalDuration, this.startOffsetSec + (this.ctx.currentTime - this.audioStartTime));
  }

  play(): void {
    if (this.totalDuration <= 0) return;
    const ctx = this.ensureContext();
    if (this.startOffsetSec >= this.totalDuration) {
      this.startOffsetSec = 0;
    }

    this.playing = true;
    this.audioStartTime = ctx.currentTime;
    this.nextNoteIndex = this.findStartIndex(this.startOffsetSec);
    this.callbacks.onStateChange(true);

    this.startScheduler();
    this.startRaf();
  }

  pause(): void {
    if (!this.playing) return;
    this.startOffsetSec = this.currentTime;
    this.playing = false;
    this.clearTimers();
    this.stopAllVoices();
    this.callbacks.onStateChange(false);
    this.callbacks.onTimeUpdate(this.startOffsetSec);
  }

  stop(): void {
    this.playing = false;
    this.startOffsetSec = 0;
    this.nextNoteIndex = 0;
    this.clearTimers();
    this.stopAllVoices();
    this.callbacks.onStateChange(false);
    this.callbacks.onTimeUpdate(0);
  }

  seek(seconds: number): void {
    const clamped = Math.max(0, Math.min(this.totalDuration, seconds));
    const wasPlaying = this.playing;
    if (wasPlaying) {
      this.clearTimers();
      this.stopAllVoices();
    }
    this.startOffsetSec = clamped;
    this.callbacks.onTimeUpdate(clamped);
    if (wasPlaying) {
      const ctx = this.ensureContext();
      this.audioStartTime = ctx.currentTime;
      this.nextNoteIndex = this.findStartIndex(clamped);
      this.startScheduler();
      this.startRaf();
    }
  }

  dispose(): void {
    this.stop();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
      this.masterGain = null;
    }
  }

  private findStartIndex(sec: number): number {
    const threshold = sec - 0.01;
    let lo = 0;
    let hi = this.notes.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.notes[mid].startSec < threshold) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  private clearTimers(): void {
    if (this.schedulerId !== null) {
      window.clearInterval(this.schedulerId);
      this.schedulerId = null;
    }
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private stopAllVoices(): void {
    for (const node of this.activeNodes) {
      try {
        if ('stop' in node && typeof (node as OscillatorNode).stop === 'function') {
          (node as OscillatorNode).stop();
        }
        node.disconnect();
      } catch {
        // already stopped
      }
    }
    this.activeNodes.clear();
    this.recentTriggerMap.clear();
  }

  private startScheduler(): void {
    const scheduleAhead = 0.045;
    const tick = () => {
      if (!this.playing || !this.ctx) return;
      const elapsed = this.ctx.currentTime - this.audioStartTime;
      const playPos = this.startOffsetSec + elapsed;
      const lookaheadEnd = playPos + scheduleAhead;

      while (this.nextNoteIndex < this.notes.length) {
        const note = this.notes[this.nextNoteIndex];
        if (note.startSec > lookaheadEnd) break;

        const when = this.ctx.currentTime + Math.max(0, note.startSec - playPos);
        this.triggerNote(note, when);
        this.nextNoteIndex++;
      }

      if (playPos >= this.totalDuration + 0.05) {
        if (this.loop) {
          this.startOffsetSec = 0;
          this.audioStartTime = this.ctx.currentTime;
          this.nextNoteIndex = 0;
        } else {
          this.stop();
        }
      }
    };

    tick();
    // 240 Hz audio scheduler interval (~4.16ms) for crisp timing and instant live-mute response
    this.schedulerId = window.setInterval(tick, 4);
  }

  private startRaf(): void {
    const update = () => {
      if (!this.playing) return;
      this.callbacks.onTimeUpdate(this.currentTime);
      this.rafId = window.requestAnimationFrame(update);
    };
    this.rafId = window.requestAnimationFrame(update);
  }

  private triggerNote(note: MidiNote, when: number): void {
    if (note.muted || !this.ctx || !this.masterGain) return;
    if (this.activeNodes.size >= MAX_ACTIVE_VOICES) return;

    const dedupeKey = (note.channel << 8) | (note.pitch & 0x7f);
    const prevWhen = this.recentTriggerMap.get(dedupeKey);
    if (prevWhen !== undefined && when - prevWhen < 0.015) {
      return;
    }
    if (this.recentTriggerMap.size > 256) {
      for (const [k, t] of this.recentTriggerMap) {
        if (when - t >= 0.05) {
          this.recentTriggerMap.delete(k);
        }
      }
    }
    this.recentTriggerMap.set(dedupeKey, when);

    const vel = Math.max(0.05, Math.min(1, note.velocity / 127));

    if (note.channel === 9) {
      this.triggerDrum(note.pitch, vel, when);
      return;
    }

    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();

    // Subtle timbre differentiation by channel
    const waveforms: OscillatorType[] = ['triangle', 'sawtooth', 'sine', 'square'];
    osc.type = waveforms[note.channel % waveforms.length];
    osc.frequency.setValueAtTime(midiToFreq(note.pitch), when);

    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(osc.type === 'sawtooth' || osc.type === 'square' ? 1800 : 3200, when);

    const dur = Math.max(0.04, Math.min(4.0, note.durationSec));
    const peakGain = vel * 0.16;

    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.linearRampToValueAtTime(peakGain, when + 0.01);
    gain.gain.exponentialRampToValueAtTime(peakGain * 0.6, when + Math.min(0.12, dur * 0.5));
    gain.gain.exponentialRampToValueAtTime(0.0001, when + dur + 0.04);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.masterGain);

    this.activeNodes.add(osc);
    osc.onended = () => {
      this.activeNodes.delete(osc);
      osc.disconnect();
      filter.disconnect();
      gain.disconnect();
    };

    osc.start(when);
    osc.stop(when + dur + 0.06);
  }

  private triggerDrum(pitch: number, vel: number, when: number): void {
    if (!this.ctx || !this.masterGain) return;
    const ctx = this.ctx;

    if (pitch === 35 || pitch === 36) {
      // Kick drum
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(145, when);
      osc.frequency.exponentialRampToValueAtTime(42, when + 0.11);
      gain.gain.setValueAtTime(vel * 0.45, when);
      gain.gain.exponentialRampToValueAtTime(0.001, when + 0.18);
      osc.connect(gain);
      gain.connect(this.masterGain);
      this.activeNodes.add(osc);
      osc.onended = () => {
        this.activeNodes.delete(osc);
        osc.disconnect();
        gain.disconnect();
      };
      osc.start(when);
      osc.stop(when + 0.2);
    } else if (this.noiseBuffer) {
      // Snare / Hats / Perc
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const filter = ctx.createBiquadFilter();
      const gain = ctx.createGain();

      const isSnare = pitch === 38 || pitch === 40;
      const isOpenHat = pitch === 46 || pitch === 49 || pitch === 51;
      filter.type = isSnare ? 'bandpass' : 'highpass';
      filter.frequency.setValueAtTime(isSnare ? 1800 : 6500, when);

      const dur = isSnare ? 0.14 : isOpenHat ? 0.22 : 0.055;
      const level = isSnare ? vel * 0.28 : vel * 0.14;
      gain.gain.setValueAtTime(level, when);
      gain.gain.exponentialRampToValueAtTime(0.001, when + dur);

      src.connect(filter);
      filter.connect(gain);
      gain.connect(this.masterGain);
      this.activeNodes.add(src);
      src.onended = () => {
        this.activeNodes.delete(src);
        src.disconnect();
        filter.disconnect();
        gain.disconnect();
      };
      src.start(when);
      src.stop(when + dur + 0.02);
    }
  }
}
