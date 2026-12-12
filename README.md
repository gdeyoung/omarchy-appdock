# Omarchy AppDock

![AppDock — minimize, dock, restore](preview.png)

The task manager and **true minimize/restore system** for [Omarchy](https://omarchy.org/) (Hyprland 0.56.x). Minimized windows stay visible in the dock — one click brings them back. One part of a complete desktop experience — see [Why AppDock](#why-appdock) and [Companion plugins](#companion-plugins).

## What you get

- **App Dock in the bar's left section** (after the workspace numbers): one icon per window on the current workspace, with real app icons
- **Click the focused app → minimizes to the dock** (icon dims, dot indicator appears)
- **Click a minimized icon → restores** it to the workspace you're on
- **Right-click any icon → a menu**: the app's windows on this workspace, **Quit** (asks them to close), and — while holding Alt — **Force Quit** (Hyprland's window kill). Only one menu can be open at a time across monitors.
- **Per-workspace docks**: minimized windows only appear on the workspace they came from
- **Native titlebars on floating windows** (close X / minimize _ / maximize □) via hyprbars, wired to the same engine
- **Keyboard flow works out of the box**: install.sh registers Super+Minus / Super+0 through Omarchy's toggle loader (no hand-editing bindings.lua)
- Middle-click a dock icon to close; hover for app name + title

## Why AppDock

Omarchy's opinion is a tiling, keyboard-first desktop — which is why Hyprland 0.56 ships with no minimize at all. AppDock brings the familiar task-manager model back **without fighting that opinion**:

- **Real minimize, not just indicators.** Windows move to a hidden `special:minimized` workspace; a sidecar remembers each window's origin workspace, so docks are per-workspace and restore is one click. Launcher docks and workspace overviews show you what's running — none of them can minimize a window and bring it back.
- **A task manager, not a launcher.** Launcher docks (Animated Dock, OmaPanel) magnify and launch pinned apps. AppDock mirrors your actual windows: click the focused app to minimize it, click a dimmed icon to restore, middle-click to close.
- **Keyboard flow stays first-class.** Super+Minus / Super+0 drive the same engine, and devmobasa's Window Switcher covers Alt+Tab for minimized windows (native `cycle_next` can't see them).
- **Optional titlebar buttons.** With hyprbars, floating windows get close/minimize/maximize wired to the same minimize engine — not just a hover close button.

## Companion plugins — the full desktop experience

AppDock is one leg of a three-plugin desktop. Each plugin owns one layer — no overlap, no duplicated keybinds — and the switcher and titlebars ride on AppDock's minimize engine:

- [**Floating Window Mode**](https://github.com/jwm3000/omarchy-windows) (jwm3000) — **the floating layer**: float windows freely, aero-snap them to screen edges
- [**Window Switcher**](https://github.com/devmobasa/omarchy-window-switcher) (devmobasa) — **the keyboard layer**: MRU Alt+Tab list that includes minimized windows, which native `cycle_next` cannot see
- [**AppDock**](https://github.com/gdeyoung/omarchy-appdock) — **the task-manager layer**: dock icons, minimize/restore, titlebar buttons
- [**hyprbars**](https://github.com/hyprwm/hyprland-plugins/tree/main/hyprbars) (optional) — native titlebar close/minimize/maximize buttons wired to the same engine; see `docs/build-hyprbars.md`

Install all three and Omarchy behaves like a conventional desktop when you reach for the mouse, and a tiling WM when you stay on the keyboard.

## Requirements

- Omarchy 4.x with Hyprland 0.56.x
- hyprbars.so for the titlebar buttons — optional; the dock itself works without it (see `docs/build-hyprbars.md`)

## Install

Install a **pinned release** (recommended — you get an immutable snapshot and can review every file before anything runs):

```bash
curl -fsSL https://github.com/gdeyoung/omarchy-appdock/archive/refs/tags/v0.3.2.tar.gz | tar xz -C /tmp
less /tmp/omarchy-appdock-0.3.2/install.sh   # review before running — it's your machine
/tmp/omarchy-appdock-0.3.2/install.sh
omarchy restart shell
```

Or from a pinned tag with git:

```bash
git clone --depth 1 --branch v0.3.2 https://github.com/gdeyoung/omarchy-appdock.git
cd omarchy-appdock
./install.sh
omarchy restart shell
```

Or from the plugin marketplace (plugins.omarchy.org), which clones the whole repository into the plugin directory: every file the dock itself runs ships inside the repository — the minimize script under `bin/` — so the dock needs no installer. `install.sh` adds what the widget cannot carry: the titlebar buttons and the Super+Minus / Super+0 keybindings.

The installer:
1. Copies the dock widget (with `MenuOverlay.qml`, `MenuOwner.js`, `Probe.js` and `bin/appdock-minimize`) to `~/.config/omarchy/plugins/gdeyoung.appdock/`
2. Installs `omarchy-minimize-window.sh` / `omarchy-restore-window.sh` to `~/.local/bin/`
3. Installs `~/.config/hypr/appdock.lua` (titlebars + buttons) and adds `require("hypr.appdock")` to your hyprland config
4. Enables the widget and places it after the workspace numbers
5. Prints keybinding hints (Super+Minus minimize / Super+0 restore)

Non-destructive: existing files are backed up with `.bak.<timestamp>` suffixes. Runs as your own user — sudo is not required, and the installer exits if started as root.

## Security

Runtime state (origin workspaces, window thumbnails) lives only in `$XDG_RUNTIME_DIR/hyprland-minimizer/` — an owner-only directory (`0700`, files `0600`) that systemd wipes at logout. Nothing is written to `/tmp`, and no privileged operation ever trusts shared temp state.

The sidecar is written **atomically**: each file is written to a temporary file in the same directory, flushed, fsynced and then renamed over the target. The minimize script runs under a hard deadline (10 s), so it can be killed at any instant — with an atomic write the file on disk is then always either the previous complete version or the new complete one, never a truncated one, and no other window's record is lost. The recovery state is persisted before the optional thumbnail is taken, so a deadline during the capture costs only the picture.

The minimize/restore scripts pass all data into Python as argv — window titles and addresses are never interpolated into source code — and they never need root. The installer writes only inside `$HOME` (scope documented in its header) and never modifies sudoers or system units.

## How it works

Hyprland 0.56 has no native minimize. AppDock implements the community pattern:

1. **Minimize** = move the window to the hidden `special:minimized` workspace
   (`hl.dsp.window.move({ window = "address:...", workspace = "special:minimized", follow = false })`)
2. A **sidecar** at `$XDG_RUNTIME_DIR/hyprland-minimizer/state.json` records each
   window's origin workspace — that's what makes docks per-workspace. It is
   written atomically, as the first thing after the move; the optional
   `grim` thumbnail is taken after it
3. **Restore** = move it back with `follow = true`, then focus it
4. The dock widget watches both the compositor's toplevel list (live windows)
   and the sidecar (origins) — everything updates reactively

## Troubleshooting

- **Dock doesn't appear after editing DockWidget.qml** — bar widgets don't
  re-instantiate on hot-reload; run `omarchy restart shell`
- **Icons show letters instead of app icons** — the desktop entry didn't match;
  the widget falls back through class → StartupWMClass → heuristic → PID→exe
- **A minimized window feels "lost"** — click its dimmed icon in the dock, or
  press Super+0; unknown-origin windows appear on every workspace by design

## Files

| Repo file | Installs to |
|---|---|
| `DockWidget.qml` + `MenuOverlay.qml` + `MenuOwner.js` + `Probe.js` + `manifest.json` | `~/.config/omarchy/plugins/gdeyoung.appdock/` |
| `bin/appdock-minimize` | `~/.config/omarchy/plugins/gdeyoung.appdock/bin/appdock-minimize` (the path the widget runs — the same relative path the repository ships, so a marketplace install needs no installer) and `~/.local/bin/omarchy-minimize-window.sh` |
| `bin/appdock-restore` | `~/.local/bin/omarchy-restore-window.sh` and `~/.config/omarchy/plugins/gdeyoung.appdock/omarchy-restore-window.sh` |
| `hypr/appdock.lua` | `~/.config/hypr/appdock.lua` |
| `docs/build-hyprbars.md` | (reference only) |

## Uninstall

```bash
omarchy plugin disable gdeyoung.appdock
# Remove the dock from the bar layout: edit ~/.config/omarchy/shell.json
# and delete "gdeyoung.appdock" from the left-section array
rm -rf ~/.config/omarchy/plugins/gdeyoung.appdock
rm -f ~/.local/bin/omarchy-minimize-window.sh ~/.local/bin/omarchy-restore-window.sh
rm -f ~/.config/hypr/appdock.lua
# Remove the AppDock line from ~/.config/hypr/hyprland.lua:
#   require("hypr.appdock")
# If you added the Super+Minus / Super+0 binds to ~/.config/hypr/bindings.lua, remove those too.
omarchy restart shell
```

Backups made by the installer (`*.bak.<timestamp>`) can be restored over the live files, or simply deleted.

## Changelog

### v0.3.2

- The minimize script persists its recovery state **atomically, before the
  optional thumbnail** (marketplace review #16295). v0.3.1 put a hard
  deadline on that script, so it can be killed at any instant — and it
  moved the window to `special:minimized`, took the `grim` thumbnail, and
  only then rewrote `state.json` and `history.txt` in place (truncate and
  rewrite). A kill in that window left the window minimized with no origin
  on record, or cut the sidecar mid-write and took every *other* minimized
  window's origin with it. Both files are now written to a temporary file in
  the same directory, flushed and fsynced, then renamed over the target
  (`os.replace`): at any instant the file on disk is either the previous
  complete version or the new complete one, never a truncated one. The
  persist is the first thing after the move succeeds and the thumbnail comes
  after it, so a deadline that lands during the capture costs only the
  picture — the entry already names the file, and the restore side removes
  it only if it exists. `bin/appdock-restore` writes the sidecar back
  through the same helper.
- A re-run is safe. If the script is killed between the move and the
  persist, running it again for the same window finds it already on
  `special:minimized`, where the compositor no longer knows where it came
  from: the origin on record is kept, or recorded as unknown when there is
  none (the dock then shows the window on every workspace) — never
  `special:minimized` itself, which no dock shows. The window is not moved a
  second time.
- A window on a second monitor could not be minimized: `hyprctl` reports a
  window's monitor as an id (an integer), the script read it as an object,
  and the run died before the window moved. The monitor is recorded as the
  id it is.
- Tests: `node --test tests/` runs the real minimize and restore scripts
  against a stub `hyprctl`/`grim` and kills them at each instant named above
  (`tests/sidecar.test.mjs`).

### v0.3.1

- Every one-shot Process runs under a hard deadline (`Probe.js`, `timeout -k 1`;
  marketplace review #16029 on a sibling plugin). The plugin's three Processes
  — the right-click menu's `hyprctl cursorpos` read, the PID→exe batch behind
  an icon whose class matches no desktop entry, and the minimize script behind
  a dock click — ran bare, so a helper hung on an IPC socket that was not
  answering kept its Process `running` forever: the icon fallback's
  `exeProbe.running` guard then never let the next batch start, and the next
  right-click or minimize waited on the dead one. A stalled run is TERM'd then
  KILL'd with its descendants, exits 124 or 137 (or `code 9` with exit status
  1, the engine's report of the KILL), and `running` clears on process death,
  so the guards re-arm by themselves. The exe batch is now resolved in
  `onExited`, with the exit code in hand: a killed run's output may be cut
  mid-line, so none of it is applied, and its pids are queued again one
  deadline later (before, a pid the run never reached was cached as "no exe"
  for the life of the shell). Exit codes and deadline counts are in
  `omarchy-shell gdeyoung.appdock status` under `probe`. Nothing in the plugin
  is long-lived: the window list and the sidecar arrive through Quickshell's
  Hyprland module and a `FileView`, not a process. Deadlines: 2 s for the two
  reads (5–6 ms measured), 10 s for the minimize click — fire-and-forget, so
  nothing retries it, and its script ends with a grim thumbnail that scales
  with the window (0.5 s at 1080p; ~0.6 s for the whole script).
- Fixed the minimize click on marketplace installs. The widget resolved its
  companion script as `omarchy-minimize-window.sh` beside itself — a name only
  `install.sh` ever created; the repository never shipped it — so on an
  `omarchy plugin add` install the click ran a file that did not exist (exit
  127) and the window never moved. The widget now resolves `bin/appdock-minimize`,
  the path the repository ships, and `install.sh` plants it at that same path.
- `install.sh` now copies `MenuOverlay.qml` and `MenuOwner.js`, which
  `DockWidget.qml` has imported since the v0.3.0 right-click menu, into the
  plugin directory. The manual installer had left the two files out, so a
  `DockWidget.qml` installed by it could not load (`omarchy plugin add` was
  unaffected — it installs the whole repository).

## License

MIT — see [LICENSE](LICENSE).
