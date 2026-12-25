import { describe, expect, it } from 'vitest';
import config from '../../../src-tauri/tauri.conf.json';

/**
 * The window talks to the rest of the app through Tauri. Only the preview
 * plays from a local port, so an injected script has no port to send data to.
 */
const policy = Object.fromEntries(
  config.app.security.csp.split(';').map((part) => part.trim()).filter(Boolean)
    .map((part) => { const [name, ...sources] = part.split(/\s+/); return [name!, sources]; }),
);

describe('what the window may load', () => {
  it('plays video from the preview server, whose port changes at every start', () => {
    expect(policy['media-src']).toContain('http://127.0.0.1:*');
  });

  it('opens a free port for nothing else', () => {
    for (const [name, sources] of Object.entries(policy)) {
      if (name !== 'media-src') expect(sources.filter((source) => source.includes('*')), name).toEqual([]);
    }
    expect(policy['connect-src']).toEqual(["'self'", 'ipc:', 'http://ipc.localhost']);
  });
});
