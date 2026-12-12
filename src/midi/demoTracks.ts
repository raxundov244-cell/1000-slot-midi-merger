import { MidiEvent, MidiMetaEvent } from './types';
import { writeMidiFile } from './writer';

export interface DemoPreset {
  id: string;
  label: string;
  fileName: string;
  defaultChannel: 'original' | number;
  buildBytes: () => Uint8Array;
}

const PPQ = 480;

function tempoMeta(bpm: number): MidiMetaEvent {
  const mpqn = Math.round(60_000_000 / bpm);
  return {
    kind: 'meta',
    absTick: 0,
    metaType: 0x51,
    data: new Uint8Array([(mpqn >> 16) & 0xff, (mpqn >> 8) & 0xff, mpqn & 0xff]),
  };
}

function timeSigMeta(num: number, denomPow: number): MidiMetaEvent {
  return {
    kind: 'meta',
    absTick: 0,
    metaType: 0x58,
    data: new Uint8Array([num, denomPow, 24, 8]),
  };
}

function addNote(
  events: MidiEvent[],
  channel: number,
  pitch: number,
  velocity: number,
  startBeat: number,
  durBeats: number
): void {
  const startTick = Math.round(startBeat * PPQ);
  const endTick = Math.round((startBeat + durBeats) * PPQ);
  events.push({
    kind: 'channel',
    absTick: startTick,
    statusType: 0x90,
    channel,
    data1: pitch,
    data2: velocity,
  });
  events.push({
    kind: 'channel',
    absTick: endTick,
    statusType: 0x80,
    channel,
    data1: pitch,
    data2: 0,
  });
}

function programChange(channel: number, program: number): MidiEvent {
  return {
    kind: 'channel',
    absTick: 0,
    statusType: 0xc0,
    channel,
    data1: program,
  };
}

function buildDrumGroove(): Uint8Array {
  const events: MidiEvent[] = [tempoMeta(118), timeSigMeta(4, 2)];
  const ch = 9; // GM Drum Channel 10
  for (let bar = 0; bar < 4; bar++) {
    const base = bar * 4;
    // Kick on 1, 2.5, 3
    addNote(events, ch, 36, 108, base + 0, 0.25);
    addNote(events, ch, 36, 92, base + 1.5, 0.25);
    addNote(events, ch, 36, 104, base + 2, 0.25);
    if (bar === 3) {
      addNote(events, ch, 36, 86, base + 3.5, 0.25);
    }
    // Snare on 2 and 4
    addNote(events, ch, 38, 100, base + 1, 0.25);
    addNote(events, ch, 38, 105, base + 3, 0.25);
    // Closed hats on 8ths
    for (let step = 0; step < 8; step++) {
      const vel = step % 2 === 0 ? 84 : 58;
      addNote(events, ch, step === 7 && bar % 2 === 1 ? 46 : 42, vel, base + step * 0.5, 0.2);
    }
  }
  return writeMidiFile({ format: 1, ppq: PPQ, tracks: [{ name: 'Drum Groove', events }] });
}

function buildBassline(): Uint8Array {
  const events: MidiEvent[] = [tempoMeta(118), timeSigMeta(4, 2), programChange(1, 33)];
  const ch = 1; // Channel 2
  const roots = [45, 41, 48, 43]; // A2, F2, C3, G2
  roots.forEach((root, bar) => {
    const base = bar * 4;
    addNote(events, ch, root, 96, base + 0, 0.75);
    addNote(events, ch, root, 82, base + 1, 0.5);
    addNote(events, ch, root + 12, 88, base + 1.5, 0.5);
    addNote(events, ch, root, 94, base + 2, 0.75);
    addNote(events, ch, root + 7, 80, base + 3, 0.75);
  });
  return writeMidiFile({ format: 1, ppq: PPQ, tracks: [{ name: 'Fingered Bass', events }] });
}

function buildRhodesChords(): Uint8Array {
  const events: MidiEvent[] = [tempoMeta(118), timeSigMeta(4, 2), programChange(2, 4)];
  const ch = 2; // Channel 3
  const voicings = [
    [57, 60, 64, 67], // Am7
    [53, 57, 60, 64], // Fmaj7
    [60, 64, 67, 71], // Cmaj7
    [55, 59, 62, 67], // G6
  ];
  voicings.forEach((chord, bar) => {
    const base = bar * 4;
    chord.forEach((note, i) => {
      addNote(events, ch, note, 76 + (i === 3 ? 6 : 0), base + 0, 1.75);
      addNote(events, ch, note, 68, base + 2, 1.5);
    });
  });
  return writeMidiFile({ format: 1, ppq: PPQ, tracks: [{ name: 'Electric Piano Chords', events }] });
}

function buildLeadArp(): Uint8Array {
  const events: MidiEvent[] = [tempoMeta(118), timeSigMeta(4, 2), programChange(3, 81)];
  const ch = 3; // Channel 4
  const phrases = [
    [72, 76, 79, 84, 79, 76, 72, 74],
    [72, 77, 81, 84, 81, 77, 72, 76],
    [72, 76, 79, 83, 79, 76, 72, 74],
    [71, 74, 79, 83, 79, 74, 71, 67],
  ];
  phrases.forEach((notes, bar) => {
    const base = bar * 4;
    notes.forEach((pitch, idx) => {
      addNote(events, ch, pitch, 82 + (idx % 2 === 0 ? 10 : 0), base + idx * 0.5, 0.35);
    });
  });
  return writeMidiFile({ format: 1, ppq: PPQ, tracks: [{ name: 'Lead Arp', events }] });
}

function buildWarmPad(): Uint8Array {
  const events: MidiEvent[] = [tempoMeta(118), timeSigMeta(4, 2), programChange(4, 89)];
  const ch = 4; // Channel 5
  const pads = [
    [64, 69, 72],
    [65, 69, 72],
    [64, 67, 71],
    [62, 67, 71],
  ];
  pads.forEach((chord, bar) => {
    const base = bar * 4;
    chord.forEach((note) => {
      addNote(events, ch, note, 64, base, 3.85);
    });
  });
  return writeMidiFile({ format: 1, ppq: PPQ, tracks: [{ name: 'Warm Pad', events }] });
}

export const DEMO_PRESETS: DemoPreset[] = [
  {
    id: 'drums',
    label: 'Drum Groove (Ch 10)',
    fileName: '01_drum_groove_118bpm.mid',
    defaultChannel: 'original',
    buildBytes: buildDrumGroove,
  },
  {
    id: 'bass',
    label: 'Fingered Bass (Ch 2)',
    fileName: '02_fingered_bass.mid',
    defaultChannel: 'original',
    buildBytes: buildBassline,
  },
  {
    id: 'chords',
    label: 'Rhodes Chords (Ch 3)',
    fileName: '03_rhodes_chords.mid',
    defaultChannel: 'original',
    buildBytes: buildRhodesChords,
  },
  {
    id: 'arp',
    label: 'Synth Lead Arp (Ch 4)',
    fileName: '04_synth_lead_arp.mid',
    defaultChannel: 'original',
    buildBytes: buildLeadArp,
  },
  {
    id: 'pad',
    label: 'Warm Pad (Ch 5)',
    fileName: '05_warm_pad.mid',
    defaultChannel: 'original',
    buildBytes: buildWarmPad,
  },
];
