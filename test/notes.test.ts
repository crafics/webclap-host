// Notes between MIDI 1.0 and CLAP's note model, row by row as the
// reference wrapper translates them (free-audio/clap-wrapper src/detail/auv2/process.cpp), and the way back.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { bundleOf } from '../src/bundle.js';
import { ClapHost } from '../src/host.js';
import { BEND_RANGE, dialectOf, fromMidi, inDialect, NOTE_DIALECT, onPort, toMidi } from '../src/notes.js';

describe('MIDI 1.0 -> CLAP (clap-wrapper auv2 process.cpp)', () => {
  it('a note on and off are CLAP notes, velocity 0..1; a note on of velocity 0 is the off', () => {
    expect(fromMidi([0x93, 60, 127], 5)).toEqual({ time: 5, type: 'on', key: 60, channel: 3, velocity: 1 });
    expect(fromMidi([0x83, 60, 64])).toEqual({ time: 0, type: 'off', key: 60, channel: 3, velocity: 64 / 127 });
    // (a data byte is seven bits: from 128 on the message is broken, none — not a key 200 or a velocity of 1.6)
    expect(fromMidi([0x90, 200, 100])).toBeNull();
    expect(fromMidi([0x90, 60, 200])).toBeNull();
    expect(fromMidi([0x93, 60, 0])).toEqual({ time: 0, type: 'off', key: 60, channel: 3, velocity: 0 });
  });
  it('poly pressure is its key\'s PRESSURE, channel pressure the channel\'s (key -1)', () => {
    expect(fromMidi([0xa1, 62, 127])).toEqual({ time: 0, type: 'expression', expression: 'pressure', key: 62, channel: 1, value: 1 });
    expect(fromMidi([0xd1, 0])).toEqual({ time: 0, type: 'expression', expression: 'pressure', key: -1, channel: 1, value: 0 });
  });
  it('pitch bend is the channel\'s TUNING in semitones, ±2 at its ends', () => {
    const tuning = (lsb: number, msb: number) => (fromMidi([0xe0, lsb, msb]) as { value: number }).value;
    expect(tuning(0, 64)).toBe(0);
    expect(tuning(0, 0)).toBe(-BEND_RANGE);
    expect(tuning(127, 127)).toBeCloseTo(BEND_RANGE * (8191 / 8192), 12);
  });
  it('what CLAP has no event for stays MIDI: controllers, program, clock', () => {
    expect(fromMidi([0xb0, 74, 100])).toEqual({ time: 0, type: 'midi', data: [0xb0, 74, 100] });
    expect(fromMidi([0xc2, 5])).toEqual({ time: 0, type: 'midi', data: [0xc2, 5, 0] });
    expect(fromMidi([0xf8])).toEqual({ time: 0, type: 'midi', data: [0xf8, 0, 0] });
  });
  it("All Notes Off and All Sound Off are the channel's wildcard off and choke, and back", () => {
    expect(fromMidi([0xb4, 123, 0])).toEqual({ time: 0, type: 'off', key: -1, channel: 4, velocity: 0 });
    expect(fromMidi([0xb4, 120, 0])).toEqual({ time: 0, type: 'choke', key: -1, channel: 4 });
    for (const m of [[0xb4, 123, 0], [0xb4, 120, 0]]) expect(toMidi(fromMidi(m)!)).toEqual([m]);
  });
  it('no event of a SysEx, a running status or nothing', () => {
    expect(fromMidi([0xf0, 1, 0xf7])).toBeNull();
    expect(fromMidi([60, 100])).toBeNull();
    expect(fromMidi([])).toBeNull();
  });
});

describe('CLAP -> MIDI 1.0', () => {
  it('every MIDI 1.0 voice message there and back is itself', () => {
    const all: number[][] = [];
    for (const s of [0x80, 0x90, 0xa0]) for (const v of [0, 1, 64, 127]) all.push([s | 5, 61, v]);
    for (let b = 0; b < 16384; b += 37) all.push([0xe5, b & 0x7f, b >> 7]);
    all.push([0xe5, 127, 127], [0xd5, 99, 0], [0xb5, 7, 100]);
    for (const m of all) {
      // (a note on of velocity 0 is the off it means)
      const meant = m[0] === 0x95 && m[2] === 0 ? [0x85, 61, 0] : m;
      expect(toMidi(fromMidi(m)!)).toEqual([meant]);
    }
  });
  it('a CLAP note of velocity 0 stays a note, MIDI\'s least', () => {
    expect(toMidi({ time: 0, type: 'on', key: 60, velocity: 0 })).toEqual([[0x90, 60, 1]]);
  });
  it('a wildcard is MIDI\'s channel message, on every channel when the channel is one too; a choke is the sound off', () => {
    expect(toMidi({ time: 0, type: 'off', key: -1, channel: 2 })).toEqual([[0xb2, 123, 0]]);
    expect(toMidi({ time: 0, type: 'choke', key: -1, channel: 2 })).toEqual([[0xb2, 120, 0]]);
    expect(toMidi({ time: 0, type: 'choke', key: 40, channel: 2 })).toEqual([[0x82, 40, 0]]);
    expect(toMidi({ time: 0, type: 'off', key: -1, channel: -1 })).toEqual(Array.from({ length: 16 }, (_, c) => [0xb0 | c, 123, 0]));
  });
  it('none for what MIDI 1.0 has no message for: a note on of no key, one key\'s tuning, brightness', () => {
    expect(toMidi({ time: 0, type: 'on', key: -1 })).toEqual([]);
    expect(toMidi({ time: 0, type: 'expression', expression: 'tuning', key: 60, channel: 0, value: 1 })).toEqual([]);
    expect(toMidi({ time: 0, type: 'expression', expression: 'brightness', key: -1, channel: 0, value: 1 })).toEqual([]);
  });
});

describe('a note port\'s dialect (note-ports.h; NF2)', () => {
  it('the one it prefers, else CLAP\'s, else MIDI, else none', () => {
    expect(dialectOf({ supported: NOTE_DIALECT.clap | NOTE_DIALECT.midi, preferred: NOTE_DIALECT.clap })).toBe('clap');
    expect(dialectOf({ supported: NOTE_DIALECT.clap | NOTE_DIALECT.midi, preferred: NOTE_DIALECT.midi })).toBe('midi');
    expect(dialectOf({ supported: NOTE_DIALECT.clap | NOTE_DIALECT.midi2, preferred: NOTE_DIALECT.midi2 })).toBe('clap');
    expect(dialectOf({ supported: NOTE_DIALECT.midi | NOTE_DIALECT.midiMpe, preferred: NOTE_DIALECT.midiMpe })).toBe('midi');
    // (a preferred it does not support is no preference)
    expect(dialectOf({ supported: NOTE_DIALECT.midi, preferred: NOTE_DIALECT.clap })).toBe('midi');
    expect(dialectOf({ supported: NOTE_DIALECT.clap, preferred: NOTE_DIALECT.clap })).toBe('clap');
    expect(dialectOf({ supported: NOTE_DIALECT.midi2, preferred: NOTE_DIALECT.midi2 })).toBeNull();
  });
  it('each event once, in the dialect: notes as MIDI, MIDI as CLAP notes, controllers MIDI in both', () => {
    const midi = [{ time: 1, type: 'midi' as const, data: [0x90, 60, 100] as [number, number, number] }, { time: 2, type: 'midi' as const, data: [0xb0, 1, 9] as [number, number, number] }];
    expect(inDialect(midi, 'clap')).toEqual([{ time: 1, type: 'on', key: 60, channel: 0, velocity: 100 / 127 }, midi[1]]);
    expect(inDialect(inDialect(midi, 'clap'), 'midi')).toEqual(midi);
  });
});

// a plugin of CLAP's note dialect alone hears MIDI only translated (measured: untranslated, it stays silent)
describe('a plugin of CLAP\'s note dialect alone (clack polysynth, MIT/Apache)', () => {
  const play = (events: Parameters<ClapHost['process']>[0]) => {
    const h = ClapHost.of(new WebAssembly.Module(readFileSync(path.join(import.meta.dirname, 'plugins/clack/clack_plugin_polysynth.wasm'))));
    h.activate(48000, 128, 120);
    let peak = 0;
    for (let b = 0; b < 100; b++) for (const ch of h.process(b === 1 ? events : [])) for (const v of ch) peak = Math.max(peak, Math.abs(v));
    return peak;
  };
  const on = [{ time: 0, type: 'midi' as const, data: [0x90, 60, 100] as [number, number, number] }];
  it('is silent with the MIDI as it is, and sounds with it in its dialect', () => {
    expect(play(on)).toBe(0);
    expect(play(inDialect(on, 'clap'))).toBeGreaterThan(0.05);
  });
  it('declares its one note port of CLAP\'s dialect, which the host reads', () => {
    const h = ClapHost.of(new WebAssembly.Module(readFileSync(path.join(import.meta.dirname, 'plugins/clack/clack_plugin_polysynth.wasm'))));
    expect(h.notePorts).toEqual([{ supported: NOTE_DIALECT.clap, preferred: NOTE_DIALECT.clap, name: expect.any(String) }]);
  });
  it('reads each note output port with its name: a note effect of two parts on two channels, a port each', async () => {
    const { module } = await bundleOf(new Uint8Array(readFileSync(path.join(import.meta.dirname, 'plugins/faustwave/two-parts.wclap.tar.gz'))));
    const h = ClapHost.of(new WebAssembly.Module(module));
    expect(h.noteOutPorts.map((p) => p.name)).toEqual(['notes out ch 1', 'notes out ch 2']);
  });
  it('takes a note expression as the host writes it', () => {
    expect(play([...inDialect(on, 'clap'), { time: 3, type: 'expression', expression: 'tuning', key: -1, channel: 0, value: 1 }])).toBeGreaterThan(0.05);
  });
});

describe('a branch\'s notes (onPort): of its port, and those for every port', () => {
  it('keeps its port\'s and the wildcard\'s (events.h: port_index -1) — an off for every note reaches each branch', () => {
    const sent = [
      { time: 0, type: 'on' as const, key: 60, port: 0 },
      { time: 1, type: 'on' as const, key: 62, port: 1 },
      { time: 2, type: 'off' as const, key: -1, port: -1 },
    ];
    expect(onPort(sent, 1).map((n) => n.time)).toEqual([1, 2]);
    expect(onPort(sent, 0).map((n) => n.time)).toEqual([0, 2]);
  });
});
