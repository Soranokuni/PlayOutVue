import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { APP_VERSION } from '../appVersion';

/** The version is written in five files. A release that changes four of them stops here. */
describe('app version', () => {
    const root = path.resolve(__dirname, '../../..');
    const read = (name: string) => readFileSync(path.join(root, name), 'utf8').replace(/\r\n/g, '\n');

    it('is the same in every file that states it', () => {
        const lock = JSON.parse(read('package-lock.json'));
        expect({
            'package-lock.json': lock.version,
            'package-lock.json (root package)': lock.packages[''].version,
            'tauri.conf.json': JSON.parse(read('src-tauri/tauri.conf.json')).version,
            'Cargo.toml': /^\[package\]\n(?:.+\n)*?version = "(.+)"/m.exec(read('src-tauri/Cargo.toml'))?.[1],
            'Cargo.lock': /name = "playout_app"\nversion = "(.+)"/.exec(read('src-tauri/Cargo.lock'))?.[1],
        }).toEqual({
            'package-lock.json': APP_VERSION,
            'package-lock.json (root package)': APP_VERSION,
            'tauri.conf.json': APP_VERSION,
            'Cargo.toml': APP_VERSION,
            'Cargo.lock': APP_VERSION,
        });
    });

    it('is a plain semantic version', () => {
        expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+(-(alpha|beta|rc)\.\d+)?$/);
    });
});
