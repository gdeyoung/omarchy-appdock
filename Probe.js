.pragma library
// Probe.js — how the widget starts a one-shot process. Pure JS so the command
// shape and the deadlines are unit-tested without QML (tests/deadline.test.mjs).
//
// v0.3.1, marketplace review #16029: one-shot processes ran with no hard
// deadline, so a stalled helper kept its Process "running" forever and the
// `exeProbe.running` guard never let the next icon lookup start (a hung cursor
// read held the kill-and-restart guard the same way). Every run now goes
// through timeout(1):
//
//   timeout -k 1 <deadline> hyprctl cursorpos
//   timeout -k 1 <deadline> bash -c '<readlink batch>'
//   timeout -k 1 <deadline> /bin/bash bin/appdock-minimize <address>
//
// timeout puts itself and the command in one process group; at the deadline the
// whole group gets SIGTERM, a second later SIGKILL — a stalled helper takes
// its children with it. The run then exits non-zero (124, or 137 after a
// KILL), its output is incomplete and `running` clears on process death,
// which re-arms the widget's guards. A killed exe batch is applied in no
// part (a cut line is never cached as an icon name); its pids are queued
// again one deadline later, so a helper that fails at once costs one run
// per deadline period, never a loop.
//
// Deadlines are per process and sit at least 5x above the runtime measured on
// the reference machine (hyprctl cursorpos ~5 ms, the readlink batch ~5 ms,
// the minimize script ~0.6 s — half of it the grim thumbnail). The minimize
// script persists its recovery state before it takes that thumbnail, so a
// run killed at its deadline costs either nothing or the picture — never a
// window's origin (v0.3.2, marketplace review #16295).

var TIMEOUT = "/usr/bin/timeout"
var KILL_AFTER_S = 1

// Milliseconds a run may take before it is terminated.
var DEADLINE_MS = {
  cursor: 2000,     // hyprctl cursorpos — the right-click menu read
  exe: 2000,        // bash -c readlink batch — the PID→exe icon fallback
  minimize: 10000   // bin/appdock-minimize — the minimize click (fire-and-forget)
}

// [timeout, -k, 1, <seconds>, argv…]. The deadline rounds UP to whole seconds.
function wrap(deadlineMs, argv) {
  var out = [TIMEOUT, "-k", String(KILL_AFTER_S), String(Math.ceil(deadlineMs / 1000))]
  for (var i = 0; i < argv.length; i++) out.push(argv[i])
  return out
}

// A probe script under /bin/bash, its own arguments after the path.
function script(deadlineMs, scriptPath, args) {
  var argv = ["/bin/bash", scriptPath]
  if (args) {
    for (var i = 0; i < args.length; i++) argv.push(args[i])
  }
  return wrap(deadlineMs, argv)
}
