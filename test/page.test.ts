import { describe, expect, it } from 'vitest';
import { ClapHost } from '../src/host.js';
import { pagePath } from '../src/page.js';

describe("where a plugin's page is in its bundle", () => {
  it('a file: URI under the bundle the host named, or a path of the bundle', () => {
    expect(pagePath(`file://${ClapHost.BUNDLE}/index.html`)).toBe('index.html');
    expect(pagePath(`file://${ClapHost.BUNDLE}/ui/main%20page.html`)).toBe('ui/main page.html');
    expect(pagePath('/index.html')).toBe('index.html');
  });

  it("nothing outside it: another bundle, a step up, another site's", () => {
    expect(pagePath('file:///elsewhere/index.html')).toBeNull();
    expect(pagePath(`file://${ClapHost.BUNDLE}/../secret.html`)).toBeNull();
    expect(pagePath(`file://${ClapHost.BUNDLE}/`)).toBeNull();
    expect(pagePath('https://example.com/index.html')).toBeNull();
    expect(pagePath('//example.com/index.html')).toBeNull();
    expect(pagePath('index.html')).toBeNull();
  });
});
