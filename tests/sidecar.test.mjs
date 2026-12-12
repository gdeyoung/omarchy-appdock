#!/usr/bin/env node
// sidecar.test.mjs — the minimizer sidecar survives a kill (v0.3.2).
//
// Marketplace review #16295 (against v0.3.1): the minimize script moved the
// window to special:minimized and THEN rewrote the sidecar in place
// (O_TRUNC + write) with the optional grim thumbnail in between. v0.3.1
// added a hard deadline to that script, so the deadline can land anywhere
// in it: the window ends up minimized with no origin on record, or the
// sidecar is truncated mid-write and every other minimized window's origin
// goes with it.
//
// These tests run the REAL scripts (bin/appdock-minimize, bin/appdock-restore)
// against a stub hyprctl/grim and a temporary $XDG_RUNTIME_DIR, so the
// behaviour under test is the shipped behaviour, not a copy of it. The stubs
// can kill the run at chosen instants (right after the move, during the
// thumbnail capture, on the rename of a sidecar file).
//
// Pinned:
//   1. the recovery state is persisted ATOMICALLY — a temp file in the same
//      directory, fsync, then os.replace — for state.json AND history.txt,
//   2. the persist happens BEFORE the optional thumbnail,
//   3. a kill anywhere leaves either the previous complete file or the new
//      complete one — never a truncated one — and never damages another
//      window's entry,
//   4. a re-run for a window that is already on special:minimized keeps the
//      origin on record (or records none) and never saves special:minimized
//      as the origin,
//   5. the restore side tolerates a missing thumbnail,
//   6. a window on a second monitor still minimizes (hyprctl reports the
//      monitor as an id, not as an object).
//
// Run: node --test tests/sidecar.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const minimizeScript = path.join(root, "bin", "appdock-minimize");
const restoreScript = path.join(root, "bin", "appdock-restore");

// The real interpreter the stubs use (the stub python3 execs it).
const realPython = (() => {
  if (existsSync("/usr/bin/python3")) return "/usr/bin/python3";
  const found = spawnSync("bash", ["-c", "command -v python3"], { encoding: "utf8" }).stdout.trim();
  return found || "/usr/bin/python3";
})();

// --- the stubs -----------------------------------------------------------------

// hyprctl: the client list lives in a file the test owns; a dispatch of
// hl.dsp.window.move is applied to it, so a killed run leaves the window on
// special:minimized, exactly like the compositor would.
const HYPRCTL_STUB = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$APPDOCK_TEST_LOG"

if [ "\${1:-}" = "clients" ]; then
    cat "$APPDOCK_TEST_CLIENTS"
    exit 0
fi
if [ "\${1:-}" = "activeworkspace" ]; then
    printf '{"id": 7, "name": "7"}\\n'
    exit 0
fi
if [ "\${1:-}" = "activewindow" ]; then
    printf '{"address": "0xabc123"}\\n'
    exit 0
fi
if [ "\${1:-}" = "dispatch" ]; then
    spec="\${2:-}"
    addr=$(printf '%s' "$spec" | sed -n 's/.*address:\\(0x[0-9a-fA-F]*\\).*/\\1/p')
    ws=$(printf '%s' "$spec" | sed -n 's/.*workspace = "\\([^"]*\\)".*/\\1/p')
    if [ -n "$addr" ] && [ -n "$ws" ]; then
        "$APPDOCK_TEST_PY" "$APPDOCK_TEST_APPLY" "$APPDOCK_TEST_CLIENTS" "$addr" "$ws"
    fi
    if [ "\${APPDOCK_TEST_KILL:-}" = "after-move" ]; then
        kill -9 "$PPID"   # the deadline lands right after the move
        sleep 2
    fi
fi
exit 0
`;

// grim: the optional capture. It snapshots the sidecar as it finds it (so
// the test can tell whether the state was already persisted when the
// capture started) and can kill the run instead of taking a picture.
const GRIM_STUB = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$APPDOCK_TEST_LOG"
cp "$APPDOCK_TEST_RUNTIME/hyprland-minimizer/state.json" "$APPDOCK_TEST_SNAPSHOT" 2>/dev/null || true
if [ "\${APPDOCK_TEST_KILL:-}" = "during-grim" ]; then
    kill -9 "$PPID"   # the deadline lands during the capture: no picture
    exit 0
fi
printf 'fake-png' > "\${3:-/dev/null}"
exit 0
`;

// python3 with os.replace wrapped, so a SIGKILL can land exactly on the
// rename of one sidecar file.
const PYTHON_STUB = `#!/usr/bin/env bash
set -euo pipefail
# the scripts run "python3 - <args>": drop the program-name dash so the
# arguments keep their positions under -c
if [ "\${1:-}" = "-" ]; then shift; fi
exec "$APPDOCK_TEST_PY" -c '
import os, signal, sys
real_replace = os.replace
target = os.environ.get("APPDOCK_TEST_REPLACE_TARGET", "")
when = os.environ.get("APPDOCK_TEST_KILL", "")
def replace(src, dst, *a, **k):
    hit = bool(target) and str(dst).endswith(target)
    if hit and when == "replace-before":
        os.kill(os.getpid(), signal.SIGKILL)
    out = real_replace(src, dst, *a, **k)
    if hit and when == "replace-after":
        os.kill(os.getpid(), signal.SIGKILL)
    return out
os.replace = replace
exec(compile(sys.stdin.read(), "<appdock-script>", "exec"))
' "$@"
`;

// apply.py: the stub compositor's move.
const APPLY_PY = `import json, sys
path, addr, ws = sys.argv[1], sys.argv[2], sys.argv[3]
clients = json.load(open(path))
for c in clients:
    if c.get("address") == addr:
        c["workspace"] = {"id": -1 if ws.startswith("special:") else int(ws), "name": ws}
json.dump(clients, open(path, "w"))
`;

// --- the scenario --------------------------------------------------------------

const ADDRESS = "0xabc123";
const OTHER = "0xfeed01";          // somebody else's minimized window
// the thumbnail's name is deterministic: the address without its x
const THUMB_NAME = `thumb_${ADDRESS.replace("x", "")}.png`;
const SEED_STATE = `{\n  "${OTHER}": {\n    "workspace": "3",\n    "monitor": "0",\n    "thumb": "/run/user/1000/hyprland-minimizer/thumb_feed01.png"\n  }\n}\n`;
const SEED_HISTORY = `${OTHER}\n`;

function scenario({ clients = [], state = SEED_STATE, history = SEED_HISTORY, env = {} } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "appdock-sidecar-"));
  const stubs = path.join(dir, "stubs");
  const runtime = path.join(dir, "run");
  const sidecar = path.join(runtime, "hyprland-minimizer");
  mkdirSync(stubs);
  mkdirSync(runtime);
  mkdirSync(sidecar);

  const write = (name, body) => {
    const file = path.join(stubs, name);
    writeFileSync(file, body);
    chmodSync(file, 0o755);
    return file;
  };
  write("hyprctl", HYPRCTL_STUB);
  write("grim", GRIM_STUB);
  write("python3", PYTHON_STUB);
  const apply = path.join(dir, "apply.py");
  writeFileSync(apply, APPLY_PY);

  const clientsPath = path.join(dir, "clients.json");
  writeFileSync(clientsPath, JSON.stringify(clients));
  if (state !== null) writeFileSync(path.join(sidecar, "state.json"), state);
  if (history !== null) writeFileSync(path.join(sidecar, "history.txt"), history);

  const fullEnv = {
    ...process.env,
    PATH: `${stubs}${path.delimiter}${process.env.PATH}`,
    XDG_RUNTIME_DIR: runtime,
    APPDOCK_TEST_CLIENTS: clientsPath,
    APPDOCK_TEST_LOG: path.join(dir, "calls.log"),
    APPDOCK_TEST_PY: realPython,
    APPDOCK_TEST_APPLY: apply,
    APPDOCK_TEST_RUNTIME: runtime,
    APPDOCK_TEST_SNAPSHOT: path.join(dir, "state-at-capture.json"),
    ...env,
  };

  return {
    dir, sidecar, clientsPath, env: fullEnv,
    clients: () => JSON.parse(readFileSync(clientsPath, "utf8")),
    state: () => JSON.parse(readFileSync(path.join(sidecar, "state.json"), "utf8")),
    rawState: () => readFileSync(path.join(sidecar, "state.json"), "utf8"),
    rawHistory: () => readFileSync(path.join(sidecar, "history.txt"), "utf8"),
    history: () => readFileSync(path.join(sidecar, "history.txt"), "utf8").split("\n").filter((l) => l.trim()),
    capture: () => (existsSync(fullEnv.APPDOCK_TEST_SNAPSHOT)
      ? JSON.parse(readFileSync(fullEnv.APPDOCK_TEST_SNAPSHOT, "utf8"))
      : null),
    calls: () => (existsSync(fullEnv.APPDOCK_TEST_LOG)
      ? readFileSync(fullEnv.APPDOCK_TEST_LOG, "utf8").split("\n").filter((l) => l.trim())
      : []),
    sidecarFiles: () => readdirSync(sidecar).sort(),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const runScript = (script, args, env) =>
  spawnSync("/bin/bash", [script, ...args], { encoding: "utf8", env, timeout: 20000 });

const windowOn = (workspace, monitor = 0, address = ADDRESS) => ({
  address, mapped: true, hidden: false,
  workspace: { id: workspace === "special:minimized" ? -1 : Number(workspace), name: workspace },
  monitor, class: "kitty", title: "Terminal",
});

// --- the sidecar entry ---------------------------------------------------------

test("a window on a second monitor still minimizes: hyprctl reports the monitor as an id", (t) => {
  const s = scenario({ clients: [windowOn("3", 1)] });
  t.after(() => s.cleanup());
  const r = runScript(minimizeScript, [ADDRESS], s.env);
  assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}: ${r.stderr}`);
  const entry = s.state()[ADDRESS];
  assert.ok(entry, "no sidecar entry for the minimized window");
  assert.equal(entry.workspace, "3");
  // The monitor is an id in hyprctl's JSON (an int), not an object: reading
  // it as an object raised AttributeError and killed the run before the
  // window was moved.
  assert.equal(entry.monitor, "1", `monitor recorded as ${JSON.stringify(entry.monitor)}`);
});

// --- a clean run ----------------------------------------------------------------

test("a clean minimize persists the origin first and captures the thumbnail after", (t) => {
  const s = scenario({ clients: [windowOn("3")] });
  t.after(() => s.cleanup());
  const r = runScript(minimizeScript, [ADDRESS], s.env);
  assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}: ${r.stderr}`);
  assert.match(r.stdout, /Minimized: Terminal \(0xabc123\)/);

  const state = s.state();
  assert.equal(state[ADDRESS].workspace, "3");
  assert.equal(state[ADDRESS].monitor, "0");
  assert.match(state[ADDRESS].thumb, new RegExp(`hyprland-minimizer/${THUMB_NAME}$`));
  assert.equal(state[OTHER].workspace, "3", "the other window's entry was damaged");
  assert.deepEqual(s.history(), [ADDRESS, OTHER]);

  // The picture is taken AFTER the state is safe: the stub grim snapshots
  // the sidecar as it finds it.
  const atCapture = s.capture();
  assert.ok(atCapture, "grim never ran");
  assert.equal(atCapture[ADDRESS]?.workspace, "3", "the thumbnail was captured before the state was persisted");

  assert.equal(existsSync(state[ADDRESS].thumb), true, "no thumbnail");
  for (const file of ["state.json", "history.txt", THUMB_NAME])
    assert.equal(statSync(path.join(s.sidecar, file)).mode & 0o777, 0o600, `${file} is not owner-only`);
  // a clean run leaves nothing behind
  assert.deepEqual(s.sidecarFiles(), ["history.txt", "state.json", THUMB_NAME].sort());
});

// --- killed between the move and the persist ------------------------------------

test("a kill between the move and the persist leaves the sidecar exactly as it was", (t) => {
  const s = scenario({ clients: [windowOn("3")], env: { APPDOCK_TEST_KILL: "after-move" } });
  t.after(() => s.cleanup());
  const r = runScript(minimizeScript, [ADDRESS], s.env);
  assert.notEqual(r.status, 0, "the run was supposed to be killed");
  // The window moved — the stub compositor applied it — but nothing was
  // written: both files are byte-for-byte what they were.
  assert.equal(s.clients()[0].workspace.name, "special:minimized");
  assert.equal(s.rawState(), SEED_STATE, "state.json was changed by a run that never persisted");
  assert.equal(s.rawHistory(), SEED_HISTORY, "history.txt was changed by a run that never persisted");
});

test("a re-run after that kill records no origin — never special:minimized — and keeps the other window", (t) => {
  const s = scenario({ clients: [windowOn("3")], env: { APPDOCK_TEST_KILL: "after-move" } });
  t.after(() => s.cleanup());
  assert.notEqual(runScript(minimizeScript, [ADDRESS], s.env).status, 0);

  // The second run finds the window already on special:minimized. The real
  // origin is gone with the killed run, so it is recorded as unknown — the
  // dock then shows the window on every workspace and restore falls back to
  // the active one. Saving special:minimized would hide it from every dock.
  const r = runScript(minimizeScript, [ADDRESS], { ...s.env, APPDOCK_TEST_KILL: "" });
  assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}: ${r.stderr}`);
  const state = s.state();
  assert.ok(state[ADDRESS], "no entry for the re-run window");
  assert.equal(state[ADDRESS].workspace, "", `origin recorded as ${JSON.stringify(state[ADDRESS].workspace)}`);
  assert.equal(state[OTHER].workspace, "3", "the other window's entry was damaged");
  assert.deepEqual(s.history(), [ADDRESS, OTHER]);
});

test("a re-run for a window that is already minimized keeps the origin on record", (t) => {
  // The window was minimized before (its origin is in the sidecar) and the
  // run is repeated — the dock icon clicked twice, or a keybind pressed
  // while the first run was still in its thumbnail.
  const seeded = JSON.stringify({
    [ADDRESS]: { workspace: "4", monitor: "1", thumb: `/run/user/1000/hyprland-minimizer/${THUMB_NAME}` },
    [OTHER]: { workspace: "3", monitor: "0", thumb: "/run/user/1000/hyprland-minimizer/thumb_feed01.png" },
  }, null, 2) + "\n";
  const s = scenario({ clients: [windowOn("special:minimized")], state: seeded, history: `${OTHER}\n${ADDRESS}\n` });
  t.after(() => s.cleanup());
  const r = runScript(minimizeScript, [ADDRESS], s.env);
  assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}: ${r.stderr}`);
  assert.equal(s.state()[ADDRESS].workspace, "4", "the origin on record was overwritten");
  assert.equal(s.state()[ADDRESS].monitor, "1");
  assert.equal(s.state()[OTHER].workspace, "3");
  // the window is not moved again, but it is the most recent one
  assert.equal(s.calls().filter((c) => c.startsWith("dispatch")).length, 0, s.calls().join("\n"));
  assert.deepEqual(s.history(), [ADDRESS, OTHER]);
});

// --- the kill lands in the write ------------------------------------------------

test("a kill during the thumbnail costs only the thumbnail", (t) => {
  const s = scenario({ clients: [windowOn("3")], env: { APPDOCK_TEST_KILL: "during-grim" } });
  t.after(() => s.cleanup());
  const r = runScript(minimizeScript, [ADDRESS], s.env);
  assert.notEqual(r.status, 0, "the run was supposed to be killed");
  const state = s.state();
  assert.equal(state[ADDRESS].workspace, "3", "the origin was not persisted before the capture");
  assert.equal(state[OTHER].workspace, "3", "the other window's entry was damaged");
  assert.deepEqual(s.history(), [ADDRESS, OTHER]);
  assert.equal(existsSync(state[ADDRESS].thumb), false, "the picture should have been lost with the run");
});

test("the restore side tolerates a missing thumbnail", (t) => {
  const s = scenario({ clients: [windowOn("3")], env: { APPDOCK_TEST_KILL: "during-grim" } });
  t.after(() => s.cleanup());
  assert.notEqual(runScript(minimizeScript, [ADDRESS], s.env).status, 0);
  assert.equal(existsSync(s.state()[ADDRESS].thumb), false, "the picture should be missing");

  const r = runScript(restoreScript, [], s.env);
  assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}: ${r.stderr}`);
  assert.match(r.stdout, /Restored: 0xabc123 -> workspace 3/);
  assert.ok(s.calls().some((c) => c.includes('workspace = "3"')), s.calls().join("\n"));
  // only the restored window's entry is gone
  assert.deepEqual(Object.keys(s.state()), [OTHER]);
  assert.deepEqual(s.history(), [OTHER]);
});

test("a kill on the rename of state.json leaves the previous complete file", (t) => {
  const s = scenario({
    clients: [windowOn("3")],
    env: { APPDOCK_TEST_KILL: "replace-before", APPDOCK_TEST_REPLACE_TARGET: "state.json" },
  });
  t.after(() => s.cleanup());
  const r = runScript(minimizeScript, [ADDRESS], s.env);
  assert.notEqual(r.status, 0, "the run was supposed to be killed");
  assert.equal(s.rawState(), SEED_STATE, "state.json was damaged");
  assert.equal(s.rawHistory(), SEED_HISTORY, "history.txt was damaged");
  // A temp file may be left behind, but nothing shadows the real files.
  for (const f of s.sidecarFiles())
    if (f !== "state.json" && f !== "history.txt")
      assert.match(f, /\.tmp$/, `unexpected file in the sidecar: ${f}`);
});

test("a kill on the rename of history.txt leaves state.json new and history.txt old — both complete", (t) => {
  const s = scenario({
    clients: [windowOn("3")],
    env: { APPDOCK_TEST_KILL: "replace-before", APPDOCK_TEST_REPLACE_TARGET: "history.txt" },
  });
  t.after(() => s.cleanup());
  const r = runScript(minimizeScript, [ADDRESS], s.env);
  assert.notEqual(r.status, 0, "the run was supposed to be killed");
  assert.equal(s.state()[ADDRESS].workspace, "3", "state.json should carry the new entry");
  assert.equal(s.state()[OTHER].workspace, "3");
  assert.equal(s.rawHistory(), SEED_HISTORY, "history.txt should be the previous complete file");
});

test("a kill right after the rename of state.json leaves the new complete file", (t) => {
  const s = scenario({
    clients: [windowOn("3")],
    env: { APPDOCK_TEST_KILL: "replace-after", APPDOCK_TEST_REPLACE_TARGET: "state.json" },
  });
  t.after(() => s.cleanup());
  const r = runScript(minimizeScript, [ADDRESS], s.env);
  assert.notEqual(r.status, 0, "the run was supposed to be killed");
  assert.equal(s.state()[ADDRESS].workspace, "3");
  assert.equal(s.state()[OTHER].workspace, "3");
  assert.equal(s.rawHistory(), SEED_HISTORY);
});

// --- the shape of the write -----------------------------------------------------

test("both scripts write state.json and history.txt through one atomic helper, never with O_TRUNC", () => {
  for (const script of [minimizeScript, restoreScript]) {
    const src = readFileSync(script, "utf8");
    const what = path.basename(script);
    assert.match(src, /def atomic_write\(path, data\):/, `${what}: no atomic_write(path, data) helper`);
    assert.match(src, /tempfile\.mkstemp\(dir=os\.path\.dirname\(path\)/, `${what}: the temp file is not created in the target's directory`);
    assert.match(src, /os\.fsync\(/, `${what}: the temp file is not fsynced`);
    assert.match(src, /os\.replace\(tmp, path\)/, `${what}: the temp file is not renamed over the target`);
    assert.doesNotMatch(src, /O_TRUNC/, `${what}: an in-place rewrite can truncate the sidecar mid-write`);
    assert.match(src, /atomic_write\(state_file,/, `${what}: state.json is not written through the helper`);
    assert.match(src, /atomic_write\(history_file,/, `${what}: history.txt is not written through the helper`);
  }
});

test("the recovery state is persisted before the thumbnail is captured", () => {
  const src = readFileSync(minimizeScript, "utf8");
  const persist = src.indexOf("atomic_write(state_file,");
  const capture = src.indexOf('["grim"');
  assert.ok(persist > 0, "state.json is not persisted through the helper");
  assert.ok(capture > 0, "the grim call was not found");
  assert.ok(persist < capture, "the thumbnail is captured before the state is persisted");
});

// --- the release ----------------------------------------------------------------

test("v0.3.2: the manifest is bumped and the README names the marketplace review", () => {
  assert.equal(JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8")).version, "0.3.2");
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  assert.match(readme, /### v0\.3\.2/);
  assert.match(readme, /#16295/);
  assert.match(readme, /atomic/i);
});
