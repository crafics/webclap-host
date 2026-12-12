/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */

/**
 * Notes between MIDI 1.0 and CLAP's note model (clap/events.h, ext/note-ports.h, CLAP 1.2) — the one translation a host
 * needs at its edges: a MIDI device or file on one side, a plugin's note port on the other.
 *
 * MIDI → CLAP follows the reference wrapper (free-audio/clap-wrapper, src/detail/auv2/process.cpp, main 2026-11):
 * a note on and off become CLAP notes (a note on of velocity 0 is the off — events.h: in CLAP "a NOTE_ON with a velocity
 * of 0 is valid and should not be interpreted as a NOTE_OFF"); poly pressure becomes the PRESSURE expression of its key,
 * channel pressure and pitch bend the PRESSURE and TUNING expressions of the whole channel (key -1); All Notes Off and
 * All Sound Off the channel's wildcard off and choke. What CLAP has no event for — every other control change, program
 * change, the clock, start and stop — stays MIDI (events.h: CLAP_EVENT_MIDI).
 *
 * CLAP → MIDI is the way back; where MIDI 1.0 has no message for a CLAP event it says so (an empty list) instead of
 * inventing one: a choke and a wildcard become MIDI's own channel messages (All Sound Off, All Notes Off), a tuning of
 * one key or an expression MIDI 1.0 lacks has none.
 */
import type { ClapEvent } from './host.js';

/** clap_note_expression (events.h). */
export const NOTE_EXPRESSION = { volume: 0, pan: 1, tuning: 2, vibrato: 3, expression: 4, brightness: 5, pressure: 6 } as const;
export type NoteExpression = keyof typeof NOTE_EXPRESSION;

/** clap_note_dialect (ext/note-ports.h). */
export const NOTE_DIALECT = { clap: 1 << 0, midi: 1 << 1, midiMpe: 1 << 2, midi2: 1 << 3 } as const;

/** The pitch bend's reach in semitones either way — CLAP names none; the reference wrapper's, MIDI 1.0's default. */
export const BEND_RANGE = 2;

type Bytes = [number, number, number];
const byte7 = (v: number) => Math.min(127, Math.max(0, Math.round(v * 127)));

/** A MIDI 1.0 message (one to three bytes; a running status is not one) as a CLAP event; null: none (SysEx, an empty
 *  or broken message). */
export function fromMidi(data: ArrayLike<number>, time = 0): ClapEvent | null {
  if (data.length < 1 || data.length > 3) return null;
  const status = data[0];
  if (status < 0x80 || status === 0xf0 || status === 0xf7) return null;
  const d1 = data[1] ?? 0, d2 = data[2] ?? 0;
  // (a data byte is seven bits — MIDI 1.0: one from 128 on is no data byte, the message broken)
  if (d1 > 127 || d2 > 127) return null;
  const channel = status & 0x0f;
  switch (status & 0xf0) {
    case 0x90:
      return d2 > 0 ? { time, type: 'on', key: d1, channel, velocity: d2 / 127 } : { time, type: 'off', key: d1, channel, velocity: 0 };
    case 0x80:
      return { time, type: 'off', key: d1, channel, velocity: d2 / 127 };
    case 0xa0:
      return { time, type: 'expression', expression: 'pressure', key: d1, channel, value: d2 / 127 };
    case 0xd0:
      return { time, type: 'expression', expression: 'pressure', key: -1, channel, value: d1 / 127 };
    case 0xe0:
      return { time, type: 'expression', expression: 'tuning', key: -1, channel, value: ((((d2 << 7) | d1) - 8192) / 8192) * BEND_RANGE };
    // All Notes Off and All Sound Off are notes in CLAP: the channel's wildcard off and choke (events.h, key -1) — the
    // way back of toMidi's, so a port of CLAP's dialect alone hears a panic
    case 0xb0:
      if (d1 === 123) return { time, type: 'off', key: -1, channel, velocity: 0 };
      if (d1 === 120) return { time, type: 'choke', key: -1, channel };
      return { time, type: 'midi', data: [status, d1, d2] };
    default:
      return { time, type: 'midi', data: [status, d1, d2] };
  }
}

/** A CLAP event as MIDI 1.0 — the messages it takes (a wildcard channel: one for each of the 16; none where MIDI 1.0
 *  has no message for it). */
export function toMidi(e: ClapEvent): Bytes[] {
  if (e.type === 'midi') return [[e.data[0], e.data[1], e.data[2]]];
  if (e.type !== 'on' && e.type !== 'off' && e.type !== 'choke' && e.type !== 'expression') return [];
  const channels = (e.channel ?? 0) < 0 ? Array.from({ length: 16 }, (_, c) => c) : [e.channel ?? 0];
  // (an expression's key unset: every one, as the host writes it)
  const key = e.key ?? -1;
  const one = (c: number): Bytes | null => {
    switch (e.type) {
      // (a CLAP note of velocity 0 is a note — MIDI's least one keeps it one)
      case 'on':
        return key < 0 ? null : [0x90 | c, key, Math.max(1, byte7(e.velocity ?? 0))];
      case 'off':
        return key < 0 ? [0xb0 | c, 123, 0] : [0x80 | c, key, byte7(e.velocity ?? 0)];
      // (MIDI has no choke: the sound off — All Sound Off for a channel, a key's note off for a key)
      case 'choke':
        return key < 0 ? [0xb0 | c, 120, 0] : [0x80 | c, key, 0];
      case 'expression':
        if (e.expression === 'pressure') return key < 0 ? [0xd0 | c, byte7(e.value), 0] : [0xa0 | c, key, byte7(e.value)];
        if (e.expression === 'tuning' && key < 0) {
          const bend = Math.min(16383, Math.max(0, Math.round((e.value / BEND_RANGE) * 8192 + 8192)));
          return [0xe0 | c, bend & 0x7f, bend >> 7];
        }
        return null;
    }
  };
  return channels.map(one).filter((m): m is Bytes => m !== null);
}

/** A note port as it declares itself (clap_note_port_info). */
/** A note port as the plugin says it (clap_note_port_info): its dialects, the one it prefers, its name. */
export interface NotePort {
  supported: number;
  preferred: number;
  name: string;
}

/** The dialect a host sends a note port: the one it prefers, where that is CLAP's or MIDI's — a port may name a dialect
 *  among its supported it does not play (Simple Sine, openDAW Commons: CLAP and MIDI, silent with MIDI; measured
 *  27.11.) —, else CLAP's ("the preferred way", events.h), else MIDI; null: neither. */
export function dialectOf(port: Pick<NotePort, 'supported' | 'preferred'>): 'midi' | 'clap' | null {
  const preferred = port.preferred & port.supported;
  if (preferred === NOTE_DIALECT.clap) return 'clap';
  if (preferred === NOTE_DIALECT.midi) return 'midi';
  return port.supported & NOTE_DIALECT.clap ? 'clap' : port.supported & NOTE_DIALECT.midi ? 'midi' : null;
}

/** Events as a port of that dialect takes them — each once, never both ways (events.h): in MIDI every note and
 *  expression as its MIDI message; in CLAP's every MIDI message that has a CLAP event as that, the rest (controllers,
 *  program, clock) as MIDI, which CLAP keeps for them. */
/** The notes of a plugin's note output port `port` — with those for every port (events.h: a port_index of -1, a
 *  wildcard: a note off or choke that ends every note it began). */
export function onPort<N extends { port?: number }>(notes: readonly N[], port: number): N[] {
  return notes.filter((n) => n.port === port || (n.port ?? -1) < 0);
}

export function inDialect(events: readonly ClapEvent[], dialect: 'midi' | 'clap'): ClapEvent[] {
  const out: ClapEvent[] = [];
  for (const e of events) {
    if (dialect === 'midi' && (e.type === 'on' || e.type === 'off' || e.type === 'choke' || e.type === 'expression'))
      for (const data of toMidi(e)) out.push({ time: e.time, type: 'midi', data });
    else if (dialect === 'clap' && e.type === 'midi') {
      const c = fromMidi(e.data, e.time);
      if (c) out.push(c);
    } else out.push(e);
  }
  return out;
}
