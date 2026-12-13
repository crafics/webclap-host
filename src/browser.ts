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

export interface BrowserHost {
  node: AudioWorkletNode;
  /** The first plugin, then the instruments in the order it names them. */
  plugins: HostedPlugin[];
  /** Events for the next block, for one of the plugins (the first, when none is given). */
  events(events: ClapEvent[], plugin?: HostedPlugin): void;
  /** Controls set by their addresses (a control a plugin's voices and its effect both use is two params at one
   *  address: both are set). `fromStart`: every other control back where it stands at first. */
  set(values: Record<string, number>, o?: { plugin?: HostedPlugin; fromStart?: boolean }): void;
  /** Playing (a play begins at beat 0) or standing, at `bpm`; a tempo changed while it plays goes on from its beat. */
  transport(playing: boolean, bpm: number): void;
  /** The beat it is at, followed by the context's time — null: it stands. */
  beat(): number | null;
  /** A plugin's page in `frame`, at the size the plugin gives, the whole frame scaled into `room` (a frame positioned
   *  at the room's centre: `position: absolute; left: 50%; top: 50%; transform-origin: 0 0`). The page's messages
   *  reach the plugin, the plugin's its page. */
  show(frame: HTMLIFrameElement, room: HTMLElement, plugin?: HostedPlugin): void;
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
  const loaded = await new Promise<WorkletLoaded>((resolve, reject) => {
    node.port.onmessage = (e: MessageEvent<WorkletReply>) => {
      const d = e.data;
      if (d.type === 'loaded') resolve(d);
      else if (d.type === 'failed') reject(new Error(d.error));
      // what a plugin sends its page: to its frame, on this origin only (none shown: nobody to tell)
      else if (d.type === 'toPage') frames.get(d.key)?.contentWindow?.postMessage(d.bytes, location.origin, [d.bytes]);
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
  // a page's messages (bytes, from a frame shown here alone) to its plugin
  addEventListener('message', (e) => {
    if (e.origin !== location.origin || !(e.data instanceof ArrayBuffer)) return;
    for (const [key, frame] of frames) if (e.source === frame.contentWindow) send({ type: 'fromPage', bytes: e.data, key }, [e.data]);
  });

  let clock: { at: number; beat: number; bpm: number } | null = null;
  const beat = (): number | null => (clock ? clock.beat + ((ctx.currentTime - clock.at) * clock.bpm) / 60 : null);
  return {
    node,
    plugins,
    beat,
    events: (events, plugin = plugins[0]) => send({ type: 'events', events, key: plugin.key }),
    set(values, { plugin = plugins[0], fromStart = false } = {}) {
      const to = new Map<number, number>();
      const controls = plugin.about.params ?? [];
      if (fromStart) for (const c of controls) if (!c.hidden) to.set(c.id, c.init);
      for (const c of controls) if (c.address in values) to.set(c.id, values[c.address]);
      if (to.size) send({ type: 'events', events: [...to].map(([id, value]) => ({ time: 0, type: 'param', id, value })), key: plugin.key });
    },
    transport(playing, bpm) {
      send({ type: 'transport', playing, bpm });
      clock = playing ? { at: ctx.currentTime, beat: beat() ?? 0, bpm } : null;
    },
    show(frame, room, plugin = plugins[0]) {
      if (!plugin.page) throw new Error(`${plugin.name} has no page`);
      const { path, width, height } = plugin.page;
      frame.style.width = `${width}px`;
      frame.style.height = `${height}px`;
      const fit = (): void => {
        const r = room.getBoundingClientRect();
        // (a room not shown has no size: left as it is until it has one)
        if (r.width && r.height) frame.style.transform = `scale(${Math.min(r.width / width, r.height / height)}) translate(-50%, -50%)`;
      };
      new ResizeObserver(fit).observe(room);
      fit();
      frames.set(plugin.key, frame);
      frame.src = new URL(path, plugin.base).href;
    },
  };
}
