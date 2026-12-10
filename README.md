# webclap-host

A host for [WebCLAP](https://github.com/WebCLAP) plugins (WCLAP): it loads any `.wclap` — a WebAssembly module
that speaks [CLAP](https://cleveraudio.org) — and plays it, as the CLAP headers and the WebCLAP README describe it.
No dependencies; it runs in a browser, in an AudioWorklet and in Node.

**Hear one: [faustwave.io/webclap](https://faustwave.io/webclap)** — a Faust patch made a plugin in the browser
([faustwasm-webclap](https://github.com/crafics/faustwasm-webclap)) and played right there by this host.

It is for anyone's plugin, not only the ones FaustWave makes: tested against the native clap-validator and against
plugins from other toolchains (`test/foreign.test.ts`).

## Install

```
npm install @faustwave/webclap-host
```

## Playing a plugin

```ts
import { ClapHost } from '@faustwave/webclap-host';

const host = await ClapHost.loadBundle(tarGz); // a .wclap.tar.gz; ClapHost.load(bytes) for a bare module
host.activate(48000, 128); // sample rate, the largest block
host.startProcessing();

host.params; // its parameters: id, name, min, max, init, stepped, automatable …
const out = host.process([
  { time: 0, type: 'on', key: 60, velocity: 0.8 }, // events on their sample in the block
  { time: 64, type: 'param', id: host.params[0].id, value: 0.5 },
]); // → the output channels, one block
host.setTransport(true, 120, 0); // the host's transport: playing, tempo, position in beats
```

What else a host does is there too: notes as CLAP notes or MIDI (`fromMidi`, `toMidi`), note expressions, the
plugin's state (`saveState`, `loadState`), its presets (`presets` crawls its `clap.preset-discovery-factory/2` as a
host's indexer does — `{ providers, presets }`, each preset with its `name`, `location` and `key`; null: no factory — `loadPreset` loads one through `clap.preset-load/2`), its latency and tail, its render mode (`setRenderMode`: `clap.render`), values as text (`valueToText`), what the plugin
tells (`told`, `output` for read-only params), and its page (`pageUri`, `pageSize`, `fromPage`: `clap.gui` with the
webview API, `clap.webview/3`). The host keeps CLAP's lifecycle and threading rules, whatever its caller asks.

What it cannot pass on as CLAP asks, it refuses with an error instead of bending it: an event off the block's frames or
out of time order (`events.h`: sorted in sample order), a note off CLAP's ranges (`events.h`: key 0..127, channel
0..15 — -1 every one, but not on a note on —, velocity 0..1), an event type or note expression it does not know, a
transport before `activate`, the value of a param the plugin does not have, a preset not as `presets()` gives it, any
call after `destroy`. Param ids and values it passes on as given: what a plugin does with them is the plugin's.
`latency` and `tail` are asked of an activated plugin only; `info()` also before. An input channel not given, or shorter than the
block, is silence there.

## In an AudioWorklet

`@faustwave/webclap-host/worklet` is a worklet module that plays a plugin — or a chain of them, below: the processor
`webclap-host`. Its first input is the plugin's sound in, its first output the sound out; a block of the worklet is a
block of the plugin.

```ts
import type { WorkletMessage, WorkletReply } from '@faustwave/webclap-host';
import workletUrl from '@faustwave/webclap-host/worklet?worker&url'; // (Vite; any bundler that gives a worklet's URL)

const ctx = new AudioContext();
await ctx.audioWorklet.addModule(workletUrl);
const node = new AudioWorkletNode(ctx, 'webclap-host', { outputChannelCount: [2] });
node.connect(ctx.destination);

const send = (m: WorkletMessage) => node.port.postMessage(m);
node.port.onmessage = (e: MessageEvent<WorkletReply>) => {
  if (e.data.type === 'loaded') send({ type: 'events', events: [{ time: 0, type: 'on', key: 60, velocity: 0.8 }] });
  if (e.data.type === 'failed') console.error(e.data.error);
};
send({ type: 'load', module: bytes }); // the module's bytes ((await bundleOf(tarGz)).module) — compiled in the worklet
send({ type: 'transport', playing: true, bpm: 120 });
```

`loaded` says its name, notes, channels and page; events land on the first frame of the next block (the main thread
cannot know where a block begins: their timing is a block's, 2.7 ms at 128 frames and 48 kHz); events off CLAP's ranges are `refused` (the
plugin plays on); a plugin that fails is gone and says `failed`. A refusal names the message it answers (`to`: `swap`,
`remove`, `events`, `fromPage`) — a request waiting for its `loaded` takes only its own. Events are passed as they are
given: in the dialect of the plugin they are for (`inDialect`). Its page: `toPage` carries what the plugin sends it,
`fromPage` what it sends back (clap.webview/3, bytes); `resize` the size it asks for. Where the page is in the bundle:
`pagePath(page.uri)` — serve the bundle's files (`(await bundleOf(tarGz)).files`) and show that one; how a host frames
it is the host's (they are the plugin's: never on an origin of anything trusted).

A chain — the plugins after the first, in order, each played in the same block, one node however long the chain: each
passes the next what it sends and the next takes, its notes (`sentNotes`, on the next one's first note port, in its
dialect — CLAP's or MIDI, `dialectOf`), its sound, or both; the last one is what sounds. Of a note effect's notes the
link passes on, off and choke (its expressions and MIDI it sends are not). The transport is every plugin's; events go
to the first, or to the plugin at place `at`; every plugin may have a page — `fromPage`, `toPage` and `resize` carry the
place of the plugin they are for or from (`at`, 0 the first). Places are where the plugins stand when the message
arrives: one sent before the `loaded` of a swap or a remove is answered reaches the plugin then at that place.
A plugin swapped or taken out ends every note of the ones after it that it passed notes to, the main thread's too
(every note off, in each one's dialect).

```ts
send({ type: 'load', module: arp, after: [{ module: synth }, { module: reverb }] }); // loaded: …, after: [{ name, page }, …]
send({ type: 'events', at: 2, events: [{ time: 0, type: 'param', id: 1, value: 0.4 }] }); // the reverb's
send({ type: 'swap', at: 1, module: other }); // another instrument — the others play on as they are; loaded, or refused
send({ type: 'swap', at: 3, module: delay }); // the place after the last: added at the end
send({ type: 'remove', at: 3 }); // taken out again — the one before passes on to the one after, or refused
```

A chain where a plugin passes the next nothing it takes — an effect before an instrument, a note effect that sends MIDI,
an instrument after a note effect that takes no notes — is `failed` at load, and none of it plays; a swap that would
make one is `refused`, and the one before plays on.

## What a plugin is

```ts
const info = host.info(); // what clap-info says of it, as its JSON: descriptor, extensions['clap.params']['param-info'] …
```

The same keys and values as [clap-info](https://github.com/free-audio/clap-info)'s JSON of one plugin (`plugins[i]`):
each param with its id (`0x…`), module, name, `values` (min, max, default, current) and flags by clap-info's names;
the audio and note ports; latency, tail, gui, state, note names; whether it implements each other extension.

## Playing it offline

```ts
import { renderOffline } from '@faustwave/webclap-host';

const [left, right] = renderOffline(host, {
  sampleRate: 48000,
  frames: 4 * 48000,
  bpm: 140, // the transport plays (none: it stands)
  events: [
    { time: 0, type: 'param', id: 3, value: 180 },
    { time: 0, type: 'on', key: 36, velocity: 0.9 },
    { time: 24000, type: 'off', key: 36 }, // each event's time: its frame from the start
  ],
});
```

Block after block as a host plays it, each event on its frame — the events sorted by their frame first (at one frame in
the order given), where `process` takes them sorted. The plugin is told
`clap.render` `CLAP_RENDER_OFFLINE` where it has it. An event outside the render is an error.

As a WAV file — [`@faustwave/audio-file`](https://www.npmjs.com/package/@faustwave/audio-file), a package of its own:

```ts
import { encodeWav } from '@faustwave/audio-file';
writeFileSync('take.wav', encodeWav({ sampleRate: 48000, channels: [left, right] }, 'float32')); // or 'int16', dithered
```

A control's id by its Faust address (`/Patch/filter/cutoff`) in a plugin faustwasm-webclap built: its `paramIdOf`.

## Checking a plugin

```ts
import { validate } from '@faustwave/webclap-host';

for (const r of await validate(moduleBytes)) console.log(r.status, r.test, r.details ?? '');
```

`validate` runs clap-validator's tests on a plugin — its `validate`, carried over: params, state, events, processing, the
lifecycle — without a native toolchain; `watchLifecycle` reports every call made
out of CLAP's order.

## Building

```
npm install
npm run build     # → dist/
npm test
```

## Licence

MIT.
