# What Aether does today

The list of everything an operator or administrator can use in the version tagged `baseline-2026-12`, read from the
code on 24-12-2026. The rule of version 4 is that **nothing on it is lost**, in any profile.

**How to use it.** Each wave copies this file next to its own notes, walks through it on the light profile, and ticks
what it has seen working. A line that no longer holds stops the merge. A new feature is added here in the pull request
that brings it. Lines marked **[air]** are visible on television: tick them only after seeing them in the engine.

The graphics lines (section 7) are also covered by `npx vitest run --config vitest.graphics.config.ts`, for every combination.

## 1. Rundown

### Header and tabs
- [ ] R1 Playlist name, `ON AIR` badge, `FINISHED · ON FILLERS` after the last row.
- [ ] R2 Number of items, total time, last file or schedule message (red for an error).
- [ ] R3 Studio clock.
- [ ] R4 `Ticker` drawer: text, START CRAWL / CRAWL ON AIR; editing the text on air updates it. **[air]**
- [ ] R5 `Live block`, `Stop`, load, append and save buttons.
- [ ] R6 Delete playlist: arm, second click, question when it has items, 10 s `Undo`. Refused for the on-air and for the last playlist.
- [ ] R7 ⋮ menu: Rename playlist…, Duplicate playlist, Clear all items… (asks). On a narrow panel also load, append, save.
- [ ] R8 Banner when a saved trim changes the total, with the difference.
- [ ] R9 Many playlists in tabs: click to see, double-click to rename, + for a new one, × on an empty one. The one on air keeps playing while another is prepared.
- [ ] R10 `Starts`: weekday and time that anchor the At column. `Hard start` line: planning only, moves the times below it.

### Files
- [ ] R11 Save `.plx`; load and append `plx`, `playout`, `json`, `txt`, `lst` (a plain text file is one path per line). Last folder remembered.
- [ ] R12 Loading over the on-air playlist is refused; appending to it asks.
- [ ] R13 Rows of a loaded file are matched to the transcoder's assets.
- [ ] R14 Playlists made by an older version open with all their ratings, warnings, tags and texts.

### Rows
- [ ] R15 Columns: handle, number, status dot, type icon, Title, Flags, Trim, Duration, At, Actions.
- [ ] R16 Status dot: on air, next, error, missing, processing, warning, unsaved trim, ready, idle; warnings in the tooltip, by QC sensitivity.
- [ ] R17 Row looks: selected, playing, played, next, next in the last 10 s, content-type tint, gap line.
- [ ] R18 Flags: rating badge with ΤΠ dot, ΤΠ alone, warning chips.
- [ ] R19 Trim column: FULL, in→out, LIVE, GAP, HARD START.
- [ ] R20 On-air row: countdown (urgent at 10 s), elapsed / total, progress line.
- [ ] R21 At column: PLAYED, ON AIR, planned time, separator for each new day.
- [ ] R22 `will fail at HH:MM` badge from the pre-flight check of the next rows.
- [ ] R23 Row ▶ plays from here; row × removes after a question.

### Right-click on a row
- [ ] R24 Skip this row, Hold before this row, Re-enable row (for rows with a problem).
- [ ] R25 Inspect clip, Play from here, Duplicate.
- [ ] R26 Σήματα καταλληλότητας: Κ, 8, 12, 16, 18 with explanation; the same five as badge only; none. **[air]**
- [ ] R27 Προειδοποιήσεις: βία, σεξ, χρήση ουσιών, ακατάλληλη φρασεολογία, in any combination and in the order clicked; clear. **[air]**
- [ ] R28 Προβολή προϊόντος (ΤΠ). **[air]**
- [ ] R29 Content type: none, movie, series, documentary, news, kids, spot, promo, jingle, telemarketing. **[air]**
- [ ] R30 Remove from rundown (asks; not the row on air).
- [ ] R31 A change of rating, warning, ΤΠ or type also reaches the same asset's other rows, the library and the transcoder.

### Right-click on empty space
- [ ] R32 Rundown: paste, live block, hard start, load, append, save.
- [ ] R33 Library: new folder, refresh, show or hide the tree.
- [ ] R34 Everywhere: fold the library, command palette, lock the rundown, settings. The browser's own menu never appears.

### Editing
- [ ] R35 Click, Ctrl+click, Shift+click selection; the selected row scrolls into view.
- [ ] R36 Drag to reorder, one row or the whole selection; Esc cancels.
- [ ] R37 Drag from the library to an exact place, or to the end.
- [ ] R38 Copy, cut, paste, duplicate. Undo and redo, 100 steps, for insert, paste, move, cut and delete.
- [ ] R39 Lock: stops row play, PLAY, edits and drags, also double click in the library, Clear all, Delete playlist and closing a tab. STOP and CUT TO LIVE stay available.
- [ ] R40 Live block: name, duration, added at the end.
- [ ] R41 The rundown is saved by itself and comes back after a restart.

## 2. Playing

- [ ] P1 PLAY from the selected row or from the top; STOP, which leaves only the logo. **[air]**
- [ ] P2 Clips follow each other with no gap, with the stock engine and with our fork. **[air]**
- [ ] P3 CUT TO LIVE in two clicks, RETURN TO RUNDOWN. **[air]**
- [ ] P4 A failed take is held, with Retry, Skip and Live. **[air]**
- [ ] P5 A row that fails by itself is skipped; after three in a row the chain stops with a banner. **[air]**
- [ ] P6 A missing next clip is retried and then skipped (fork). **[air]**
- [ ] P7 After the last row the fork keeps the fillers or the slate on air, without a rating. **[air]**
- [ ] P8 A live row moves on after its planned time, or stays when it has none (fork). **[air]**
- [ ] P9 Taking a row of another playlist moves the air to that playlist. **[air]**
- [ ] P10 Timecode, NEXT UP with its duration, `ADVANCE < 10s`, `End of Rundown`.
- [ ] P11 If the engine stops, it starts again and the programme goes on from where it was. **[air]**
- [ ] P12 If Aether stops, the fork keeps playing its queue. At the next start: Resume, Join schedule or Stay off air, with a countdown. **[air]**
- [ ] P13 Connection chip: state, engine mode, connect, disconnect, start, relaunch, browse, settings. MONITOR mode only watches.
- [ ] P14 Reconnects by itself; connects and starts the engine at launch when set to.
- [ ] P15 Enter and Space never put anything on air.

## 3. Library

- [ ] L1 Free space, number of assets, total duration.
- [ ] L2 Search in all folders, `Unrated` filter, one- or two-line rows.
- [ ] L3 Sort by name, duration or date added, both ways, with Greek and numbers in the right order.
- [ ] L4 Folder tree: open, close, counts, breadcrumb, hide; new, rename, move, drag, ten colours.
- [ ] L5 Row: status, rating, `Unrated`, ΤΠ, warnings, type colour, trimmed duration.
- [ ] L6 Double-click or F8 adds to the end; Shift+F8 after the selected row; drag to a place. Also for many together (F8).
- [ ] L7 Rename, in place, on the transcoder first.
- [ ] L8 Right-click: trim, rename, bin, delete, inspect, add to end, insert after, rating, warnings, ΤΠ, type, move to.
- [ ] L9 Rating, ΤΠ and type set here reach the matching rows of every playlist.
- [ ] L10 `Move to…` window with search, new folder and forbidden targets.
- [ ] L11 Move to the Recycle Bin, one question for many; permanent delete with a red question.
- [ ] L12 Recycle Bin: filter, restore to the original folder, delete, empty; automatic emptying after 1 to 4 weeks, or never.
- [ ] L13 A clip that waits in the engine is let go before its file is deleted, and the operator is told what was kept.
- [ ] L14 The list refreshes every 30 s while the window is visible, and on demand.
- [ ] L15 With the transcoder off, the library is read from the disk and the sidecars. Known assets stay, rows are not marked missing.
- [ ] L16 Rows follow a clip that was renamed, moved, trimmed again or came back. The row on air is left alone.
- [ ] L17 Panel resizes, folds to a rail (Ctrl+B) and remembers it.

## 4. Trimmer

- [ ] T1 Opens from the right-click menu; plays the original file, with a clear message when it cannot.
- [ ] T2 IN and OUT by keys (I or `[`, O or `]`), by handles, by typing a timecode, by `Set`.
- [ ] T3 Steps of 1, 10 and 25 frames; Start, End; play and pause; J K L; P plays IN to OUT; Shift+P the last 3 s; M mutes.
- [ ] T4 Stereo waveform, level meter, volume, sound while scrubbing. Heard only on this PC.
- [ ] T5 `Trimmed / Full file` view, playhead, selection and duration.
- [ ] T6 Save trim points: transcoder first, then the rows of the rundown.
- [ ] T7 Save a virtual sub-clip with its own name; it joins the rundown.

## 5. Inspector

- [ ] I1 Ctrl+I, right-click or palette, for a row or an asset.
- [ ] I2 QC advice, status, duration, trims, fps, GOP, frames, uuid, file.
- [ ] I3 Probe again, push the trim points, seek offset and length limit of a row.
- [ ] I4 Compliance editor of a row: rating, ΤΠ, ready-made Greek presets, four warnings, text, preview.
- [ ] I5 Show, update and remove the graphic by hand: `Trigger on-air advisory`, `Push overlay`, `Clear compliance overlay`. **[air]**

## 6. Keyboard

- [ ] K1 Ctrl+K command palette with search; Esc closes, then clears the selection.
- [ ] K2 Ctrl+S save, Ctrl+O load, Ctrl+Shift+O append; Ctrl+I inspect; Ctrl+B library.
- [ ] K3 Ctrl+Z, Ctrl+Shift+Z, Ctrl+Y; Ctrl+C, X, V, D.
- [ ] K4 Rundown: arrows, Page Up/Down, Home, End, Shift+↑; Ctrl+↑/↓ moves the row; Delete asks and removes.
- [ ] K5 Library: arrows, with Shift, Page Up/Down, Home, End; F2 renames; Delete sends to the bin; F8 and Shift+F8.
- [ ] K6 Graphics bar: Ctrl+G opens and closes it. Ctrl+1 to 4 arm a favourite and, pressed again, take it; on one that is on air they take it off. With the bar closed they open it with that one armed. Ctrl+0 takes off all graphics of the bar and nothing else. Off while typing, in a dialog and in the trimmer. **[air]**

## 7. Graphics on air

- [ ] G1 Rating, explanation, warnings and ΤΠ appear by themselves with their row, on layer 32, and the tag beside the logo, on layer 30. **[air]**
- [ ] G2 Order: badge, explanation beside it for the first hold, warning in the same place for the second hold, then the badge alone to the end. **[air]**
- [ ] G3 Both holds are 30 s and can be set from 1 to 60 s.
- [ ] G4 The logo is always on, also when nothing plays and after a STOP (then without its tag). **[air]**
- [ ] G5 The show tag enters dot → line → text, changes and leaves with its own movement. Live comes before type, type before ΤΠ. Spot, promo and jingle run without a tag unless switched on. **[air]**
- [ ] G6 The next row updates the same graphics; the logo does not blink. After an upgrade, Deploy templates and the next STOP give the logo its own layer. **[air]**
- [ ] G7 Crawl on layer 33: start, stop, change the text on air. The text goes on from where it is when it changes. **[air]**
- [ ] G8 With `Keep the station ID bug on air` off, Stop also takes the logo off (layer 30).
- [ ] G9 Graphics bar (`Graphics` beside `Ticker`), closed until opened: names, or pictures drawn as on air. Favourites, folders, search. The first click arms for 6 s and says what it replaces, the second takes, a click on one that is on air takes it off. Enter and Space only arm. Undo in the message, with the mouse. **[air]**
- [ ] G10 Three layers, one graphic on each: titles and next up 36, breaking 37, corner 38. Titles and breaking share one place in the picture: when one goes up, the other comes down, and undo brings it back. The corner graphic stands under the rating strip. Only the operator takes them off, also with Stop or Disconnect; the next row, a row of another playlist and the end of the rundown do not. **[air]**
- [ ] G11 What was on the three layers comes back once after CasparCG or Aether starts again, if it was on air in the last 10 minutes; what the engine still has stays, however old. Of a title and breaking news only the one taken last. **[air]**
- [ ] G12 New graphic from the bar: kind, two lines, colour, folder, favourite, live picture, a warning for a colour that is hard to read on. It goes to the bank, not on air.

## 8. CG Studio

- [ ] S1 Opens in the browser from Settings, only for this PC and this launch. Its port opens then, not at start.
- [ ] S2 Seven built-in presets and the user's own; save, save as, use at start, delete with undo, import and export JSON.
- [ ] S3 `Deploy`: what was designed is what goes on air, and it stays after closing the Studio. State shown: Deployed, Modified, Not deployed, Bridge offline. **[air]**
- [ ] S4 Content: rating, warnings, ΤΠ, explanation and warning wordings, the ten tags with their text and `On air` switch.
- [ ] S5 Station logo: wordmark, tagline, font, position, 5 shapes, size, surface, colours, light, shadows.
- [ ] S6 Rating badge: numeral, 3 shapes, size, tint, rim, font, offsets.
- [ ] S7 Blueprints: frosted glass, matte slate, vibrant accent, inset emboss, obsidian, clay.
- [ ] S8 Geometry: corner, swap, margins, safe areas, accent line, font and text sizes.
- [ ] S9 Motion: two holds, three movements.
- [ ] S10 AI designer: prompt, what to make, 1 to 3 variants, apply, save, refine, cost. Works with a key, does nothing without one. Stops at the monthly limit.
- [ ] S11 Canvas: drag with snapping, arrows, backdrops, safe areas, fullscreen.
- [ ] S12 Timeline: play, pause, loop, short holds, scrub.
- [ ] S13 Undo, redo, revert a step. Basic and Advanced controls.
- [ ] S14 Copy or download the logo as SVG; copy the rating as SVG.

## 9. Settings

- [ ] C1 Eight sections, `Find a setting…`, one Save with checks, a question before losing changes.
- [ ] C2 Appearance: six themes and three densities, seen before saving.
- [ ] C3 Playout engine: server location and config file, start, stop, restart, and which engine is connected.
- [ ] C4 Supervision: start with Aether, leave running on exit, relaunch after a crash, resume the clip.
- [ ] C5 Aether's own recovery: restart, resume, join the schedule, countdown.
- [ ] C6 Fork engine: rows queued, fallback clip, filler folder, random order, stay on fillers, stall limit.
- [ ] C7 Look-ahead rows and minutes; OSC port; timing profile, transition, pre-roll.
- [ ] C8 Hardware: DeckLink summary, media folder, six-step wizard (server, media, standard, output, live input, apply).
- [ ] C9 CasparCG configurator: structured and raw XML, channels, screens, audio, DeckLink; a dated backup before each save.
- [ ] C10 Media and ingest: address and token with a test, media root with verify, `Use this folder`, `Fix CasparCG media path`.
- [ ] C11 AI key, model, effort, monthly limit. FFmpeg folder. Recycle Bin retention and `Empty now`.
- [ ] C12 Graphics: open the Studio, deploy templates, open their folder, station ID, advisory and crawl template files.
- [ ] C13 QC sensitivity. Debug tools, reset of panel sizes.
- [ ] C14 Performance: Light, Normal and Full, with the one that fits this PC suggested. Light keeps every feature; it drops blur and motion in the window.
- [ ] C15 The token and the AI key are in Windows Credential Manager. Settings shows only that there is one, and can replace or remove it.
- [ ] C16 Appearance, at once and without Save: language (Greek or English; for now the graphics bar and its settings) and graphics bar (off, names, pictures). Both are kept per PC and never touch what is on air.
- [ ] C17 Graphics (CG) › Brand Kit: the logos of the station (official, they can be hidden but not changed), colours, fonts and safe areas; import and export of a folder. Logos, import and restore happen at once; colours, fonts and positions wait for their own Save.

## 10. Running, safety and logs

- [ ] X1 Adopts an engine that is already running, or starts it if Settings says so (on by itself after an upgrade from 3.x). Relaunches it after a crash, and pauses after repeated crashes.
- [ ] X2 A second Aether opens as MONITOR: it sees, and changes nothing.
- [ ] X3 Aether reloads or restarts itself when it freezes or crashes, and remembers what was on air.
- [ ] X4 Banners: engine recovery, chain halted, wrong media path, rundown not saved, faults.
- [ ] X5 Check that the fallback clip plays: on connect, every hour, after a deploy.
- [ ] X6 Media health chip with the worst problem, ingest light (online, token rejected, offline).
- [ ] X7 Tray icon: show, hide, exit. Works at 1100×700; the bar folds into ⋯.
- [ ] X8 Logs of Aether and of the engine, with old ones kept; debug log with export; daily as-run file (fork).
- [ ] X9 Settings, presets, keys and playlists of 3.x are all there after the upgrade.

## Written, but not reachable today

Not promises, but not to be deleted in passing either: decide on each one when its area is worked on. OBS as an engine;
`Stream` and `SDI OUT` buttons; pause and cue; moving several rows with the keyboard; trimmer opened from a rundown row;
restoring a whole folder from the bin; station logo from a file (SVG, PNG or WebP) and rating SVG files (read for air, no control sets them yet); badge text,
speed and emergency style of the crawl (sent to its page when they are set, no control sets them yet); as-run viewer;
the history of recoveries; ready-made rating presets in the right-click menu (today they are only in the inspector).

**Graphics bank and Brand Kit.** The bank (`graphics/bank.db` and `graphics/assets/` in the data folder) keeps graphics
with all their versions and their pictures. Since 4.0 it also holds the Brand Kit of the station: official logos, colours,
fonts and safe areas (3.5 % and 5 %, EBU R 95, until the station says otherwise). Settings › Graphics (CG) shows and changes
it, and nothing on air reads it. The kit travels as a plain folder: `kit.json` and the pictures in `logos/`. A folder with only pictures is taken
too, and an import is all or nothing. A logo of the kit is official for good: Aether never changes or deletes its picture,
and taking it out of the kit only hides it. The kit is data of the station and never goes into this repository.
