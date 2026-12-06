/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */
import type { ClapEvent, ClapHost } from './host.js';

export interface OfflineRender {
  sampleRate: number;
  /** How long, in frames. */
  frames: number;
  /** Each event's `time` is its frame from the start (CLAP's time within a block, here over the whole render); at one
   *  frame, the order given is the order played — a note off before a note on, as written. */
  events?: ClapEvent[];
  /** An effect's input, per channel of its first port, `frames` long (none: silence). */
  inputs?: Float32Array[];
  /** The transport plays at this tempo from beat 0 (none: it stands). */
  bpm?: number;
  /** The blocks the plugin is given, at most (default 512). */
  block?: number;
}

/**
 * The plugin played offline (clap.render CLAP_RENDER_OFFLINE where it has it): activated at `sampleRate`, its events
 * on their frames, block after block — its output channels, `frames` long. A host that plays it in real time does the
 * same, so what comes out is what a host would hear.
 */
export function renderOffline(host: ClapHost, o: OfflineRender): Float32Array[] {
  const block = o.block ?? 512;
  if (!(o.frames >= 1)) throw new Error(`a render of ${o.frames} frames`);
  const events = (o.events ?? []).map((e, i) => ({ e, i }));
  for (const { e } of events) if (!(e.time >= 0 && e.time < o.frames)) throw new Error(`an event at frame ${e.time}, outside the render's 0..${o.frames - 1}`);
  // (stable: at one frame the order given)
  events.sort((a, b) => a.e.time - b.e.time || a.i - b.i);
  host.setRenderMode('offline');
  host.activate(o.sampleRate, block, o.bpm ?? 120);
  const out = Array.from({ length: host.audioOut }, () => new Float32Array(o.frames));
  let next = 0;
  for (let at = 0; at < o.frames; at += block) {
    const n = Math.min(block, o.frames - at);
    const these: ClapEvent[] = [];
    while (next < events.length && events[next].e.time < at + n) these.push({ ...events[next++].e, time: events[next - 1].e.time - at });
    if (o.bpm !== undefined) host.setTransport(true, o.bpm, (at / o.sampleRate) * (o.bpm / 60));
    host.render(out, at, n, these, o.inputs);
  }
  host.deactivate();
  host.setRenderMode('realtime');
  return out;
}
