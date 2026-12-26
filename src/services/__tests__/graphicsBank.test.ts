import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import * as bank from '../graphicsBank';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn().mockResolvedValue(() => {}) }));

const rust = (file: string) => readFileSync(path.resolve(__dirname, '../../../src-tauri/src', file), 'utf8');

describe('graphics bank client', () => {
  beforeEach(() => vi.clearAllMocks());

  it('calls commands that Rust has, with the arguments they take', async () => {
    const graphic: bank.GraphicInput = { kind: 'clock', name: 'Clock', templateId: 'clock', data: {}, style: {} };
    await bank.bankStatus();
    await bank.listGraphics();
    await bank.listGraphics({ query: 'νέα', includeDeleted: true });
    await bank.getGraphic('g-1', 2);
    await bank.saveGraphic(graphic);
    await bank.graphicVersions('g-1');
    await bank.restoreGraphic('g-1', 2);
    await bank.duplicateGraphic('g-1');
    await bank.updateGraphic('g-1', { favorite: null });
    await bank.deleteGraphic('g-1');
    await bank.undeleteGraphic('g-1');
    await bank.onAirLog();
    await bank.importAsset('C:/logo.png');
    await bank.importAssetBytes('logo.png', 'AAAA');
    await bank.assetInfo('ab');
    await bank.assetData('ab');
    await bank.setStationLogo('ab');
    await bank.setStationLogo(null);

    const calls = vi.mocked(invoke).mock.calls;
    expect(calls).toEqual([
      ['bank_status'],
      ['bank_list', { filter: {} }],
      ['bank_list', { filter: { query: 'νέα', includeDeleted: true } }],
      ['bank_get', { id: 'g-1', version: 2 }],
      ['bank_save', { graphic }],
      ['bank_versions', { id: 'g-1' }],
      ['bank_restore', { id: 'g-1', version: 2 }],
      ['bank_duplicate', { id: 'g-1' }],
      ['bank_update_meta', { id: 'g-1', patch: { favorite: null } }],
      ['bank_delete', { id: 'g-1' }],
      ['bank_undelete', { id: 'g-1' }],
      ['bank_log', { limit: 100 }],
      ['bank_import_asset', { path: 'C:/logo.png' }],
      ['bank_import_asset_bytes', { name: 'logo.png', base64: 'AAAA' }],
      ['bank_asset_info', { sha256: 'ab' }],
      ['bank_asset_data', { sha256: 'ab' }],
      ['graphics_set_logo', { sha256: 'ab' }],
      ['graphics_set_logo', { sha256: null }],
    ]);

    const [commands, registered] = [rust('graphics/mod.rs'), rust('lib.rs')];
    for (const [command, args] of calls) {
      expect(registered).toContain(`graphics::${command},`);
      const signature = new RegExp(`async fn ${command}<R: Runtime>\\(([^)]*)\\)`).exec(commands)![1];
      for (const name of Object.keys((args as object) ?? {})) expect(signature).toContain(`${name}: `);
    }
  });

  it('knows every code that Rust refuses a picture with', () => {
    const text = rust('graphics/upload.rs') + rust('graphics/mod.rs');
    const used = Array.from(text.matchAll(/(?:refuse|refusal)\(\s*"(\w+)"/g), (m) => m[1]);
    const client = readFileSync(path.resolve(__dirname, '../graphicsBank.ts'), 'utf8');
    const known = Array.from(/interface AssetRefusal \{[\s\S]*?detail/.exec(client)![0].matchAll(/'(\w+)'/g), (m) => m[1]);
    expect([...new Set(used)].sort()).toEqual([...known].sort());
  });

  it('passes on the id of the graphic that changed', async () => {
    const seen: Array<string | null> = [];
    await bank.onBankChanged((id) => seen.push(id));
    const [event, handler] = vi.mocked(listen).mock.calls[0];
    expect(rust('graphics/mod.rs')).toContain(`"${event}"`);
    handler({ event, id: 1, payload: 'g-1' });
    handler({ event, id: 2, payload: null });
    expect(seen).toEqual(['g-1', null]);
  });
});
