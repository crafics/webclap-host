/*
 * Copyright (c) 2026 Mani Weber
 * SPDX-License-Identifier: MIT
 */
import { ClapHost } from './host.js';

/**
 * Where a plugin's page is in its bundle, from the URI the plugin gives (clap.webview/3 get_uri): a `file:` URI under the
 * bundle path this host gave `init` (`ClapHost.BUNDLE`), or "a relative URI with an absolute path" (`/index.html`,
 * resolved against the bundle). Null: none in the bundle — another path, another site, a step up. A host serves the
 * bundle's files (`bundleOf`) and shows the page from there; how it frames it is the host's.
 */
export function pagePath(uri: string): string | null {
  let path: string;
  if (uri.startsWith('file:')) {
    let at: string;
    try {
      at = decodeURIComponent(new URL(uri).pathname);
    } catch {
      return null;
    }
    if (!at.startsWith(`${ClapHost.BUNDLE}/`)) return null;
    path = at.slice(ClapHost.BUNDLE.length + 1);
  } else if (uri.startsWith('/') && !uri.startsWith('//')) {
    path = uri.slice(1);
  } else return null;
  if (path === '' || path.split('/').some((p) => p === '..' || p === '.')) return null;
  return path;
}
