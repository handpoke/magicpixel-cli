# @magicpixelart/cli

Sync your [MagicPixel](https://magicpixel.art) pixel-art assets to your local project as flattened PNGs. Zero runtime — just files on disk that your bundler picks up.

MagicPixel is a pixel art studio for game developers: a full browser editor, an [AI pixel art generator](https://magicpixel.art) that makes new art or reskins and remixes the assets you already have, styles that keep a whole game's art matching, [animation](https://magicpixel.art/features/animate) (an idle, a walk, an attack or a move you describe, on the sprite's own pixels) and [200 free particle effects](https://magicpixel.art/particles). This CLI keeps that art in sync with your game's files. It also exposes a [Model Context Protocol server](https://magicpixel.art/guides/connect) so Claude, ChatGPT, and Grok Build can generate assets for you, and a [Vite plugin](https://www.npmjs.com/package/@magicpixelart/vite) that syncs on save with no second terminal.

## Install

```bash
npm install --save-dev @magicpixelart/cli
# or: pnpm add -D @magicpixelart/cli
# or: bun add -d @magicpixelart/cli
```

Requires Node.js ≥ 18.

## Quickstart

One command, inside your game project — a JavaScript app (`package.json`), a
Unity project or UPM package (`Assets`/`assets`, `Editor`/`Runtime`), Godot
(`project.godot`), or GameMaker (`*.yyp`):

```bash
npx @magicpixelart/cli start
```

That walks you through everything: detects your engine or framework, writes `magicpixel.json`, prompts for your API key (paste it from [magicpixel.art/settings](https://magicpixel.art/settings) → API Keys), and syncs sprites both ways. Unity, Godot, and GameMaker default to all game PNGs.

Then leave this running while you work:

```bash
npx @magicpixelart/cli sync --watch
```

After `npm i -D @magicpixelart/cli` you can type `magicpixel sync --watch`. Connected sprites write back to their original game path. New MagicPixel-only art still lands in `outDir`. To sync only some folders: `npx @magicpixelart/cli connect 'assets/Sprites/**'`. To watch just one folder of a huge project: `npx @magicpixelart/cli sync --watch --only Assets/Sprites/Enemies`.

When it finishes:

```bash
npm run magicpixel:watch        # keeps sprites fresh while you edit them in MagicPixel
```

API keys start with `mp_live_`.

### Where your key lives

- **`MAGICPIXEL_API_KEY` env var** — highest priority, so CI keeps working with no code changes.
- **`.magicpixel/credentials`** — written by `magicpixel login`, mode `0600`, automatically gitignored. This is what `start` uses for local dev.

If `start` finds a `MAGICPIXEL_API_KEY` in your `.env` / `.env.local`, it offers to move it to the credentials file so it stops shipping in your bundler.

### Manual setup (advanced)

```bash
npx @magicpixelart/cli init           # writes magicpixel.json
npx @magicpixelart/cli login          # stores your key (or: export MAGICPIXEL_API_KEY=mp_live_...)
npx @magicpixelart/cli sync           # downloads changed assets
npx @magicpixelart/cli sync --watch   # keeps assets fresh while you work
```

### Something not working?

```bash
npx @magicpixelart/cli doctor
```

Prints a one-screen diagnostic (CLI version, framework, outDir, key source, last sync, last error, live manifest probe). Paste it to your AI agent — it's designed to be the only context they need.

Behind a strict corporate proxy and the live probe times out? Add `--offline` to skip it. Need a machine-readable report? `magicpixel doctor --json | jq` — stable schema, no ANSI.

When something's actually broken, `magicpixel repair` runs the full "turn it off and on again" recovery: validates your key, quarantines `state.json`, prunes empty subdirs, and triggers a clean `sync --full`. `--dry-run` previews the exact paths it would touch.

## Production checklist

Before shipping or onboarding a teammate, run through:

1. **`magicpixel doctor`** — green network probe + populated key source.
2. **`magicpixel repair --dry-run`** — review what a recovery would touch; nothing destructive should be flagged.
3. **`magicpixel sync --full --dry-run`** — confirms the plan matches expectations (no surprise orphans/renames).
4. **Watcher exit codes** — `sync --watch` exits `2` after 5 consecutive auth failures so your process supervisor (Vite plugin, systemd, pm2) can detect a revoked key. Make sure your supervisor surfaces non-zero exits.
5. **`X-Request-Id` correlation** — every API response carries a request id. Friendly errors append `(request id: …)`; include it when you contact support so we can find the failed call.
6. **Telemetry opt-out** — unexpected CLI failures (5xx + uncaught exceptions) are reported to MagicPixel so we can spot breakage without a support ping. Set `MAGICPIXEL_TELEMETRY=0` to disable; the full contract (what's filtered, what's sent, where) is in the [Telemetry](#telemetry) section below.


## Typed asset index (default on)

If `emitIndex` is true in `magicpixel.json`, every sync writes `<outDir>/index.ts`:

```ts
import { MagicPixelAssets, MagicPixelAssetsById } from '@/assets/magicpixel';

// Key-based: ergonomic, but breaks if you rename or move the asset in the editor.
<img src={MagicPixelAssets['player/walk']} />

// Id-based: survives every rename. Use for assets you don't want to chase imports for.
<img src={MagicPixelAssetsById['abc123…']} />
```

The index is built from what's actually on disk after each sync, so it can never disagree with the PNGs your bundler picks up. Renames are detected against the prior sync's snapshot — `sync` prints the old → new key plus the matching `MagicPixelAssetsById[...]` import hint so you can pick whichever you prefer.

No bundler config, no runtime, no extra package.

## Commands

Run `magicpixel --help` for a short "Common tasks" list. A folder isn't syncing? `magicpixel why <folder>` prints the `connect` command that fixes it.

| Command | What it does |
| --- | --- |
| `start [--force]` | One-command bootstrap. Init + login + first sync. The only command to tell new users to run. |
| `init [-y] [--force]` | Interactive config wizard. Offers a `magicpixel:watch` npm script. `-y` for CI. |
| `login [--key <key>]` | Save your API key to `.magicpixel/credentials` (mode `0600`). Validates against the server first. |
| `logout` | Remove the stored API key. |
| `doctor` | Print a one-screen diagnostic — paste it to your AI agent when something breaks. |
| `repair [--dry-run] [-y]` | Self-heal a broken sync: validate key → quarantine `state.json` → prune empty dirs → full re-sync. |
| `sync [...flags]` | Two-way: pull MagicPixel edits and push changed game sprites. |
| `push [--dry-run] [--flatten]` | Upload local PNG edits (and connected game sprites) back to MagicPixel. |
| `resync <folder> [--dry-run] [-y]` | Local files win for one folder: overwrite MagicPixel copies, move cloud-only files to Trash. |
| `spine [--dry-run] [--force]` | Find Spine skeleton exports and attach them to their synced part folders, so MagicPixel shows the animated preview. Also runs after every `sync`. |
| `connect <glob>` | Limit which game folders sync (default is all sprites on Unity/Godot/GameMaker). |
| `search <query>` | Search indexed game PNGs (no network). |
| `add <glob>` / `remove <glob>` | Manage `include` patterns. |
| `list` | Print matching manifest as a table. |
| `status` | Config, last sync, diff vs remote. |
| `whoami` | Verify API key, report visible assets. |
| `why <path>` | Explain what the next sync does with each game PNG under a path (watched? excluded by which rule? new, changed, unchanged?). No network. |
| `clean-strays [--dry-run] [-y]` | Delete copies sync wrote into `outDir` for sprites that belong to another game folder (plus their `.meta`). Never touches your own game files. |

### `sync` flags

| Flag | Meaning |
| --- | --- |
| `-w, --watch [seconds]` | Poll for changes (default **2s**; auto-slows to 5s after ~3min idle, 10s after ~15min). Ideal during development. |
| `--no-prune` | Keep local files not in the manifest (default: prune them on full syncs). |
| `--dry-run` | Print plan, write nothing. |
| `--full` | Ignore `lastSync`; re-fetch the full manifest. |
| `-c, --concurrency <n>` | Parallel downloads (1–16, default 6). |
| `-q, --quiet` | Minimal output (for CI). |
| `--only <folder...>` | Only push, pull and prune inside these game folders (repeatable). Everything else is left untouched. |
| `--here` | Download copies even if these sprites belong to another game folder. Without it, sprites from Connected folders are only written to their real game file, or beside sibling files this folder owns — never as copies under `outDir`. |

Each successful sync prints a per-file change list (`+` added, `~` modified, `↪` renamed, `-` pruned) so you (and any AI agent reading the logs) know exactly what to wire up.

Sync is built to be cheap: a no-op run is one small manifest request, zero PNG bytes.

- sha256 diff against disk — matching files are never re-downloaded.
- `If-None-Match` ETag on per-asset GETs — server returns 304 if your local copy matches.
- `lastSync` in `.magicpixel/state.json` → incremental manifest fetch (`?since=…`).
- Atomic writes (`*.tmp` → `rename`) survive crashes mid-write.
- Retry with backoff on 429/5xx; `lastSync` only advances on a clean run.

### Sync one folder of a big project

```bash
npx @magicpixelart/cli sync --watch --only Runtime/Sprites/Entities/decorations
```

Only that folder is pushed, pulled, or pruned. Every other file stays exactly as it is. Repeat `--only` for more folders, or set `"syncOnly"` in `magicpixel.json`. Changing the folder list triggers one full check. `sync <folder>` without `--only` stops with an error instead of syncing everything.

## Forced pushes and editor edits

`push --force` keeps your local copy when a sprite changed on both sides, except for files last saved in the MagicPixel editor: those are skipped and listed, so a forced push never silently undoes editor work. Add `--overwrite-editor-changes` to replace them as well.

## Keep a folder out of MagicPixel

To leave game files on disk but out of your library, add them to `exclude` in `magicpixel.json`:

```json
{ "exclude": [".SpineRaw/old_skins/**"] }
```

Sync prints how many PNGs your `exclude` rules skipped, so a forgotten rule is easy to spot. In full Unity projects sync scans `Assets/` plus sprite dot-folders at the project root (like `.SpineRaw`).

Excluded files are never uploaded, even when `connect` is `**`, and the CLI never deletes them from your game. Then delete the folder in the MagicPixel library (it goes to Trash) and it stays gone.

## Monorepos (several Unity projects)

Keep **one** MagicPixel setup at the root of a repo that holds several game folders (e.g. `core/`, `remote-bundles/`):

```sh
cd my-monorepo
npx @magicpixelart/cli@latest start      # or: magicpixel consolidate
```

- Every game folder is scanned, including hidden folders such as `.SpineRaw` (never `.git`, `Library`, `Temp`).
- Sprite names stay the same as when each folder synced on its own — nothing re-uploads.
- Old per-folder setups are merged, backed up to `.magicpixel/backup/`, and removed; stray copies of game files are deleted.
- Run any command from a game folder and it uses the root setup. Folder names you type are read from where you are: `sync --only Runtime` inside `core` means `core/Runtime`.
- Add a folder later with `magicpixel connect "puzzle/**"`.

## Spine rigs (animated preview)

`sync` (and `start`) look for Spine skeleton exports (`.json`, Spine 4.3) anywhere in your game folders — also in folders that aren't synced, like packed `RemoteBundleAssets` — and match them to synced folders by part file name (a `head_front` attachment ↔ `head_front.png`):

```
⬆️ Spine rig hero (front, side, back) → hero/ (40 skins), parts fallback hero-parts/
```

- Skeletons in one directory that share parts (`hero_front/side/back.json`) become one rig with a view each.
- A folder whose PNGs are mostly the rig's parts is a skin; when several skins sit side by side the rig is attached to their parent, so every skin gets the preview.
- The folder outside it holding most parts (`hero-parts/`) fills in parts a skin lacks.
- Only changed rigs are uploaded (hash kept in `.magicpixel/state.json`). A failed upload only warns; sync carries on.

Run `magicpixel spine --dry-run` to see what would be attached.

## Animations, particle effects and 9-slice

- **Animations** sync as one PNG per artboard: the frame that was showing when it was saved. For the whole animation, use the editor's Export (sprite sheet ZIP with JSON frame tags, GIF, APNG, WebP, or numbered PNG frames).
- **Particle effects** play in the editor and export there as frames, a sheet or a GIF.
- **9-slice (Unity):** an artboard with 9-slice guides writes them as the sprite's border in its `.meta`, with a Full Rect mesh so the Tiled draw mode works. Only those two lines of an existing `.meta` change; pivot, pixels per unit and every other importer setting stay, and a sprite without guides is never touched.

## Plain output

Add `--plain` to any command (or set `NO_COLOR=1` or `MAGICPIXEL_PLAIN=1`) for output without colors, emoji or boxes. Piped output and CI logs are plain automatically.

## Config (`magicpixel.json`)

| Field      | Type       | Default                 | Meaning                                          |
| ---------- | ---------- | ----------------------- | ------------------------------------------------ |
| `outDir`   | `string`   | framework-dependent     | Where PNGs (and `index.ts`) are written.         |
| `include`  | `string[]` | `["**/*"]`              | Globs (picomatch) matched against `folder/slug`. |
| `exclude`  | `string[]` | `[]`                    | Globs to skip in both directions: never downloaded, and game PNGs matching them are never uploaded (wins over `connect`). |
| `connect`  | `string[]` | `["**"]` on engines | Game PNG globs to keep in Connected. Empty on JS projects. |
| `emitIndex`| `boolean`  | `true`                  | Emit `<outDir>/index.ts` with typed asset map.   |
| `unityPpu` | `number?`  | `32`                    | Unity only: pixels-per-unit in generated `.meta`. |
| `push`     | `boolean?` | `true`                  | Upload local PNG changes (outDir + `connect` working set) to MagicPixel on every `sync`. Set `false` for pull-only. |
| `syncOnly` | `string[]?` | — | Default for `sync --only`: folders a plain `sync` is limited to. |
| `endpoint` | `string?`  | production URL          | Override the API base (testing only). Must be **HTTPS**. |

State (`.magicpixel/state.json`) tracks `lastSync` (file mode `0600`). Add `.magicpixel/` to `.gitignore` (init offers to do this).

### Custom endpoint (advanced)

For local integration testing against `http://localhost`, set `MAGICPIXEL_ALLOW_INSECURE_ENDPOINT=1` in the environment. Do not commit custom endpoints to shared repos — `sync` warns when `endpoint` is set.

## CI usage

```yaml
name: Sync MagicPixel
on:
  workflow_dispatch:
  schedule:
    - cron: '0 * * * *'
jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 20 }
      - run: npx -y @magicpixelart/cli sync --quiet --full
        env:
          MAGICPIXEL_API_KEY: ${{ secrets.MAGICPIXEL_API_KEY }}
      - uses: peter-evans/create-pull-request@v6
        with:
          commit-message: 'chore: sync MagicPixel assets'
          branch: chore/magicpixel-sync
          title: 'Sync MagicPixel assets'
```

## `.gitattributes` (optional)

Keep PR diffs clean by marking generated PNGs:

```
src/assets/magicpixel/** binary linguist-generated=true
```

## Troubleshooting

Every error message includes a `Fix:` block. Common ones:

| Symptom | Fix |
| --- | --- |
| `No MagicPixel API key found` | Run `magicpixel login`, or `export MAGICPIXEL_API_KEY=mp_live_...`. |
| `401` / `403` | Regenerate the key at magicpixel.art/settings. |
| `whoami` shows 0 assets | The key is bound to an empty project. Mint a key for the project that has art. |
| `index.ts` doesn't update | Run `sync --full` once; renames may take a full pass to propagate. |
| A file in your game isn't uploading | Run `magicpixel why <folder>` — it names the exclude rule, multi-layer artboard, or other reason. |
| Sprites from another game appeared under `outDir` | Run `magicpixel clean-strays` to remove them, then sync from the game folder that owns them. |
| Files keep re-downloading | Your build system is rewriting PNGs. Sync into a dir your bundler reads but doesn't mutate. |

## Telemetry

Unexpected CLI failures (5xx server errors, uncaught exceptions) are
reported fire-and-forget to MagicPixel so we can fix issues before users
have to file them. We send: the error message + stack, command name, CLI
version, Node version, OS platform, and the request id from the failed
call. We never send file paths, asset names, configuration, environment
variables, or your API key.

Opt out: `MAGICPIXEL_TELEMETRY=0`. Reporting is also automatically skipped
when no API key is configured or when `endpoint` in `magicpixel.json` points
at a non-canonical host.

## What v1 does NOT do

- Layer JSON sync (PNG only)
- Animation frames or sheets (one PNG per artboard; export animations from the editor)
- A runtime JS SDK (your bundler already handles PNG imports)
- Cross-user asset sharing

## More about MagicPixel

- [AI pixel art generator](https://magicpixel.art) — generate new pixel art, and reskin or remix the assets you already have.
- [Pixel art editor](https://magicpixel.art/pixel-art-editor) — layers, palettes, components, pixel-accurate cleanup and a timeline for animation.
- [AI sprite generator](https://magicpixel.art/sprite-generator) — characters, items and props for your game.
- [Animate pixel art](https://magicpixel.art/features/animate) — idle, walk, attack or a move you describe, and sprite sheet export.
- [Particle effects](https://magicpixel.art/particles) — 200 free pixel art effects for games, in any palette.
- [Styles](https://magicpixel.art/styles) — keep every asset in one matching look.
- [Syncing with your game](https://magicpixel.art/guides/sync) — how sync works with Unity, Godot, GameMaker and web projects.
- [Editing AI pixel art](https://magicpixel.art/guides/editing-ai-art) — cleaning up and iterating on generated sprites.
- [Connect an AI agent over MCP](https://magicpixel.art/guides/connect) — Claude, ChatGPT, and Grok Build.

## License

MIT
