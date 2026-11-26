// T1: the watcher itself (test/lifecycle.ts) - it reports what clap-helpers reports. Checked on a stand-in with the
// host's method names, which calls nothing: so each misstep is the caller's, as written here.
import { describe, expect, it } from 'vitest';
import { watchLifecycle } from '../src/lifecycle.js';

class StandIn {
  pluginActivate(_rate?: number, _frames?: number) {
    return true;
  }
  pluginDeactivate() {}
  pluginStart() {
    return true;
  }
  pluginStop() {}
  pluginReset() {}
  callProcess() {
    return 1;
  }
  pluginDestroy() {}
  latency() {
    return 0;
  }
  tail() {
    return 0;
  }
}

describe('T1: the lifecycle watcher', () => {
  it("reports each misstep with clap-helpers' text, and nothing for the order plugin.h asks", () => {
    const w = watchLifecycle(StandIn);
    try {
      const h = new StandIn();
      h.latency();
      h.pluginActivate(48000, 128);
      h.callProcess();
      h.pluginActivate(48000, 128);
      h.pluginStop();
      h.pluginDestroy();
      expect(w.violations).toEqual([
        "It is wrong to query the latency before the plugin is activated, because if the plugin doesn't know the sample rate, it can't know the number of samples of latency.",
        'Host called clap_plugin.process() without calling clap_plugin.start_processing()',
        'Plugin was activated twice',
        'Host called clap_plugin.stop_processing() twice',
        'host forgot to deactivate the plugin before destroying it',
      ]);
      w.violations.length = 0;
      const g = new StandIn();
      g.pluginActivate(48000, 128);
      g.latency();
      g.pluginStart();
      g.callProcess();
      g.pluginStop();
      g.pluginDeactivate();
      g.pluginDestroy();
      expect(w.violations).toEqual([]);
    } finally {
      w.stop();
    }
  });
});
