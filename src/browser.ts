/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */
import type { ClapEvent } from './host.js';
import { pagePath } from './page.js';
import type { WorkletLoaded, WorkletMessage, WorkletReply } from './workletMessages.js';

/**
 * A host in a browser page, around the worklet: a plugin unpacked at a URL (its `module.wasm`, its `plugin.json`, its
 * page — as `faustwave build host` puts it beside a host's page) loaded into the audio thread, its page shown in a
 * frame, its controls set by their addresses, the transport given and followed. What every host page does the same;
 * what a host is for — what it plays, what it shows around the plugin — is its own.
 */

/** What a plugin's package says of one control (plugin.json). */
interface Control {
  id: number;
  address: string;
  init: number;
  hidden?: boolean;
}

/** A plugin of the host: the first, or the instrument one of its note output ports feeds. */
export interface HostedPlugin {
  /** Its key in the worklet's chain (workletMessages.ts). */
  key: number;
  name: string;
  /** Where its files are. */
  base: URL;
  /** Its plugin.json. */
  about: Record<string, unknown> & { params?: Control[] };
  /** Its page's size (clap.gui get_size) and path under `base` — null: it has none. */
  page: { path: string; width: number; height: number } | null;
}

/** A phrase to play: its tempo and length in beats, its notes — each its beat, key, length in beats and velocity (0.8
 *  unless given) —, and the controls it sets, by their addresses (a plugin's demo, as its package's page.json holds it).
 *  Without notes: a plugin that plays itself in time with its host (a sequencer) — its controls set, the transport run. */
export interface Phrase {
  bpm: number;
  beats: number;
  notes?: [at: number, key: number, beats: number, velocity?: number][];
  values?: Record<string, number>;
}

/** A phrase's notes as what is sent, by beat: each note's on and its off — the off after its on however short the note
 *  (and before the phrase's end: a note again in the next round is off first), at one beat an off before an on. A note
 *  that begins outside the phrase is none of it. Throws for a phrase that is no beats long: it would never end. */
export function phraseEvents(phrase: Phrase): { t: number; on: boolean; key: number; velocity: number }[] {
  if (!Number.isFinite(phrase.beats) || phrase.beats <= 0) throw new Error(`a phrase is some beats long — not ${String(phrase.beats)}`);
  return (phrase.notes ?? [])
    .filter(([at]) => at >= 0 && at < phrase.beats)
    .flatMap(([at, key, beats, velocity = 0.8]) => [
      { t: at, on: true, key, velocity },
      { t: Math.max(at + 1e-6, Math.min(at + beats, phrase.beats) - 0.01), on: false, key, velocity },
    ])
    .sort((a, b) => a.t - b.t || Number(a.on) - Number(b.on));
}

export interface BrowserHost {
  /** The worklet's node: its output sounds (it is connected to the context's destination); a source connected to its
   *  input is what an effect plays. */
  node: AudioWorkletNode;
  /** What the first plugin takes: notes (clap.note-ports), and channels of sound (clap.audio-ports; 0: none). */
  takes: { notes: boolean; sound: number };
  /** The first plugin, then the instruments in the order it names them. */
  plugins: HostedPlugin[];
  /** Events for one of the plugins (the first, when none is given): for the next block, or — `at`, seconds on the
   *  context's clock — on the frame of that time. */
  events(events: ClapEvent[], plugin?: HostedPlugin, at?: number): void;
  /** Controls set by their addresses (a control a plugin's voices and its effect both use is two params at one
   *  address: both are set). `fromStart`: every other control back where it stands at first. */
  set(values: Record<string, number>, o?: { plugin?: HostedPlugin; fromStart?: boolean }): void;
  /** Playing (a play begins at beat 0) or standing, at `bpm`; a tempo changed while it plays goes on from its beat. */
  transport(playing: boolean, bpm: number): void;
  /** The beat it is at, followed by the context's time — null: it stands. */
  beat(): number | null;
  /** A phrase played by the first plugin: every control from where it stands at first, the phrase's over that; the
   *  transport at the phrase's tempo times `rate`; each note sent as its beat comes (the worklet plays an event on its
   *  next block). Round and round while `loop()` says so (asked at each end) — else once, then `ended`. A tempo
   *  changed while it plays: `transport(true, bpm)`. `voice`: the notes go to it instead of the plugin — what sounds them
   *  for an effect, into the node's input. `keep`: the controls stay as they stand (the player's own layout and sound),
   *  only the phrase's own are set — a pattern played on the instrument as it is, where a demo brings its own. */
  play(phrase: Phrase, o?: { rate?: number; loop?: () => boolean; ended?: () => void; keep?: boolean; voice?: (note: { on: boolean; key: number; velocity: number }) => void }): void;
  /** What plays stops: the notes sounding ended, the transport standing. */
  stop(): void;
  /** The notes of the MIDI inputs (a keyboard, pads) played by the first plugin, as they come — the browser asks the
   *  player's leave (rejects when it gives none). `inputs`: the devices' names, at first and whenever one comes or
   *  goes. Resolves to what ends the listening. */
  midi(inputs: (names: string[]) => void): Promise<() => void>;
  /** A plugin's page in `frame`, at the size the plugin gives, the whole frame scaled into `room` (a frame positioned
   *  at the room's centre: `position: absolute; left: 50%; top: 50%; transform-origin: 0 0`). The page's messages
   *  reach the plugin, the plugin's its page. */
  show(frame: HTMLIFrameElement, room: HTMLElement, plugin?: HostedPlugin): void;
  /** What a plugin tells its page, heard by the host too (the same bytes, before its frame gets them) — a host that
   *  shows what the plugin does without showing its page: a level, a light, a world that follows the sound. */
  heard(cb: (bytes: ArrayBuffer, plugin: HostedPlugin) => void): void;
  /** What its page would tell a plugin, told by the host (to ask how it stands, as its page does every picture). */
  tell(bytes: Uint8Array, plugin?: HostedPlugin): void;
}

const json = async (url: URL): Promise<Record<string, unknown>> => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url.pathname}: ${r.status}`);
  return (await r.json()) as Record<string, unknown>;
};
const bytes = async (url: URL): Promise<Uint8Array<ArrayBuffer>> => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url.pathname}: ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
};

/**
 * `plugin`: the folder of the plugin it hosts. `instruments`: the folder of the instruments it names (a note effect of
 * parts — a sequencer's tracks: its plugin.json's `instruments`, a note output port and a slug each), each in a folder
 * of its slug; what they play, together, sounds. `stopped`: a plugin failed while playing — the chain is gone. Rejects
 * when the chain cannot be loaded.
 */
export async function openHost(o: {
  context: AudioContext;
  /** This package's worklet.js. */
  worklet: string | URL;
  plugin: string | URL;
  instruments?: string | URL;
  stopped?: (name: string, error: string) => void;
  /** A plugin's page has asked for another size (its `page` says it now) and its frame has taken it. */
  resized?: (plugin: HostedPlugin) => void;
}): Promise<BrowserHost> {
  const ctx = o.context;
  const folder = (u: string | URL): URL => new URL(String(u).replace(/\/?$/, '/'), location.href);
  const first = folder(o.plugin);
  const [module, about] = await Promise.all([bytes(new URL('module.wasm', first)), json(new URL('plugin.json', first)), ctx.audioWorklet.addModule(o.worklet)]);
  const named = o.instruments ? ((about.instruments as { port: number; slug: string }[] | undefined) ?? []) : [];
  const bases = [first, ...named.map((i) => new URL(`${i.slug}/`, folder(o.instruments!)))];
  const [modules, abouts] = await Promise.all([
    Promise.all(bases.slice(1).map((b) => bytes(new URL('module.wasm', b)))).then((m) => [module, ...m]),
    Promise.all(bases.slice(1).map((b) => json(new URL('plugin.json', b)))).then((a) => [about, ...a]),
  ]);
  const node = new AudioWorkletNode(ctx, 'webclap-host', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
  node.connect(ctx.destination);
  const send = (m: WorkletMessage, transfer: Transferable[] = []): void => node.port.postMessage(m, transfer);

  /** The frame each plugin's page is shown in, by the plugin's key. */
  const frames = new Map<number, HTMLIFrameElement>();
  /** A page shown: its plugin, and its frame fitted into its room again (by the plugin's key). */
  const shown = new Map<number, { plugin: HostedPlugin; fit: () => void }>();
  let hears: ((bytes: ArrayBuffer, key: number) => void) | null = null;
  /** The plugins loaded (none before they are). */
  let known: HostedPlugin[] = [];
  const loaded = await new Promise<WorkletLoaded>((resolve, reject) => {
    node.port.onmessage = (e: MessageEvent<WorkletReply>) => {
      const d = e.data;
      if (d.type === 'loaded') resolve(d);
      else if (d.type === 'failed') reject(new Error(d.error));
      // what a plugin sends its page: to its frame, on this origin only (none shown: nobody to tell)
      else if (d.type === 'toPage') {
        hears?.(d.bytes, d.key);
        // (copied to the frame, not handed over: who hears it keeps it)
        frames.get(d.key)?.contentWindow?.postMessage(d.bytes, location.origin);
      }
      // a page asks for its size once drawn (gui.h request_resize): its frame takes it, fitted into its room again
      else if (d.type === 'resize') {
        const plugin = known.find((p) => p.key === d.key);
        if (plugin?.page) {
          Object.assign(plugin.page, { width: d.width, height: d.height });
          // (shown: fitted again and said; not yet: the size it is shown in)
          const s = shown.get(d.key);
          if (s) {
            s.fit();
            o.resized?.(plugin);
          }
        }
      }
      else if (d.type === 'stopped') o.stopped?.(d.name, d.error);
    };
    send({ type: 'load', id: 1, module: modules[0], ...(named.length ? { branches: named.map((i, n) => ({ port: i.port, plugins: [{ module: modules[n + 1] }] })) } : {}) });
  });
  const hosted = (n: number, key: number, name: string, page: WorkletLoaded['page']): HostedPlugin => {
    const path = page ? pagePath(page.uri) : null;
    return { key, name, base: bases[n], about: abouts[n], page: page && path ? { path, width: page.width, height: page.height } : null };
  };
  const plugins = [
    hosted(0, loaded.key, loaded.name, loaded.page),
    ...named.map((i, n) => {
      const it = loaded.after.find((a) => a.port === i.port);
      if (!it) throw new Error(`no plugin plays the note port ${i.port}`);
      return hosted(n + 1, it.key, it.name, it.page);
    }),
  ];
  known = plugins;
  // a page's messages (bytes, from a frame shown here alone) to its plugin
  addEventListener('message', (e) => {
    if (e.origin !== location.origin || !(e.data instanceof ArrayBuffer)) return;
    for (const [key, frame] of frames) if (e.source === frame.contentWindow) send({ type: 'fromPage', bytes: e.data, key }, [e.data]);
  });

  let clock: { at: number; beat: number; bpm: number } | null = null;
  const beat = (): number | null => (clock ? clock.beat + ((ctx.currentTime - clock.at) * clock.bpm) / 60 : null);
  const transport = (playing: boolean, bpm: number): void => {
    // (what the worklet would refuse — said here, before the clock here and the plugin's part ways)
    if (!Number.isFinite(bpm) || bpm <= 0) throw new Error(`a tempo above 0 bpm — not ${String(bpm)}`);
    send({ type: 'transport', playing, bpm });
    clock = playing ? { at: ctx.currentTime, beat: beat() ?? 0, bpm } : null;
  };
  const set: BrowserHost['set'] = (values, { plugin = plugins[0], fromStart = false } = {}) => {
    const to = new Map<number, number>();
    const controls = plugin.about.params ?? [];
    if (fromStart) for (const c of controls) if (!c.hidden) to.set(c.id, c.init);
    for (const c of controls) if (c.address in values) to.set(c.id, values[c.address]);
    if (to.size) send({ type: 'events', events: [...to].map(([id, value]) => ({ time: 0, type: 'param', id, value })), key: plugin.key });
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  let sounding = new Set<number>();
  /** The phrase playing ends: no note of it comes, those sounding are let go. */
  const rest = (): void => {
    clearInterval(timer);
    timer = undefined;
    for (const key of sounding) note(false, key, 0);
    sounding = new Set();
  };
  const stop = (): void => {
    rest();
    if (clock) transport(false, clock.bpm);
  };
  let voiced: ((note: { on: boolean; key: number; velocity: number }) => void) | undefined;
  const note = (on: boolean, key: number, velocity: number): void => (voiced ? voiced({ on, key, velocity }) : send({ type: 'events', events: [{ time: 0, type: on ? 'on' : 'off', key, velocity }], key: plugins[0].key }));
  const play: BrowserHost['play'] = (phrase, { rate = 1, loop = () => true, ended, keep = false, voice } = {}) => {
    // (a phrase that cannot play is refused before anything changes)
    const events = phraseEvents(phrase);
    if (!Number.isFinite(phrase.bpm * rate) || phrase.bpm * rate <= 0) throw new Error(`a tempo above 0 bpm — not ${String(phrase.bpm)} × ${String(rate)}`);
    stop();
    voiced = voice;
    set(phrase.values ?? {}, { fromStart: !keep });
    transport(true, phrase.bpm * rate);
    let next = 0, round = 0;
    timer = setInterval(() => {
      const now = beat()!;
      for (;;) {
        const e = events[next];
        if (!e || round * phrase.beats + e.t > now) {
          if (now < (round + 1) * phrase.beats) break;
          // the phrase's end — with notes or without (a sequencer's): round again, or once only and it ends
          for (const key of sounding) note(false, key, 0);
          sounding = new Set();
          next = 0;
          round++;
          if (loop()) continue;
          stop();
          ended?.();
          break;
        }
        // (a note long past — the tab was hidden — is skipped; its end still sent)
        const late = now - (round * phrase.beats + e.t) > 0.25;
        if (e.on ? !late : sounding.has(e.key)) {
          if (e.on) sounding.add(e.key);
          else sounding.delete(e.key);
          note(e.on, e.key, e.velocity);
        }
        next++;
      }
    }, 10);
  };
  const midi: BrowserHost['midi'] = async (inputs) => {
    const access = await navigator.requestMIDIAccess();
    const heard = ({ data }: MIDIMessageEvent): void => {
      if (!data) return;
      const [status, key, velocity = 0] = data, kind = status & 0xf0;
      if (kind === 0x90 || kind === 0x80) send({ type: 'events', events: [{ time: 0, type: kind === 0x90 && velocity > 0 ? 'on' : 'off', key, velocity: velocity / 127 }], key: plugins[0].key });
    };
    const listen = (): void => inputs([...access.inputs.values()].map((i) => ((i.onmidimessage = heard), i.name ?? 'a MIDI input')));
    access.onstatechange = listen;
    listen();
    return () => {
      access.onstatechange = null;
      for (const i of access.inputs.values()) i.onmidimessage = null;
    };
  };
  return {
    node,
    takes: { notes: loaded.notes, sound: loaded.audioIn },
    plugins,
    beat,
    events: (events, plugin = plugins[0], at) => send({ type: 'events', events, key: plugin.key, ...(at === undefined ? {} : { at }) }),
    set,
    // (stood while a phrase plays: the phrase ends with it — its notes let go, none to come)
    transport: (playing, bpm) => {
      if (!playing) rest();
      transport(playing, bpm);
    },
    play,
    stop,
    midi,
    heard(cb) {
      hears = (bytes, key) => {
        const p = plugins.find((x) => x.key === key);
        if (p) cb(bytes, p);
      };
    },
    tell: (bytes, plugin = plugins[0]) => {
      const b = bytes.slice().buffer;
      send({ type: 'fromPage', bytes: b, key: plugin.key }, [b]);
    },
    show(frame, room, plugin = plugins[0]) {
      if (!plugin.page) throw new Error(`${plugin.name} has no page`);
      const page = plugin.page, { path } = page;
      const fit = (): void => {
        const { width, height } = page;
        frame.style.width = `${width}px`;
        frame.style.height = `${height}px`;
        const r = room.getBoundingClientRect();
        // (a room not shown has no size: left as it is until it has one)
        if (r.width && r.height) frame.style.transform = `scale(${Math.min(r.width / width, r.height / height)}) translate(-50%, -50%)`;
      };
      new ResizeObserver(fit).observe(room);
      fit();
      frames.set(plugin.key, frame);
      shown.set(plugin.key, { plugin, fit });
      frame.src = new URL(path, plugin.base).href;
    },
  };
}
