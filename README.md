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
host's indexer does, `loadPreset` loads one through `clap.preset-load/2`), its latency and tail, values as text (`valueToText`), what the plugin
tells (`told`, `output` for read-only params), and its page (`pageUri`, `pageSize`, `fromPage`: `clap.gui` with the
webview API, `clap.webview/3`). The host keeps CLAP's lifecycle and threading rules, whatever its caller asks.

## Checking a plugin

```ts
import { conformance } from '@faustwave/webclap-host';

for (const r of await conformance(moduleBytes)) console.log(r.status, r.test, r.details ?? '');
```

`check` plays a plugin as a DAW would, offline, at its defaults and at each of its presets, and says what is wrong
— a sentence each: silent, a sample that is no number, over full scale, DC, not silent after its last note (or input),
a note's end or a stolen voice that clicks; then the conformance checks below. A click is measured against the same
notes played apart, so a drum's hard attack is no click.

```ts
import { check } from '@faustwave/webclap-host';

const report = await check(moduleBytes); // { plugin, presets: [{ preset, peak, dc, silentAfter, endClick, stealClick, cost, problems }], conformance, ok }
for (const p of report.presets) console.log(p.preset ?? '(defaults)', p.problems.join('; ') || 'ok');
```

`conformance` runs a plugin through the checks a CLAP host makes of one — params, state, events, processing, the
lifecycle — in the spirit of the clap-validator, without a native toolchain; `watchLifecycle` reports every call made
out of CLAP's order.

## Building

```
npm install
npm run build     # → dist/
npm test
```

## Licence

MIT.
