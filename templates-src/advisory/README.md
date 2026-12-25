# CG advisory pages — source

Three pages come out of this directory:

| Page | What it is | Where |
|---|---|---|
| `advisory.html` | What CasparCG loads for `playout/advisory`: the graphics, nothing else | `public/templates/playout/`, with a byte-identical twin in `src/assets/templates/playout/` |
| `logo.html` | What CasparCG loads for `playout/logo`: the station logo and the show tag | `public/templates/playout/` |
| `advisory_studio.html` | The CG Studio, with the same graphics in its preview | `public/templates/playout/` |

CasparCG needs a single self-contained HTML file plus `vendor/` and `fonts/`,
so those files are **build output**. This directory is the source.

```
npm run build:cg                        # write every copy
node scripts/build-advisory.mjs --check # fail if one is stale (CI)
```

`predev` and `prebuild` run the build, and `src/lib/__tests__/advisoryBuild.test.ts`
fails if a committed copy differs from what the sources produce. Editing the
generated files by hand works right up until the next build reverts it.

## Layout

| Part | What is in it | Page |
|---|---|---|
| `core/*.js` | What draws the graphics: assets, theme tables, text, render, timeline, tags, default preset, and the `window.update`/`play`/`stop` contract. `logo.html` has `onair/logoTimeline.js` in place of `core/timeline.js` | all |
| `studio/*.js` | What only the operator's browser needs: canvas drag, console, presets, AI, undo, dialogs | Studio |
| `onair/` | Skeleton of both pages of the engine, mode, start, and the empty hooks for what core calls and only the Studio has | on air |
| `index.html`, `mode.js` | Skeleton and mode detection, which runs before first paint so transparency is never late | Studio |
| `css/fonts.css`, `css/onair-*.css` | `@font-face`, tokens, the two broadcast stages, the on-air override block | both |
| `css/studio-*.css` | Workstation chrome: cards, console, widgets | Studio |

`TARGETS` in `scripts/build-advisory.mjs` lists the parts of each page.

## What the on-air page takes from the Studio

Nothing is copied by hand:

- **Marked lines.** What stands between `@onair-begin` and `@onair-end` in
  `index.html` (the two stages) and in `css/studio-*.css` (the few rules that
  reach the graphics) goes into both pages. The two stages are a block each:
  `logo.html` takes only the first.
- **Controls.** The graphics read their values from the controls of the rail.
  The build finds the ids that the on-air script names and puts those controls,
  bare and hidden, in the page. They are real ones, so a slider clamps a value
  and a colour field cleans it exactly as in the Studio.
- **Hidden icons.** `onair/index.html` starts with a hidden block of empty
  filters. It keeps the icons of the show tags (all but LIVE) off the air, where
  they never were: see the comment there before you remove it.

`advisory.html` is on air however it is opened. With `?studio` or `?editor`, and
outside CasparCG, it goes to `advisory_studio.html`. Each page says which one it
is in `<meta name="aether-template">`; a deploy reads that.

## Which page draws the logo

PlayOut puts `logo_layer: 30` in the payload of `advisory.html` when `logo.html`
runs on layer 30: the logo stage is then not drawn and the tag not worked on.
Without that field `advisory.html` draws everything, as PlayOut 3.x expects.
Every payload decides again. `data-logo-layer="30"` in the marker tells PlayOut
that the page knows the field: PlayOut splits the graphics only when it finds
it, and `logo.html`, in the template folder of the running engine.

`row` in the payload is the tag of the row on air. The same data with the same
`row`, sent again while the texts still move, leaves them running.

The station's own logo comes as `customLogoSvg` (markup) or `customLogoImage`
(`assets/<sha256>.png` or `.webp`, a file next to the page). A picture takes the
place of the logo that is there when it can be painted, and not before. Without
either field the logo of the preset comes back with the same update.
`customLogoKeep: true` in their place is not "no logo": PlayOut cannot read the
file now, and the page keeps what it shows.

`logo_only: true` says that the operator chose another logo and nothing else
changed. A page that is on air reads only the three fields above from such an
update: the badge, its texts and the tag go on. The rest of the row is there for a
page that has shown nothing yet.

What an SVG says stays inside the logo. The rules in its `<style>` are held to the
drawing at the weight they had (`keepStylesInside`), `:root` means its own root,
its animations get names of their own, a font or a `@property` with a name of the
page is left out, and it is cut at one box around its own box.

In the engine a page stays unpainted (`html.waiting`) until its first data. Told to
play without data it can read, it shows after 1 s the logo of the last deploy and
nothing else: a badge that nobody sent must not go on air.

## The page of the graphics bar

`playout/overlay.html` (layers 36 to 38) is built by the same script from
`templates-src/overlay/`, and shares only the fonts with the pages here.

- `looks.js` is the four looks and every rule for the texts: sizes, how far a long
  text shrinks, colours, places. The bar imports the same file for its pictures
  (`src/lib/graphicsAir.ts`), so there is no second copy to keep in step.
- `page.js` is the contract with the engine and the movement. The page is empty
  until it has data that it can read, so it needs no `html.waiting`.
- `look` in the data carries the few keys of the look on air that say where the
  rating badge and the logo are. No graphic may cover them, with any value that
  the Studio allows: `tests/graphics/overlay.graphics.test.ts` proves it. A new
  control that moves or enlarges the badge has to go in `overlayStrips`, in
  `LOOK_KEYS` of `src-tauri/src/graphics/air.rs`, and in that test.

## Before moving code

**The order is the file.** The lists in `TARGETS` are cascade order and
evaluation order. Everything lands in one classic `<script>` scope, so function
declarations hoist between parts but top-level `let`/`const` do not: a part
that declares a table must come before any part that reads it at evaluation
time.

**Core must not need the Studio.** What core calls is in core, is an empty hook
in `onair/hooks.js`, or is asked for first (`typeof renderTimelineBar`).
`src/lib/__tests__/advisoryPages.test.ts` finds a name or an element that the
on-air page does not have. Some functions in core (`setStudioDisplayMode`) are
of use only in the Studio, but the state code names them.

## The one line you cannot reshape

`let BAKED_DEFAULT_PRESET = {…};` is generated by the build from
`public/templates/playout/advisory_default_preset.json` (keys sorted), so the
sidecar and the baked constant cannot drift. The Rust studio bridge finds that
line by string anchor when it bakes a deployed preset into the template
(`src-tauri/src/studio_server.rs`). Change the declaration's shape and Save &
Deploy stops working without saying so.
