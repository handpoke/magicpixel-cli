import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { syncCommand } from '../src/commands/sync.js';

/**
 * Whole syncs into a temp project, against a stand-in for the MagicPixel API:
 * what stands on disk afterwards is the promise, not the plan behind it.
 */

interface Doc {
  id: string;
  /** `folder/doc`, as the manifest writes it. */
  path: string;
  /** Artboard slug → its picture, in document order. */
  artboards: Record<string, string>;
  /** Moves on with every save, like the real `updated_at`. */
  day: number;
  previousKeys?: string[];
  /** In a folder connected to the game. */
  game?: boolean;
}

const OUT = 'Assets/MagicPixel';
const realFetch = globalThis.fetch;
const realCwd = process.cwd();
let root: string;
let library: Doc[];
let failing: Set<string>;

const at = (day: number) => `2026-01-${String(day).padStart(2, '0')}T00:00:00.000000+00:00`;

function entries(since: string | null) {
  return library
    .filter((d) => !since || at(d.day) > since)
    .flatMap((d) => Object.entries(d.artboards).map(([slug, picture], i) => ({
      id: `${d.id}#${i}`,
      key: `${d.path}/${slug}`,
      name: slug,
      folder: d.path,
      slug,
      width: 4,
      height: 4,
      sha256: createHash('sha256').update(picture).digest('hex'),
      size_bytes: picture.length,
      updated_at: at(d.day),
      version: d.day,
      download_url: '',
      previous_keys: d.previousKeys ?? [],
      asset_id: d.id,
      layer_idx: i,
      layer_count: 1,
      unity: true,
      released_at: at(d.day),
      released_version: d.day,
      ...(d.game ? { game: true } : {}),
    })));
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mp-sync-')));
  library = [];
  failing = new Set();
  vi.stubEnv('HOME', join(root, 'home'));
  vi.stubEnv('USERPROFILE', join(root, 'home'));
  vi.stubEnv('MAGICPIXEL_API_KEY', `mp_test_${'a'.repeat(64)}`);
  vi.stubEnv('MAGICPIXEL_TELEMETRY', '0');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/manifest')) {
      const items = entries(url.searchParams.get('since'));
      return Response.json({ items, nextCursor: null, count: items.length });
    }
    const key = url.searchParams.get('key') ?? '';
    const doc = library.find((d) => key.startsWith(`${d.path}/`));
    const picture = doc?.artboards[key.slice(doc.path.length + 1)];
    if (!picture || failing.has(key)) return new Response('not found', { status: 404 });
    return new Response(picture, { headers: { 'Content-Type': 'image/png' } });
  }) as typeof fetch;
  mkdirSync(join(root, 'game'));
  process.chdir(join(root, 'game'));
  put('magicpixel.json', JSON.stringify({ outDir: OUT, emitIndex: false, push: false }));
});

afterEach(() => {
  process.chdir(realCwd);
  process.exitCode = undefined;
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function put(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
const read = (path: string) => readFileSync(join(OUT, path), 'utf8');
const files = () => readdirSync(OUT, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => relative(OUT, join(e.parentPath, e.name)).replaceAll('\\', '/'))
  .filter((f) => !f.endsWith('AGENTS.md'))
  .sort();
const sync = (opts: Parameters<typeof syncCommand>[0] = {}) => syncCommand({ quiet: true, ...opts });

describe('sync keeps to the files it wrote', () => {
  it("leaves the user's own folder alone when it is named like a MagicPixel folder plus a number", async () => {
    library = [{ id: 'enemies', path: 'enemies', artboards: { slime: 'slime' }, day: 1 }];
    await sync();
    put(`${OUT}/enemies-2/boss.png`, 'my own boss');
    put(`${OUT}/enemies-2/boss.aseprite`, 'its source, which stands nowhere else');

    await sync();
    await sync({ full: true });

    expect(files()).toEqual(['enemies-2/boss.aseprite', 'enemies-2/boss.png', 'enemies/slime.png']);
  });

  it('leaves a sprite in place when a copy of it with the same pixels arrives', async () => {
    library = [{ id: 'slime', path: 'slime', artboards: { slime: 'slime' }, day: 1 }];
    await sync();
    library.push({ id: 'copy', path: 'slime-copy', artboards: { slime: 'slime' }, day: 2 });

    await sync();

    expect(files()).toEqual(['slime-copy/slime.png', 'slime/slime.png']);
  });

  it("leaves a sprite in place that took over another one's old name", async () => {
    library = [{ id: 'hero', path: 'untitled', artboards: { art: 'hero' }, day: 1 }];
    await sync();
    library = [{ id: 'hero', path: 'hero', artboards: { art: 'hero' }, day: 2, previousKeys: ['untitled/art'] }];
    await sync();
    library.push({ id: 'next', path: 'untitled', artboards: { art: 'next' }, day: 3 });
    await sync();
    library[0] = { ...library[0], artboards: { art: 'hero, edited' }, day: 4 };

    await sync();

    expect(files()).toEqual(['hero/art.png', 'untitled/art.png']);
  });

  it('leaves the other artboards in place when one is added in front of them or deleted', async () => {
    library = [{ id: 'hero', path: 'hero', artboards: { idle: 'idle', walk: 'walk' }, day: 1 }];
    await sync();

    library = [{ id: 'hero', path: 'hero', artboards: { idle: 'idle', blink: 'blink', walk: 'walk' }, day: 2 }];
    await sync();
    expect(files()).toEqual(['hero/blink.png', 'hero/idle.png', 'hero/walk.png']);
    expect(read('hero/walk.png')).toBe('walk');

    library = [{ id: 'hero', path: 'hero', artboards: { blink: 'blink', walk: 'walk' }, day: 3 }];
    await sync();
    expect(files()).toEqual(['hero/blink.png', 'hero/walk.png']);
  });

  it('gives a name that passes to another sprite to that sprite', async () => {
    library = [
      { id: 'a', path: 'slime', artboards: { art: 'green' }, day: 1 },
      { id: 'b', path: 'king', artboards: { art: 'crowned' }, day: 1 },
    ];
    await sync();
    library = [
      { id: 'a', path: 'king', artboards: { art: 'green' }, day: 2, previousKeys: ['slime/art'] },
      { id: 'b', path: 'emperor', artboards: { art: 'crowned' }, day: 2, previousKeys: ['king/art'] },
    ];

    await sync();

    expect(files()).toEqual(['emperor/art.png', 'king/art.png']);
    expect(read('king/art.png')).toBe('green');
    expect(read('emperor/art.png')).toBe('crowned');
  });
});

describe("the game's own files", () => {
  it.each([true, false])('keep their picture when an artboard is added in front of theirs (connected folder: %s)', async (game) => {
    put('ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 6000.0.1f1');
    put('magicpixel.json', JSON.stringify({ outDir: OUT, emitIndex: false, push: false, connect: ['**'] }));
    put('Assets/Sprites/hero/idle.png', 'idle');
    library = [{ id: 'idle', path: 'sprites/hero/idle', artboards: { idle: 'idle' }, day: 1, game }];
    await sync();
    library = [{ id: 'idle', path: 'sprites/hero/idle', artboards: { blink: 'blink', idle: 'idle' }, day: 2, game }];

    await sync();

    expect(readFileSync('Assets/Sprites/hero/idle.png', 'utf8')).toBe('idle');

    // The same with the file renamed in MagicPixel: the sprite keeps its place in the game.
    library = [{
      id: 'idle', path: 'sprites/hero/rest', artboards: { yawn: 'yawn', blink: 'blink', idle: 'idle, edited' }, day: 3, game,
      previousKeys: ['sprites/hero/idle/idle', 'sprites/hero/idle/blink'],
    }];
    await sync();

    expect(readFileSync('Assets/Sprites/hero/idle.png', 'utf8')).toBe('idle, edited');
  });
});

describe('a renamed sprite keeps its Unity settings', () => {
  const mine = (guid: string) => `fileFormatVersion: 2\nguid: ${guid.repeat(32)}\nTextureImporter:\n  spritePivot: {x: 0.5, y: 0}\n`;
  const guidOf = (path: string) => /^guid: (.*)$/m.exec(read(`${path}.meta`))?.[1];

  beforeEach(() => put('ProjectSettings/ProjectVersion.txt', 'm_EditorVersion: 6000.0.1f1'));

  it('moves the .meta along with an artboard, a file and a folder', async () => {
    library = [{ id: 'hero', path: 'units/hero', artboards: { idle: 'idle', walk: 'walk' }, day: 1 }];
    await sync();
    put(`${OUT}/units/hero/idle.png.meta`, mine('1'));
    put(`${OUT}/units/hero/walk.png.meta`, mine('2'));

    library = [{ id: 'hero', path: 'units/hero', artboards: { stand: 'idle', walk: 'walk' }, day: 2 }];
    await sync();
    expect(files()).toEqual(['units/hero/stand.png', 'units/hero/stand.png.meta', 'units/hero/walk.png', 'units/hero/walk.png.meta']);
    expect(read('units/hero/stand.png.meta')).toBe(mine('1'));

    library = [{
      id: 'hero', path: 'heroes/knight', artboards: { stand: 'idle', walk: 'walk, edited' }, day: 3,
      previousKeys: ['units/hero/hero', 'units/hero/stand', 'units/hero/walk'],
    }];
    await sync();
    expect(files().filter((f) => f.endsWith('.png'))).toEqual(['heroes/knight/stand.png', 'heroes/knight/walk.png']);
    expect(read('heroes/knight/stand.png.meta')).toBe(mine('1'));
    expect(read('heroes/knight/walk.png.meta')).toBe(mine('2'));
  });

  it('gives each artboard its own when a file is renamed and gains one in front', async () => {
    library = [{ id: 'hero', path: 'hero', artboards: { idle: 'idle', walk: 'walk' }, day: 1 }];
    await sync();
    put(`${OUT}/hero/idle.png.meta`, mine('1'));
    put(`${OUT}/hero/walk.png.meta`, mine('2'));
    library = [{
      id: 'hero', path: 'knight', artboards: { blink: 'blink', idle: 'idle', walk: 'walk' }, day: 2,
      previousKeys: ['hero/hero', 'hero/idle', 'hero/walk'],
    }];

    await sync();

    expect(read('knight/idle.png.meta')).toBe(mine('1'));
    expect(read('knight/walk.png.meta')).toBe(mine('2'));
    expect(guidOf('knight/blink.png')).toMatch(/^[0-9a-f]{32}$/);
  });

  it('never gives a new sprite the guid of another', async () => {
    library = [{ id: 'hero', path: 'hero', artboards: { idle: 'idle', walk: 'walk' }, day: 1 }];
    await sync();
    const walk = guidOf('hero/walk.png');
    library = [{ id: 'hero', path: 'hero', artboards: { idle: 'idle', blink: 'blink', walk: 'walk' }, day: 2 }];

    await sync();

    expect(guidOf('hero/walk.png')).toBe(walk);
    expect(guidOf('hero/blink.png')).not.toBe(walk);
  });

  it('passes each on when a name goes to another sprite', async () => {
    library = [
      { id: 'a', path: 'slime', artboards: { art: 'green' }, day: 1 },
      { id: 'b', path: 'king', artboards: { art: 'crowned' }, day: 1 },
    ];
    await sync();
    put(`${OUT}/slime/art.png.meta`, mine('a'));
    put(`${OUT}/king/art.png.meta`, mine('b'));
    library = [
      { id: 'a', path: 'king', artboards: { art: 'green' }, day: 2, previousKeys: ['slime/art'] },
      { id: 'b', path: 'emperor', artboards: { art: 'crowned' }, day: 2, previousKeys: ['king/art'] },
    ];

    await sync();

    expect(read('king/art.png.meta')).toBe(mine('a'));
    expect(read('emperor/art.png.meta')).toBe(mine('b'));
  });

  it('keeps the old file until the new one has arrived', async () => {
    library = [{ id: 'hero', path: 'hero', artboards: { art: 'hero' }, day: 1 }];
    await sync();
    put(`${OUT}/hero/art.png.meta`, mine('1'));
    library = [{ id: 'hero', path: 'knight', artboards: { art: 'hero' }, day: 2, previousKeys: ['hero/art'] }];
    failing.add('knight/art');

    await sync();
    expect(files()).toEqual(['hero/art.png', 'hero/art.png.meta']);

    failing.clear();
    await sync();
    expect(files()).toEqual(['knight/art.png', 'knight/art.png.meta']);
    expect(read('knight/art.png.meta')).toBe(mine('1'));
  });

  it('leaves it with an old file that stays (--no-prune)', async () => {
    library = [{ id: 'hero', path: 'hero', artboards: { art: 'hero' }, day: 1 }];
    await sync();
    put(`${OUT}/hero/art.png.meta`, mine('1'));
    library = [{ id: 'hero', path: 'knight', artboards: { art: 'hero' }, day: 2, previousKeys: ['hero/art'] }];

    await sync({ prune: false });

    expect(read('hero/art.png.meta')).toBe(mine('1'));
    expect(guidOf('knight/art.png')).not.toBe('1'.repeat(32));
  });
});
