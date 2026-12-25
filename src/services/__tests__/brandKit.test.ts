import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import * as brand from '../brandKit';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue(null) }));

const read = (file: string) => readFileSync(path.resolve(__dirname, '../../..', file), 'utf8');

it('calls commands that Rust has, with the arguments they take', async () => {
  await brand.getBrand();
  await brand.setBrand({ colors: [] }, 'note');
  await brand.brandVersions();
  await brand.restoreBrand(2);
  await brand.importBrand('E:/kit');
  await brand.exportBrand('E:/kit');
  await brand.removeBrandLogo('ab');

  const calls = vi.mocked(invoke).mock.calls;
  expect(calls).toEqual([
    ['brand_get'],
    ['brand_set', { data: { colors: [] }, note: 'note' }],
    ['brand_versions'],
    ['brand_restore', { version: 2 }],
    ['brand_import', { folder: 'E:/kit' }],
    ['brand_export', { folder: 'E:/kit' }],
    ['brand_logo_remove', { sha256: 'ab' }],
  ]);
  const [commands, registered] = [read('src-tauri/src/graphics/brand.rs'), read('src-tauri/src/lib.rs')];
  for (const [command, args] of calls) {
    expect(registered).toContain(`graphics::brand::${command},`);
    const signature = new RegExp(`async fn ${command}<R: Runtime>\\(([^)]*)\\)`).exec(commands)![1];
    for (const name of Object.keys((args as object) ?? {})) expect(signature).toContain(`${name}: `);
  }
});

it('knows every code that Rust refuses a kit with', () => {
  const codesOf = (file: string, type: string) =>
    Array.from(new RegExp(`interface ${type} \\{[\\s\\S]*?detail`).exec(read(file))![0].matchAll(/'(\w+)'/g), (m) => m[1]);
  const rust = read('src-tauri/src/graphics/brand.rs');
  const used = Array.from(rust.matchAll(/(?:refuse|refusal|Coded)\(\s*"(\w+)"/g), (m) => m[1]);
  const known = codesOf('src/services/brandKit.ts', 'BrandRefusal').filter((code) => code !== 'code');
  const pictures = codesOf('src/services/graphicsBank.ts', 'AssetRefusal');
  const own = used.filter((code) => !pictures.includes(code));
  expect([...new Set([...own, 'official_locked'])].sort()).toEqual([...known].sort());
});
