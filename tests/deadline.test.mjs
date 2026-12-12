#!/usr/bin/env node
// deadline.test.mjs — every one-shot Process has a hard deadline (v0.3.1).
//
// Marketplace review (#16029, found on a sibling plugin) blocks plugins whose
// one-shot processes run without a hard deadline: a stalled helper keeps its
// Process "running" forever, and the `exeProbe.running` guard (and the cursor
// kill-and-restart guard, and the minimize click that waits for the previous
// run to die) never lets the next one start. AppDock has no timer tick — its
// three Processes are a right-click read (`hyprctl cursorpos`), the PID→exe
// batch behind an icon lookup, and the minimize script behind a click — and
// all three now go through timeout(1). These tests pin the contract:
//   1. every Process command is built through Probe.js (timeout -k 1 <s> …),
//   2. a stalled helper is TERM'd at its deadline and KILL'd a second later,
//      together with every descendant it spawned,
//   3. a run that hit its deadline never looks like a success (non-zero exit),
//      its exit is recorded, and the counters tell a deadline from a failure,
//   4. a killed exe batch caches nothing (a cut line is never an icon name)
//      and its pids are queued again one deadline later — a helper that fails
//      at once is retried at that cadence, never in a loop,
//   5. the real commands finish far inside their deadlines.
// Run: node --test tests/deadline.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TIMEOUT = "/usr/bin/timeout";
const qmlFiles = readdirSync(root).filter((f) => f.endsWith(".qml")).sort();
const widgetQml = readFileSync(path.join(root, "DockWidget.qml"), "utf8");

// Probe.js is a QML JS library (`.pragma library`), not an ES module: evaluate
// it the way the QML engine does — one shared, stateless scope.
const Probe = vm.createContext({});
vm.runInContext(
  readFileSync(path.join(root, "Probe.js"), "utf8").replace(/^\.pragma library\s*$/m, ""),
  Probe, { filename: "Probe.js" });

// Probe.js is evaluated in its own realm, so its arrays carry another
// Array.prototype; copy them into this one before a strict deepEqual.
const argv = (a) => [...a];
const json = (v) => JSON.parse(JSON.stringify(v));
const run = (argv_, timeout = 20_000, env = process.env) =>
  spawnSync(argv_[0], argv_.slice(1), { encoding: "utf8", timeout, env });

const withScript = (source, fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), "appdock-deadline-"));
  const file = path.join(dir, "probe.sh");
  writeFileSync(file, source);
  try {
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const survivors = (marker) => {
  for (let i = 0; i < 20; i++) {
    const left = spawnSync("/usr/bin/pgrep", ["-f", marker], { encoding: "utf8" }).stdout.trim();
    if (left === "") return "";
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  return spawnSync("/usr/bin/pgrep", ["-f", marker], { encoding: "utf8" }).stdout.trim();
};

// --- the commands the widget starts ---------------------------------------------
test("Probe.wrap: timeout(1) with --kill-after goes in front of the argv", () => {
  assert.deepEqual(argv(Probe.wrap(2000, ["hyprctl", "cursorpos"])),
    [TIMEOUT, "-k", "1", "2", "hyprctl", "cursorpos"]);
  // whole seconds, rounded up: a 2.5 s deadline must not shorten to 2
  assert.deepEqual(argv(Probe.wrap(2500, ["bash", "-c", "true"])),
    [TIMEOUT, "-k", "1", "3", "bash", "-c", "true"]);
});

test("Probe.script: /bin/bash, the script path, then the script's own arguments (the minimize form)", () => {
  assert.deepEqual(argv(Probe.script(10000, "/p/omarchy-minimize-window.sh", ["0xabc"])),
    [TIMEOUT, "-k", "1", "10", "/bin/bash", "/p/omarchy-minimize-window.sh", "0xabc"]);
  assert.deepEqual(argv(Probe.script(3000, "/p/x.sh")),
    [TIMEOUT, "-k", "1", "3", "/bin/bash", "/p/x.sh"]);
});

test("deadlines: whole seconds, at least 2 s; the click actions get 5 s or more; the event-time reads stay short", () => {
  for (const [which, ms] of Object.entries(Probe.DEADLINE_MS)) {
    assert.ok(Number.isInteger(ms) && ms % 1000 === 0, `${which}: ${ms} is not whole seconds`);
    assert.ok(ms >= 2000, `${which}: ${ms} ms is under the 2 s floor`);
  }
  assert.deepEqual(Object.keys(Probe.DEADLINE_MS).sort(), ["cursor", "exe", "minimize"]);
  // A user action (minimize) is fire-and-forget: nothing retries it, and its
  // script ends with a grim thumbnail that scales with the window — give it
  // room. The two reads run on a right-click / an icon lookup: the next one
  // waits for this one, so they must not be allowed to sit for long.
  assert.ok(Probe.DEADLINE_MS.minimize >= 5000, "minimize: a fire-and-forget user action needs at least 5 s");
  for (const which of ["cursor", "exe"])
    assert.ok(Probe.DEADLINE_MS[which] <= 3000, `${which}: ${Probe.DEADLINE_MS[which]} ms is too long for a read that gates the next one`);
});

// --- the deadline itself --------------------------------------------------------
test("a stalled probe is terminated at its deadline, with every descendant, and reports failure", () => {
  const marker = `appdock-deadline-test-${process.pid}`;
  withScript(
    `#!/bin/bash
# a helper that hangs, with a child of its own hanging alongside
exec -a ${marker} /usr/bin/sleep 30 &
wait
`, (file) => {
    const t0 = Date.now();
    const r = run(Probe.script(1000, file));
    const ms = Date.now() - t0;
    assert.equal(r.status, 124, `exit ${r.status} signal ${r.signal}: a stalled run must not look like a success`);
    assert.ok(ms >= 900 && ms < 5000, `deadline 1 s + 1 s grace, the run took ${ms} ms`);
    assert.equal(survivors(marker), "", `a descendant of the stalled probe survived: ${survivors(marker)}`);
  });
});

test("a helper that ignores TERM is KILL'd a second after the deadline, with every descendant", () => {
  const marker = `appdock-deadline-stubborn-${process.pid}`;
  withScript(
    `#!/bin/bash
# ignores TERM: the kill-after has to do it
trap '' TERM
exec -a ${marker} /usr/bin/sleep 30 &
wait
`, (file) => {
    const t0 = Date.now();
    const r = run(Probe.script(1000, file));
    const ms = Date.now() - t0;
    // timeout sends the KILL to its whole process group, itself included, so a
    // direct parent (Quickshell's Process) sees it die by SIGKILL — reported as
    // exit code 9 with CrashExit; a shell would print 137 for the same death.
    assert.ok(r.status === 137 || (r.status === null && r.signal === "SIGKILL"),
      `exit ${r.status} signal ${r.signal}`);
    assert.ok(ms >= 1900 && ms < 6000, `deadline 1 s + 1 s kill grace, the run took ${ms} ms`);
    assert.equal(survivors(marker), "", `a descendant survived the KILL: ${survivors(marker)}`);
  });
});

test("a healthy command passes through untouched: same output, exit 0", () => {
  // printf turns \t into the TAB the widget's parser splits on
  withScript(`#!/bin/bash\nprintf '123\\t/usr/bin/firefox\\n'\n`, (file) => {
    const r = run(Probe.script(3000, file));
    assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}`);
    assert.equal(r.stdout, "123\t/usr/bin/firefox\n");
    assert.equal(r.stderr, "");
  });
});

// --- the real commands, started the way the widget starts them -------------------
// hyprctl finds its socket through HYPRLAND_INSTANCE_SIGNATURE; without a
// Hyprland session the reads are skipped, not failed. Everything here is
// read-only: cursorpos, the client list, readlink on /proc. The minimize
// script itself moves a window and is sized from its parts (see its deadline's
// basis in Probe.js); only its read-only part runs here.
const quickshellLike = process.env.HYPRLAND_INSTANCE_SIGNATURE
  ? { HOME: process.env.HOME, PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, HYPRLAND_INSTANCE_SIGNATURE: process.env.HYPRLAND_INSTANCE_SIGNATURE }
  : null;
const within = (r, ms, deadlineMs, what) => {
  assert.equal(r.status, 0, `${what}: exit ${r.status} signal ${r.signal}: ${r.stderr.trim()}`);
  assert.ok(ms * 5 < deadlineMs, `${what}: ${ms} ms against a ${deadlineMs} ms deadline (want >= 5x headroom)`);
};

test("hyprctl cursorpos finishes inside its deadline, with output the widget's regex accepts", (t) => {
  if (!quickshellLike) t.skip("no Hyprland session (HYPRLAND_INSTANCE_SIGNATURE unset)");
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    const r = run(Probe.wrap(Probe.DEADLINE_MS.cursor, ["hyprctl", "cursorpos"]), 20_000, quickshellLike);
    within(r, Date.now() - t0, Probe.DEADLINE_MS.cursor, "hyprctl cursorpos");
    // the regex in DockWidget.qml's cursorProc
    assert.match(r.stdout, /(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
  }
});

test("the PID→exe batch finishes inside its deadline and parses through the widget's own seam", (t) => {
  const pids = [process.pid, process.ppid];
  const script = pids.map((pid) =>
    `printf "%s\\t%s\\n" "${pid}" "$(readlink /proc/${pid}/exe 2>/dev/null)"; `).join("");
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    const r = run(Probe.wrap(Probe.DEADLINE_MS.exe, ["bash", "-c", script]), 20_000);
    within(r, Date.now() - t0, Probe.DEADLINE_MS.exe, "the readlink batch");
    if (i === 0) {
      // the line shape finishExeBatch parses (seam run below)
      const lines = r.stdout.trim().split("\n");
      assert.equal(lines.length, pids.length, r.stdout);
      for (const line of lines) assert.match(line, /^\d+\t.*$/);
    }
  }
});

test("the minimize script's read-only part (python + hyprctl -j clients) finishes far inside its deadline", (t) => {
  if (!quickshellLike) t.skip("no Hyprland session (HYPRLAND_INSTANCE_SIGNATURE unset)");
  const py = `import subprocess, json
out = subprocess.run(["hyprctl", "clients", "-j"], capture_output=True, text=True, timeout=10)
print(len(json.loads(out.stdout or "[]")))`;
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    const r = run(Probe.wrap(Probe.DEADLINE_MS.minimize, ["/bin/bash", "-c", `python3 -c '${py}'`]), 20_000, quickshellLike);
    within(r, Date.now() - t0, Probe.DEADLINE_MS.minimize, "hyprctl -j clients");
  }
});

// --- the widget side: static scan ------------------------------------------------
// Every `Process { ... }` block of a QML file by brace matching, with the line
// it starts on. Double-quoted strings and line comments are skipped.
function processBlocks(qml) {
  const blocks = [];
  const re = /\bProcess\s*\{/g;
  let m;
  while ((m = re.exec(qml))) {
    const start = m.index;
    let depth = 0;
    let i = start + m[0].length - 1;
    for (; i < qml.length; i++) {
      const c = qml[i];
      if (c === '"') {
        // char code 34 is the closing double quote (no nested-quote guessing)
        while (i < qml.length && qml.charCodeAt(i) !== 34) {
          if (qml[i] === "\\") i++;
          i++;
        }
        continue;
      }
      if (c === "/" && qml[i + 1] === "/") {
        while (i < qml.length && qml[i] !== "\n") i++;
        continue;
      }
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) break;
      }
    }
    blocks.push({ block: qml.slice(start, i + 1), line: qml.slice(0, start).split("\n").length });
  }
  return blocks;
}

const EXEMPT = /\/\/ (?:long-lived|unwrapped):/;

test("every Process in every QML file runs under Probe, records its exit with the two-parameter onExited, and imports Probe.js the Qt 6.12 way", () => {
  let total = 0;
  for (const file of qmlFiles) {
    const qml = readFileSync(path.join(root, file), "utf8");
    const blocks = processBlocks(qml);
    if (blocks.length === 0) continue;
    total += blocks.length;
    // plain `import`, the form every stock plugin uses; Qt 6.12 rejects `.import`
    assert.match(qml, /^import "Probe\.js" as Probe$/m, `${file}: no Probe.js import`);
    assert.doesNotMatch(qml, /^\.import /m, `${file}: .import is rejected by Qt 6.12`);
    // An imperative re-assignment (command set just before `running = true`)
    // goes through Probe too.
    for (const [n, line] of qml.split("\n").entries()) {
      if (/\.command\s*=\s*\[/.test(line))
        assert.match(line, EXEMPT, `${file}:${n + 1}: bare command assignment: ${line.trim()}`);
    }
    for (const { block, line } of blocks) {
      const where = `${file}:${line}`;
      const commandLine = block.split("\n").find((l) => /^\s*command:/.test(l));
      if (!commandLine) {
        // no declarative command: it is set imperatively — the assignment
        // sites are checked through the seam below (flushExeQueue,
        // minimizeWindow), so just demand the Process is known there.
        assert.match(block, /onExited:\s*function\s*\(\s*code\s*,\s*status\s*\)/, `${where}: no onExited(code, status)`);
      } else {
        assert.ok(
          /Probe\.(?:wrap|script)\(/.test(commandLine) || EXEMPT.test(commandLine),
          `${where}: build the command through Probe.js; bare: ${commandLine.trim()}`);
      }
      // the formal parameter form (the implicit exitCode injection is deprecated)
      assert.match(block, /onExited:\s*function\s*\(\s*code\s*,\s*status\s*\)/, `${where}: no onExited(code, status)`);
      assert.match(block, /noteProbeExit\(\s*"\w+"\s*,\s*code\s*,\s*status\s*\)/, `${where}: the exit code is not recorded`);
    }
  }
  // cursorProc (hyprctl cursorpos), minimizeProcess (the minimize script),
  // exeProbe (the PID→exe batch) — all three, and nothing long-lived.
  assert.equal(total, 3, `expected 3 Process blocks, found ${total}`);
  // Every deadline is used, and every Probe key in the QML has a deadline.
  for (const key of Object.keys(Probe.DEADLINE_MS))
    assert.match(widgetQml, new RegExp(`Probe\\.DEADLINE_MS\\.${key}\\b`), `Probe.DEADLINE_MS.${key} is never used`);
  const used = new Set([...widgetQml.matchAll(/Probe\.DEADLINE_MS\.(\w+)/g)].map((m) => m[1]));
  for (const key of used)
    assert.ok(key in Probe.DEADLINE_MS, `DockWidget.qml uses Probe.DEADLINE_MS.${key}, which Probe.js does not define`);
});

// --- the widget side: the handler seams, run --------------------------------------
// The functions are lifted out of DockWidget.qml verbatim and run against a
// fake root and fake Process objects, so the decode and the recovery are
// tested as code, not as text.
function qmlFunction(name) {
  const m = widgetQml.match(new RegExp(`^  function ${name}\\([^\\n]*\\) \\{\\n[\\s\\S]*?\\n  \\}`, "m"));
  assert.ok(m, `DockWidget.qml: function ${name}() not found`);
  // QML parameter types (`which: string`) are not JS; the body is unchanged.
  return m[0].replace(/^(\s*function \w+)\(([^)]*)\)/, (_, head, params) =>
    `${head}(${params.replace(/(\w+)\s*:\s*\w+/g, "$1")})`);
}

function widgetSeam() {
  // A fake Process remembers every `running` assignment, so the tests can see
  // the kill-and-restart guard (false, then true) and the plain start (true).
  const fakeProcess = () => {
    const p = { command: [], runningHistory: [], stdout: { text: "" } };
    Object.defineProperty(p, "running", {
      get: () => p.runningHistory.at(-1) ?? false,
      set: (v) => p.runningHistory.push(v),
    });
    return p;
  };
  const root = {
    pidCache: {}, pendingPids: {}, pidCacheRev: 0,
    cursorProbeExit: -1, exeProbeExit: -1, minimizeProbeExit: -1,
    probeFailures: 0, probeDeadlines: 0,
    addressOf: () => "0xabc",
  };
  const ctx = vm.createContext({
    Probe, root,
    cursorProc: fakeProcess(), exeProbe: fakeProcess(), minimizeProcess: fakeProcess(),
    // the backoff Timer: restart() arms it, fire() is its onTriggered
    exeRetryTimer: {
      running: false, restarts: 0,
      restart() { this.running = true; this.restarts++; },
      fire() { this.running = false; root.pidCacheRev++; },
    },
    Qt: { resolvedUrl: (p) => ({ toString: () => "file:///p/" + p }), callLater: (fn) => ctx.later.push(String(fn)) },
    later: [],
  });
  for (const name of ["noteProbeExit", "probeStatus", "finishExeBatch", "flushExeQueue", "exeForPid", "openMenuAtCursor", "minimizeWindow"]) {
    vm.runInContext(qmlFunction(name), ctx, { filename: `DockWidget.qml#${name}` });
    root[name] = ctx[name]; // in QML every function is a member of root
  }
  return ctx;
}

test("noteProbeExit records the last exit per process and tells a deadline from a failure", () => {
  const w = widgetSeam();
  const root = w.root;
  w.noteProbeExit("cursor", 0, 0);
  assert.equal(root.cursorProbeExit, 0);
  assert.equal(root.probeFailures, 0);
  assert.equal(root.probeDeadlines, 0);

  w.noteProbeExit("exe", 124, 0);      // timeout's TERM took
  assert.equal(root.exeProbeExit, 124);
  assert.equal(root.probeFailures, 1);
  assert.equal(root.probeDeadlines, 1);

  w.noteProbeExit("minimize", 137, 0); // timeout's KILL took
  assert.equal(root.minimizeProbeExit, 137);
  assert.equal(root.probeFailures, 2);
  assert.equal(root.probeDeadlines, 2);

  w.noteProbeExit("cursor", 9, 1);     // timeout SIGKILL'd its own group: 9 + CrashExit
  assert.equal(root.cursorProbeExit, 9);
  assert.equal(root.probeFailures, 3);
  assert.equal(root.probeDeadlines, 3);

  w.noteProbeExit("cursor", 9, 0);     // a real crash: a failure, not a deadline
  assert.equal(root.probeFailures, 4);
  assert.equal(root.probeDeadlines, 3);

  w.noteProbeExit("exe", 2, 0);        // the minimize script's "invalid address": a failure
  assert.equal(root.probeFailures, 5);
  assert.equal(root.probeDeadlines, 3);
});

test("probeStatus reports failures, deadlines, every last exit and the deadlines, keyed like Probe.DEADLINE_MS", () => {
  const w = widgetSeam();
  w.noteProbeExit("cursor", 0, 0);
  w.noteProbeExit("exe", 124, 0);
  assert.deepEqual(json(w.probeStatus()), {
    failures: 1, deadlines: 1, deadlineMs: json(Probe.DEADLINE_MS),
    cursorExit: 0, exeExit: 124, minimizeExit: -1,
  });
});

test("the Process commands are built through Probe: cursor read, exe batch, minimize script", () => {
  const w = widgetSeam();
  // openMenuAtCursor: kill-and-restart guard (false, then true) around the
  // declarative, wrapped hyprctl read; the command itself is pinned below.
  w.cursorProc.running = true;
  w.openMenuAtCursor({ win: { title: "x" } });
  assert.deepEqual(w.cursorProc.runningHistory, [true, false, true]);
  assert.deepEqual(w.cursorProc.entry, { win: { title: "x" } });
  assert.match(widgetQml, /if \(cursorProc\.running\) cursorProc\.running = false/);

  // flushExeQueue: one bash -c over the pending pids, wrapped
  w.root.pendingPids = { 100: true, 200: true };
  w.flushExeQueue();
  assert.equal(w.exeProbe.running, true);
  const batch = argv(w.exeProbe.command);
  assert.equal(batch.slice(0, 4).join(" "), `${TIMEOUT} -k 1 ${Probe.DEADLINE_MS.exe / 1000}`);
  assert.equal(batch[4], "bash");
  assert.equal(batch[5], "-c");
  assert.match(batch[6], /^printf "%s\\t%s\\n" "100" "\$\(readlink \/proc\/100\/exe 2>\/dev\/null\)"; /);

  // minimizeWindow: the script under /bin/bash, the address as its argument
  w.minimizeWindow({ lastIpcObject: { address: "0xabc" } });
  assert.equal(w.minimizeProcess.running, true);
  assert.deepEqual(argv(w.minimizeProcess.command), argv(Probe.script(Probe.DEADLINE_MS.minimize, "/p/bin/appdock-minimize", ["0xabc"])));
  // the declarative command, for the record
  assert.match(widgetQml, /command: Probe\.wrap\(Probe\.DEADLINE_MS\.cursor, \["hyprctl", "cursorpos"\]\)/);
});

test("a killed exe batch caches nothing and the pid is queued again; a clean batch keeps today's behavior", () => {
  const w = widgetSeam();
  const root = w.root;
  // The Process resolves the batch from onExited, with the exit code in hand.
  const exeBlock = processBlocks(widgetQml).map((b) => b.block).find((b) => /id: exeProbe/.test(b));
  assert.ok(exeBlock, "exeProbe block not found");
  assert.match(exeBlock, /onExited:\s*function \(code, status\) \{[\s\S]*?finishExeBatch\(exeProbe\.stdout\.text, code === 0\)/);
  assert.doesNotMatch(exeBlock, /onStreamFinished/, "the batch must not be resolved before the exit code is known");
  // The backoff the seam's fake stands in for: one deadline period, then the icons re-evaluate.
  assert.match(widgetQml, /property Timer exeRetryTimer: Timer \{\s*interval: Probe\.DEADLINE_MS\.exe\s*onTriggered: root\.pidCacheRev\+\+\s*\}/);
  assert.match(widgetQml, /if \(!clean\) exeRetryTimer\.restart\(\)\s*\n\s*root\.pidCacheRev\+\+/);

  // A lookup queues the pid and starts a batch (pending stays set until the
  // batch resolves); a killed run (cut mid-line) caches nothing — neither the
  // cut line nor a "no exe" — and arms the backoff.
  assert.equal(w.exeForPid(100), "");
  assert.deepEqual(json(root.pendingPids), { 100: true });
  assert.deepEqual(w.exeProbe.runningHistory, [true]);
  w.finishExeBatch("100\t/usr/bin/fi", false);
  assert.equal(root.pidCacheRev, 1);
  assert.deepEqual(json(root.pidCache), {});
  assert.deepEqual(json(root.pendingPids), {});
  assert.equal(w.exeRetryTimer.restarts, 1);

  // While the backoff runs, a lookup does not re-queue: a helper that fails
  // at once costs one run per deadline period, not one per event-loop turn.
  w.exeProbe.running = false; // process death clears `running` (Quickshell does before `exited`)
  assert.equal(w.exeForPid(100), "");
  assert.deepEqual(json(root.pendingPids), {});
  assert.deepEqual(w.exeProbe.runningHistory, [true, false]);

  // The backoff fires (pidCacheRev++): the icons re-evaluate, the pid is
  // queued again and a fresh batch starts — the retry. A pid looked up while
  // that batch runs waits for it (the running guard).
  w.exeRetryTimer.fire();
  assert.equal(root.pidCacheRev, 2);
  assert.equal(w.exeForPid(100), "");
  assert.deepEqual(json(root.pendingPids), { 100: true });
  assert.deepEqual(w.exeProbe.runningHistory, [true, false, true]);
  assert.equal(w.exeForPid(200), "");
  assert.deepEqual(json(root.pendingPids), { 100: true, 200: true });
  assert.deepEqual(w.exeProbe.runningHistory, [true, false, true]); // the guard: no second start

  // A clean run: the resolved pid is cached by name, a dead pid as "no exe",
  // and the backoff stays unarmed.
  w.finishExeBatch("100\t/usr/bin/firefox\n200\t\n", true);
  assert.equal(w.exeRetryTimer.restarts, 1);
  assert.deepEqual(json(root.pidCache), { 100: "firefox", 200: "" });
  assert.equal(w.exeForPid(100), "firefox");
  assert.equal(w.exeForPid(200), "");
  assert.deepEqual(json(root.pendingPids), {});

  // A clean run without a line for a pid (none seen in practice) still says
  // "no exe" — today's fallback, unchanged.
  w.exeProbe.running = false;
  w.exeForPid(300);
  w.finishExeBatch("", true);
  assert.deepEqual(json(root.pidCache), { 100: "firefox", 200: "", 300: "" });
});

test("the status IPC verb carries the probe block", () => {
  const status = widgetQml.match(/function status\(\): string \{\n[\s\S]*?\n    \}/);
  assert.ok(status, "IpcHandler status() not found");
  assert.match(status[0], /probe: root\.probeStatus\(\)/);
  assert.match(widgetQml, /target: "gdeyoung\.appdock"/);
});

test("the manifest is at the current release, the README says what changed, and install.sh ships Probe.js", () => {
  assert.equal(JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8")).version, "0.3.2");
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  assert.match(readme, /v0\.3\.2/);
  assert.match(readme, /deadline/);
  // Every file DockWidget.qml pulls in beside itself has to reach the plugin
  // directory through the manual installer too, or the widget cannot load
  // (MenuOverlay.qml and MenuOwner.js are imported since the v0.3.0 menu).
  const install = readFileSync(path.join(root, "install.sh"), "utf8");
  for (const file of ["Probe.js", "MenuOverlay.qml", "MenuOwner.js"])
    assert.match(install, new RegExp(`install -m 644 "\\$repo_dir/${file.replace(".", "\\.")}"\\s+"\\$home_dir/\\.config/omarchy/plugins/gdeyoung\\.appdock/${file.replace(".", "\\.")}"`),
      `install.sh does not install ${file} into the plugin directory`);
});

test("the minimize script the widget resolves is one the repository ships (a marketplace install runs no installer)", () => {
  // `omarchy plugin add` installs the repository itself as the plugin
  // directory, so the only script path the widget may resolve is one that
  // exists in the repo. Through v0.3.0 it resolved omarchy-minimize-window.sh,
  // which only install.sh ever put there — on a marketplace install the
  // minimize click ran a file that did not exist (bash: exit 127) and the
  // window never moved.
  const rel = widgetQml.match(/Qt\.resolvedUrl\("([^"]+)"\)\.toString\(\)\.replace\("file:\/\/", ""\)\s*,\s*\n\s*\[addr\]\)/);
  assert.ok(rel, "minimizeWindow's Qt.resolvedUrl(...) not found");
  assert.ok(existsSync(path.join(root, rel[1])), `the repository does not ship ${rel[1]}`);
  assert.match(readFileSync(path.join(root, rel[1]), "utf8"), /^#!\/usr\/bin\/env bash/);
  // The manual installer puts the same file at the same relative path inside
  // the plugin directory (install -D creates bin/).
  const install = readFileSync(path.join(root, "install.sh"), "utf8");
  const relEsc = rel[1].replace(/[.]/g, "[.]");
  assert.match(install, new RegExp(
    'install -D -m 755 "' + '\\$repo_dir/' + relEsc + '"\\s+"' + '\\$home_dir/\\.config/omarchy/plugins/gdeyoung[.]appdock/' + relEsc + '"'));
  assert.doesNotMatch(install, /appdock\/omarchy-minimize-window\.sh"/,
    "install.sh still plants omarchy-minimize-window.sh in the plugin directory, which the widget no longer resolves");
});
