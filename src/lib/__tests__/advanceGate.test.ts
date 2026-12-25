import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Rust refuses to end a clip before `OUT - IN` has passed. A row can carry an
 * OUT past the end of its file (the file was replaced by a shorter one). The
 * engine then plays what there is, and the next clip waited for time that
 * does not exist.
 */
const registered: any[] = [];
let trim = { in_frame: 0, out_frame: 0, duration_frames: 0, fps_rational: '25/1' };

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: any) => {
    if (cmd === 'verify_playback_ready') return { ready: true, fileExists: true, warnings: [], durationMs: 10_000, fpsNum: 25, fpsDen: 1, error: '' };
    if (cmd === 'compute_frame_trim') return trim;
    if (cmd === 'prepare_caspar_media_path') return 'clip.mp4';
    if (cmd === 'caspar_register_playback') registered.push(args);
    return '202 OK';
  }),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn(async () => {}) }));

import { createPinia, setActivePinia } from 'pinia';
import { dispatchPlay } from '../playoutDispatch';

/** What the gate counts, from a 10 s file at 25 fps. */
async function gate(inMs: number, outMs: number, resumeMs = 0) {
  const inFrame = inMs / 40;
  const outFrame = Math.min(outMs || 10_000, 10_000) / 40;
  trim = { in_frame: inFrame, out_frame: outFrame, duration_frames: outFrame - inFrame, fps_rational: '25/1' };
  const row = { id: 'row', filename: 'clip.mp4', path: 'D:/media/clip.mp4', type: 'video', trim_in_ms: inMs, trim_out_ms: outMs } as any;
  await dispatchPlay(row, 1, 10, null, resumeMs);
  const { trimInMs, trimOutMs } = registered.at(-1);
  return trimOutMs - trimInMs;
}

describe('the time before which a clip may not end', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    registered.length = 0;
  });

  it.each([
    ['whole', 0, 10_000, 10_000],
    ['trimmed', 2_000, 7_000, 5_000],
    ['OUT past the end of the file', 0, 60_000, 10_000],
    ['trimmed, OUT past the end of the file', 4_000, 60_000, 6_000],
    ['IN and no OUT stored', 4_000, 0, 6_000],
  ])('%s: what will really play', async (_name, inMs, outMs, plays) => {
    expect(await gate(inMs, outMs)).toBe(plays);
  });

  it('after a resume, what is left', async () => {
    expect(await gate(2_000, 60_000, 3_000)).toBe(5_000);
  });
});
