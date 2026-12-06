// info(): what clap-info (free-audio/clap-info @04c932f5) writes of a plugin, the same keys — on a plugin of another
// toolchain (clack polysynth, test/plugins).
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClapHost } from '../src/host.js';

const SYNTH = path.join(import.meta.dirname, 'plugins/clack/clack_plugin_polysynth.wasm');

describe.skipIf(!existsSync(SYNTH))("info: clap-info's JSON of one plugin", () => {
  it('its descriptor, params, ports, and the extensions it implements', async () => {
    const h = await ClapHost.load(new Uint8Array(readFileSync(SYNTH)));
    const i = h.info();
    expect(i.descriptor).toMatchObject({ name: 'Clack PolySynth Example', id: 'org.rust-audio.clack.polysynth', features: ['synthesizer', 'mono', 'instrument'] });
    expect(i['plugin-index']).toBe(0);
    expect(i.extensions['clap.params']).toEqual({
      implemented: true,
      'param-count': 1,
      'param-info': [
        {
          id: '0x1',
          module: '',
          name: 'Volume',
          values: { min: 0, max: 1, default: expect.closeTo(0.2, 6), current: expect.closeTo(0.2, 6) },
          flags: ['auto', 'auto-noteid', 'auto-key', 'auto-channel', 'mod', 'mod-noteid', 'mod-key', 'mod-channel'],
        },
      ],
    });
    expect(i.extensions['clap.audio-ports']).toEqual({
      implemented: true,
      'input-port-count': 0,
      'output-port-count': 1,
      'input-ports': [],
      'output-ports': [{ name: 'main', id: 1, 'channel-count': 1, 'port-type': 'mono', flags: { value: 1, fields: ['CLAP_AUDIO_PORT_IS_MAIN'] } }],
    });
    expect(i.extensions['clap.note-ports']).toEqual({
      implemented: true,
      'input-port-count': 1,
      'output-port-count': 0,
      'input-ports': [{ id: 1, name: 'main', dialects: ['CLAP_NOTE_DIALECT_CLAP'], preferred: 'CLAP_NOTE_DIALECT_CLAP' }],
      'output-ports': [],
    });
    expect(i.extensions['clap.state']).toEqual({ implemented: true, 'bytes-written': 4 });
    expect(i.extensions['clap.latency']).toEqual({ implemented: false });
    const implemented = Object.entries(i.extensions).filter(([, v]) => v.implemented).map(([k]) => k);
    expect(implemented).toEqual(['clap.params', 'clap.audio-ports', 'clap.note-ports', 'clap.state']);
  });

  it('activated for it as clap-info does, and left as it was', async () => {
    const h = await ClapHost.load(new Uint8Array(readFileSync(SYNTH)));
    h.info();
    expect(() => h.latency()).toThrow('latency before activate');
    h.activate(44100, 256);
    h.info();
    expect(h.latency()).toBeNull();
  });
});
