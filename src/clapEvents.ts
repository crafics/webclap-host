/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */

/**
 * CLAP events as bytes (clap/events.h, wasm32 — little endian, pointers 4 bytes) — written once for the package: the host
 * writes them into a plugin's memory, the conformance run into its own bytes (they had a copy each).
 */

import type { ClapTransport } from './host.js';

/** clap_event_header.type */
export const CLAP_EVENT = { noteOn: 0, noteOff: 1, choke: 2, end: 3, expression: 4, paramValue: 5, paramMod: 6, transport: 9, midi: 10 } as const;
export const CLAP_CORE_SPACE = 0;
export const CLAP_EVENT_IS_LIVE = 1;

/** Which note an event is of: -1 is every one (a wildcard). */
export interface NoteAddress {
  noteId: number;
  port: number;
  channel: number;
  key: number;
}

/** clap_event_header — size, time, space, type, flags. */
export function writeHeader(d: DataView, at: number, size: number, time: number, type: number, flags = 0, space = CLAP_CORE_SPACE): void {
  d.setUint32(at, size, true);
  d.setUint32(at + 4, time, true);
  d.setUint16(at + 8, space, true);
  d.setUint16(at + 10, type, true);
  d.setUint32(at + 12, flags, true);
}

/** clap_event_note (40 bytes): on, off, choke, end. */
export function writeNote(d: DataView, at: number, time: number, type: number, n: NoteAddress, velocity: number, flags = 0): void {
  writeHeader(d, at, 40, time, type, flags);
  d.setInt32(at + 16, n.noteId, true);
  d.setInt16(at + 20, n.port, true);
  d.setInt16(at + 22, n.channel, true);
  d.setInt16(at + 24, n.key, true);
  d.setFloat64(at + 32, velocity, true);
}

/** clap_event_note_expression (40 bytes). */
export function writeExpression(d: DataView, at: number, time: number, n: NoteAddress, id: number, value: number, flags = 0): void {
  writeHeader(d, at, 40, time, CLAP_EVENT.expression, flags);
  d.setInt32(at + 16, id, true);
  d.setInt32(at + 20, n.noteId, true);
  d.setInt16(at + 24, n.port, true);
  d.setInt16(at + 26, n.channel, true);
  d.setInt16(at + 28, n.key, true);
  d.setFloat64(at + 32, value, true);
}

/** clap_event_param_value (48 bytes) — of no note (all -1) unless one is given; no cookie (this plugin gives none). */
export function writeParam(
  d: DataView,
  at: number,
  time: number,
  id: number,
  value: number,
  o: { flags?: number; space?: number; noteId?: number; port?: number; channel?: number; key?: number } = {},
): void {
  writeHeader(d, at, 48, time, CLAP_EVENT.paramValue, o.flags ?? 0, o.space ?? CLAP_CORE_SPACE);
  d.setUint32(at + 16, id, true);
  d.setUint32(at + 20, 0, true);
  d.setInt32(at + 24, o.noteId ?? -1, true);
  d.setInt16(at + 28, o.port ?? -1, true);
  d.setInt16(at + 30, o.channel ?? -1, true);
  d.setInt16(at + 32, o.key ?? -1, true);
  d.setFloat64(at + 40, value, true);
}

/** clap_event_transport (104 bytes) without its header — what follows it, as a host gives it to process. */
export function writeTransport(d: DataView, at: number, t: ClapTransport): void {
  d.setUint32(at + 16, t.flags, true);
  d.setBigInt64(at + 24, t.songPosBeats, true);
  d.setBigInt64(at + 32, t.songPosSeconds, true);
  d.setFloat64(at + 40, t.tempo, true);
  d.setFloat64(at + 48, t.tempoInc, true);
  d.setBigInt64(at + 56, t.loopStartBeats, true);
  d.setBigInt64(at + 64, t.loopEndBeats, true);
  d.setBigInt64(at + 72, t.loopStartSeconds, true);
  d.setBigInt64(at + 80, t.loopEndSeconds, true);
  d.setBigInt64(at + 88, t.barStart, true);
  d.setInt32(at + 96, t.barNumber, true);
  d.setUint16(at + 100, t.tsigNum, true);
  d.setUint16(at + 102, t.tsigDenom, true);
}

/** clap_event_midi (24 bytes). */
export function writeMidi(d: DataView, at: number, time: number, port: number, data: readonly [number, number, number], flags = 0): void {
  writeHeader(d, at, 24, time, CLAP_EVENT.midi, flags);
  d.setUint16(at + 16, port, true);
  for (let k = 0; k < 3; k++) d.setUint8(at + 18 + k, data[k]);
}
