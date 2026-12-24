// test/pace_test.js
// Node unit tests for shared/pace.js: window-start resolution (the 0.1.58
// stuck-chunk fix), the repeat-span guard, the realtime-factor state machine
// (transient "busy" + back-off), the chronic per-video verdict, auto-pause
// gating and the worker thread cap.
//
// Run with: node test/pace_test.js   (or npm test, from extension/)
"use strict";

const assert = require("assert");
const path = require("path");
const { PMPaceCore: P } = require(path.join(__dirname, "..", "shared", "pace.js"));

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; } catch (e) {
    failed++;
    console.error("FAIL: " + name);
    console.error("      " + (e && e.message ? e.message : String(e)));
  }
}

// ---- Task 1: the stuck-chunk loop -----------------------------------------
//
// Field log 0.1.57: playhead stuck at 2814.0 (pause catch-up), window
// [2813,2815.5) completes, then [2813,2819.67) is picked and completes, then
// the SAME [2813,2819.67) four more times. Cause: lowBound = playhead - 2s =
// 2812 is a hole behind the playhead that no window can ever fill (the cold
// start floor is playhead - 1s = 2813), so firstUncoveredPoint kept returning
// 2812, the cold floor then bumped it to 2813 which is already covered, and
// the window was re-decoded forever. resolveWindowStart must re-resolve
// AFTER the cold floor.

function mergeInto(list, a, b) {
  list.push({ start: a, end: b });
  list.sort((x, y) => x.start - y.start);
  const out = [];
  for (const c of list) {
    const l = out[out.length - 1];
    if (l && c.start <= l.end + 0.05) l.end = Math.max(l.end, c.end);
    else out.push({ start: c.start, end: c.end });
  }
  list.length = 0;
  list.push(...out);
}

// Mirrors pickNextWindow's use of the helper for a stuck playhead.
function pick(covered, ct, bufEnd, hadFirst) {
  const rangeStart = 2790, rangeEnd = bufEnd;
  const lowBound = Math.max(rangeStart, ct - 2);
  const high = rangeEnd - 0.4;
  return P.resolveWindowStart({
    coverageView: covered, covered, lowBound, high, rangeStart, rangeEnd, ct,
    hadFirstWindow: hadFirst, adjacencyS: 3, coldBehindS: 1, eps: 0.05
  });
}

test("stuck playhead: a completed cold window is never re-picked at the same start", () => {
  const covered = [];
  const seen = new Set();
  const ct = 2814.0; // never advances
  const bufEnd = 2820.07;
  let hadFirst = false;
  for (let i = 0; i < 6; i++) {
    const r = pick(covered, ct, bufEnd, hadFirst);
    if (r.reason) break; // nothing left to do: the loop terminated
    const end = Math.min(r.start + 6.67, bufEnd - 0.4);
    const key = r.start.toFixed(2) + "," + end.toFixed(2);
    assert.ok(!seen.has(key), "span " + key + " scheduled twice");
    seen.add(key);
    mergeInto(covered, r.start, end);
    hadFirst = true;
  }
  assert.ok(seen.size >= 1 && seen.size <= 2, "expected 1-2 distinct windows, got " + seen.size);
});

test("the field case: covered [2813,2815.5), stuck at 2814, advances past coverage", () => {
  const covered = [{ start: 2813, end: 2815.5 }];
  const r = pick(covered, 2814.0, 2820.07, true);
  assert.ok(!r.reason, "should still have work: " + r.reason);
  assert.ok(r.start >= 2815.5 - 0.06, "start " + r.start + " re-covers already covered audio");
});

test("fully covered up to the buffer: reports fully-covered rather than a covered span", () => {
  const covered = [{ start: 2813, end: 2819.67 }];
  const r = pick(covered, 2814.0, 2820.07, true);
  assert.strictEqual(r.reason, "fully-covered");
});

test("normal playback is unchanged: playhead ahead of coverage picks the uncovered point", () => {
  const covered = [{ start: 2790, end: 2800 }];
  const r = pick(covered, 2800.5, 2830, true);
  assert.ok(Math.abs(r.start - 2800) < 1e-9 || r.start >= 2800, "start " + r.start);
  assert.ok(r.start <= 2800.5);
});

test("repeat-span guard keys on the span and rounds to centiseconds", () => {
  const set = new Set();
  assert.strictEqual(P.isRepeatSpan(set, 2813, 2819.67), false);
  P.noteCompletedSpan(set, 2813, 2819.67);
  assert.strictEqual(P.isRepeatSpan(set, 2813.001, 2819.669), true);
  assert.strictEqual(P.isRepeatSpan(set, 2815.5, 2822), false);
});

test("completed-span memory is bounded", () => {
  const set = new Set();
  for (let i = 0; i < 500; i++) P.noteCompletedSpan(set, i, i + 5);
  assert.ok(set.size <= P.COMPLETED_SPANS_CAP);
  assert.strictEqual(P.isRepeatSpan(set, 499, 504), true);
});

// ---- 0.1.66: wait for a full window when far ahead ------------------------------

test("far ahead: a short window waits for a full one", () => {
  const o = { size: 10, windowS: 18, leadS: 120, isColdStart: false, streamClosed: false };
  assert.strictEqual(P.shouldWaitForFullWindow(o), true);
  assert.strictEqual(P.shouldWaitForFullWindow(Object.assign({}, o, { size: 18 })), false, "a full window fires");
});

test("short windows still fire near the playhead, cold, or at end of stream", () => {
  const o = { size: 10, windowS: 18, leadS: 120, isColdStart: false, streamClosed: false };
  assert.strictEqual(P.shouldWaitForFullWindow(Object.assign({}, o, { leadS: 20 })), false, "near the playhead");
  assert.strictEqual(P.shouldWaitForFullWindow(Object.assign({}, o, { leadS: -3 })), false, "behind the playhead");
  assert.strictEqual(P.shouldWaitForFullWindow(Object.assign({}, o, { isColdStart: true })), false, "cold window");
  assert.strictEqual(P.shouldWaitForFullWindow(Object.assign({}, o, { streamClosed: true })), false, "final tail");
});

test("no deadlock: a waiting tail fires once the playhead closes the lead", () => {
  // Buffer stopped growing (end of what YouTube fetched), 8 s uncovered tail.
  const covEnd = 300, ct0 = 180;
  let firedAt = null;
  for (let ct = ct0; ct <= covEnd; ct += 1) {
    if (!P.shouldWaitForFullWindow({ size: 8, windowS: 18, leadS: covEnd - ct, isColdStart: false, streamClosed: false })) { firedAt = ct; break; }
  }
  assert.ok(firedAt != null && covEnd - firedAt < 36 && covEnd - firedAt >= 35, "fired with " + (covEnd - firedAt) + "s of lead");
});

test("no deadlock without segments: a stale playhead reading counts as played", () => {
  // verify:wake (spa): YouTube stopped fetching at 60 s, so no segment updated
  // the playhead and a 1.89 s tail waited behind a frozen 41 s lead.
  const o = { size: 1.89, windowS: 18, leadS: 41.2, isColdStart: false, streamClosed: false };
  assert.strictEqual(P.shouldWaitForFullWindow(Object.assign({}, o, { playheadAgeS: 0 })), true);
  assert.strictEqual(P.shouldWaitForFullWindow(Object.assign({}, o, { playheadAgeS: 6 })), false);
});

// ---- Task 2: RTF state machine ------------------------------------------------

// Full 18 s windows by default: shorter ones are priced as a full window (0.1.66).
function win(rtf, audioS) { return { rtf, audioS: audioS == null ? 18 : audioS, cold: false }; }

test("3 consecutive slow windows enter busy; 2 do not", () => {
  const p = P.createPace();
  assert.strictEqual(p.onWindow(win(2.5), 1000).changed, false);
  assert.strictEqual(p.onWindow(win(2.5), 2000).changed, false);
  assert.strictEqual(p.state(), "ok");
  const r = p.onWindow(win(2.5), 3000);
  assert.strictEqual(r.changed, true);
  assert.strictEqual(r.to, "busy");
  assert.strictEqual(p.state(), "busy");
});

test("a fast window in between resets the slow streak", () => {
  const p = P.createPace();
  p.onWindow(win(2), 1); p.onWindow(win(2), 2); p.onWindow(win(0.3), 3); p.onWindow(win(2), 4);
  assert.strictEqual(p.state(), "ok");
});

test("cold windows and tiny tail windows are ignored", () => {
  const p = P.createPace();
  for (let i = 0; i < 5; i++) p.onWindow({ rtf: 5, audioS: 6, cold: true }, i);
  for (let i = 0; i < 5; i++) p.onWindow({ rtf: 5, audioS: 1.2, cold: false }, i);
  assert.strictEqual(p.state(), "ok");
});

test("busy exits on a probe that keeps up (< 1.0); 1.0 and above stay busy", () => {
  const p = P.createPace();
  for (let i = 0; i < 3; i++) p.onWindow(win(2), i);
  assert.strictEqual(p.state(), "busy");
  assert.strictEqual(p.onWindow(win(1.0), 100).changed, false);
  assert.strictEqual(p.onWindow(win(1.2), 150).changed, false);
  assert.strictEqual(p.state(), "busy");
  const r = p.onWindow(win(0.95), 200);
  assert.strictEqual(r.changed, true);
  assert.strictEqual(r.to, "ok");
});

// Back-off simulation: the offscreen loop runs windows back to back (each
// takes rtf * 18 s), and while busy only allowWindow() lets a probe through.
// rtfAt(i) is the RTF of the i-th window actually run.
function simulate(rtfAt, maxWindows) {
  const p = P.createPace();
  let t = 0, i = 0, enters = 0, exits = 0, busyMs = 0, busySince = null;
  const busySpells = [];
  while (i < maxWindows) {
    if (!p.allowWindow(t)) { t += 1000; continue; }
    const rtf = rtfAt(i++);
    t += rtf * 18000;
    const r = p.onWindow(win(rtf), t);
    if (r.changed && r.to === "busy") { enters++; busySince = t; }
    if (r.changed && r.to === "ok") { exits++; busySpells.push(t - busySince); busyMs += t - busySince; busySince = null; }
  }
  return { state: p.state(), enters, exits, busySpells, windows: i, endT: t };
}

test("soak replay P_c_new: steady ~0.85, a 3-window spike, then probes 0.95 and 1.34 exits back-off", () => {
  // Full-window RTFs from the run, last 12 windows before the spike, the
  // spike (1.154, 1.071, 1.005 entered back-off at 1139 s), then the probes.
  const seq = [0.893, 0.898, 0.847, 0.702, 0.928, 0.765, 0.987, 0.938, 0.969, 1.154, 1.071, 1.005, 0.947, 1.341];
  const p = P.createPace();
  let t = 0, entered = false;
  for (let i = 0; i < 12; i++) {
    const r = p.onWindow(win(seq[i]), (t += 17000));
    if (r.to === "busy") entered = true;
  }
  assert.ok(entered && p.state() === "busy", "the spike still enters back-off");
  t += 60000;
  assert.strictEqual(p.allowWindow(t), true, "probe at 60 s");
  const r = p.onWindow(win(seq[12]), (t += 17000));
  assert.strictEqual(r.to, "ok", "probe 0.947 exits (was trapped under the 0.8 rule)");
  p.onWindow(win(seq[13]), (t += 24000));
  assert.strictEqual(p.state(), "ok", "one slow window after exit does not re-enter");
});

test("0.85-steady machine with a 3-window spike recovers at the first probe", () => {
  const rtfAt = (i) => (i >= 20 && i < 23 ? 1.3 : 0.85);
  const r = simulate(rtfAt, 60);
  assert.strictEqual(r.enters, 1);
  assert.strictEqual(r.exits, 1);
  assert.strictEqual(r.state, "ok");
  assert.ok(r.busySpells[0] >= P.C.PROBE_EVERY_MS && r.busySpells[0] < P.C.PROBE_EVERY_MS + 25000, "one probe: " + r.busySpells[0]);
});

test("1.4 machine (25 s per 18 s window) enters back-off and stays there", () => {
  const r = simulate(() => 25 / 18, 40);
  assert.strictEqual(r.enters, 1);
  assert.strictEqual(r.exits, 0);
  assert.strictEqual(r.state, "busy");
  // 3 windows to enter, then one probe a minute: the rest of 40 windows took ~37 minutes
  assert.ok(r.endT > 37 * 60000, "probes are a minute apart: " + r.endT);
});

test("1.4 machine still trips the chronic verdict through the same summary", () => {
  const p = P.createPace();
  let t = 0;
  for (let i = 0; i < 10; i++) { t += 60000; p.allowWindow(t); p.onWindow(win(25 / 18), t); }
  const v = p.video();
  assert.strictEqual(v.behindFrac, 1);
  let h = [];
  for (const id of ["a", "b", "c"]) h = P.upsertHistory(h, P.videoEntry(id, v, 1));
  assert.strictEqual(P.chronicVerdict(h).tripped, true);
});

test("borderline 0.95-1.05 machine: back-off flaps but each spell lasts a probe interval and entries are 3+ windows apart", () => {
  // Worst case for flapping: three slow windows, then a good probe, forever.
  const worst = (i) => (i % 4 === 3 ? 0.95 : 1.05);
  const r = simulate(worst, 400);
  assert.ok(r.enters >= 90 && r.exits >= 90, "flaps: " + r.enters);
  for (const ms of r.busySpells) assert.ok(ms >= P.C.PROBE_EVERY_MS, "spell " + ms);
  // At most one entry per (3 windows + 60 s): about a third of wall time
  // is analyzed, never a window-by-window toggle.
  assert.ok(r.enters <= r.endT / (3 * 0.95 * 18000 + P.C.PROBE_EVERY_MS) + 1);
  // A deterministic alternating 0.95/1.05 never gets 3 slow in a row: never enters.
  assert.strictEqual(simulate((i) => (i % 2 ? 1.05 : 0.95), 400).enters, 0);
});

test("exit can require several windows when configured", () => {
  const p = P.createPace({ exitN: 3 });
  for (let i = 0; i < 3; i++) p.onWindow(win(2), i);
  p.onWindow(win(0.5), 10); p.onWindow(win(0.5), 11);
  assert.strictEqual(p.state(), "busy");
  p.onWindow(win(0.5), 12);
  assert.strictEqual(p.state(), "ok");
});

test("back-off: while busy, no window is allowed except one probe per 60s", () => {
  const p = P.createPace();
  const t0 = 1_000_000;
  for (let i = 0; i < 3; i++) p.onWindow(win(2), t0);
  let allowed = 0;
  for (let t = t0; t < t0 + 59_000; t += 1000) if (p.allowWindow(t)) allowed++;
  assert.strictEqual(allowed, 0, "no probe before 60s");
  assert.strictEqual(p.allowWindow(t0 + 60_000), true, "first probe at 60s");
  assert.strictEqual(p.allowWindow(t0 + 60_500), false, "only one probe per 60s");
  assert.strictEqual(p.allowWindow(t0 + 120_000), true, "next probe at 120s");
});

test("back-off: normal state always allows windows", () => {
  const p = P.createPace();
  for (let t = 0; t < 10; t++) assert.strictEqual(p.allowWindow(t), true);
});

// 0.1.66 field replay (UlVi5YQrnI0, 8-core Windows): one call costs ~10 s
// whatever the window length. 18 s windows at ~10.4 s, then 10 s windows at
// ~10.6 s (RTF 1.06, which entered back-off), then 6.67 s probes at ~10 s
// (RTF 1.5, which could never exit).
function fieldWin(audioS, computeS) { return { rtf: computeS / audioS, audioS, cold: false }; }

test("field replay: fixed-cost windows of any length do not enter back-off", () => {
  const p = P.createPace();
  let t = 0;
  for (let i = 0; i < 17; i++) p.onWindow(fieldWin(18, 10.4), (t += 10400));
  for (let i = 0; i < 9; i++) p.onWindow(fieldWin(9.99, 10.6), (t += 10600));
  for (let i = 0; i < 3; i++) p.onWindow(fieldWin(6.67, 10.0), (t += 10000));
  assert.strictEqual(p.state(), "ok");
  assert.strictEqual(p.video().behindFrac, 0);
});

test("field replay: once in back-off, a 6.67 s probe at ~10 s exits it", () => {
  const p = P.createPace();
  for (let i = 0; i < 3; i++) p.onWindow(fieldWin(18, 36), i); // genuinely slow spell
  assert.strictEqual(p.state(), "busy");
  const r = p.onWindow(fieldWin(6.67, 10.0), 60000);
  assert.strictEqual(r.to, "ok", "probe priced at " + r.rtf.toFixed(2));
});

test("a machine whose call costs more than a full window still enters back-off on short windows", () => {
  const p = P.createPace();
  for (let i = 0; i < 3; i++) p.onWindow(fieldWin(10, 25), i); // 25 s per call: 18 s windows cannot keep up either
  assert.strictEqual(p.state(), "busy");
});

test("video summary: median RTF and behind fraction weighted by audio seconds", () => {
  const p = P.createPace();
  p.onWindow(win(2, 18), 1); p.onWindow(win(0.5, 18), 2); p.onWindow(win(3, 36), 3);
  const v = p.video();
  assert.strictEqual(v.analyzedS, 72);
  assert.ok(Math.abs(v.behindFrac - 54 / 72) < 1e-9);
  assert.strictEqual(v.medianRtf, 2);
});

// ---- chronic verdict ------------------------------------------------------------

function vid(id, chronic, analyzedS) {
  return { id, t: 1, analyzedS: analyzedS == null ? 120 : analyzedS, medianRtf: chronic ? 2 : 0.2, behindFrac: chronic ? 0.9 : 0, chronic };
}

test("chronic needs 3 of the last 5 qualifying videos", () => {
  let h = [];
  h = P.upsertHistory(h, vid("a", true));
  h = P.upsertHistory(h, vid("b", true));
  assert.strictEqual(P.chronicVerdict(h).tripped, false, "2 videos is below the minimum");
  h = P.upsertHistory(h, vid("c", false));
  assert.strictEqual(P.chronicVerdict(h).tripped, false, "2 of 3");
  h = P.upsertHistory(h, vid("d", true));
  assert.strictEqual(P.chronicVerdict(h).tripped, true, "3 of 4");
});

test("videos under 60s of analysis do not count", () => {
  let h = [];
  for (const id of ["a", "b", "c", "d"]) h = P.upsertHistory(h, vid(id, true, 30));
  assert.strictEqual(P.chronicVerdict(h).tripped, false);
  h = P.upsertHistory(h, vid("e", true, 61));
  h = P.upsertHistory(h, vid("f", true, 61));
  assert.strictEqual(P.chronicVerdict(h).tripped, false, "only 2 qualifying");
  h = P.upsertHistory(h, vid("g", true, 61));
  assert.strictEqual(P.chronicVerdict(h).tripped, true);
});

test("only the last 5 qualifying videos are considered", () => {
  let h = [];
  for (const id of ["a", "b", "c"]) h = P.upsertHistory(h, vid(id, true));
  for (const id of ["d", "e", "f", "g", "h"]) h = P.upsertHistory(h, vid(id, false));
  assert.strictEqual(P.chronicVerdict(h).tripped, false);
});

test("history upserts by video id and keeps the last 10", () => {
  let h = [];
  h = P.upsertHistory(h, vid("a", false));
  h = P.upsertHistory(h, vid("a", true));
  assert.strictEqual(h.length, 1);
  assert.strictEqual(h[0].chronic, true);
  for (let i = 0; i < 15; i++) h = P.upsertHistory(h, vid("v" + i, false));
  assert.strictEqual(h.length, P.HISTORY_CAP);
  assert.strictEqual(h[h.length - 1].id, "v14");
});

test("videoEntry marks chronic when most analyzed time was behind realtime", () => {
  const e = P.videoEntry("x", { analyzedS: 100, behindFrac: 0.6, medianRtf: 1.4 }, 5);
  assert.strictEqual(e.chronic, true);
  assert.strictEqual(P.videoEntry("x", { analyzedS: 100, behindFrac: 0.4, medianRtf: 0.9 }, 5).chronic, false);
});

// ---- auto-pause gating + Try again --------------------------------------------

test("audio is allowed unless the auto-pause flag is set", () => {
  assert.strictEqual(P.audioAllowed({}), true);
  assert.strictEqual(P.audioAllowed(null), true);
  assert.strictEqual(P.audioAllowed({ pm_autoPausedSlow: { at: 1 } }), false);
});

test("tripping builds a flag with evidence; Try again clears flag and history", () => {
  let h = [];
  for (const id of ["a", "b", "c"]) h = P.upsertHistory(h, vid(id, true));
  const flag = P.makeAutoPauseFlag(P.chronicVerdict(h), 1234);
  assert.strictEqual(flag.at, 1234);
  assert.strictEqual(flag.chronicCount, 3);
  const patch = P.tryAgainPatch();
  assert.deepStrictEqual(patch.remove.sort(), ["pm_autoPausedSlow", "pm_paceHistory"]);
});

test("notice model: only shown while auto-paused, with Try again and Remove extension", () => {
  assert.strictEqual(P.noticeModel(null), null);
  const m = P.noticeModel({ at: 1 });
  assert.deepStrictEqual(m.buttons, ["Try again", "Remove extension"]);
  assert.ok(/captions are still censored/i.test(m.body));
  assert.ok(/processing power/i.test(m.body));
});

// ---- thread cap ------------------------------------------------------------------

test("thread cap is half the cores, at least 1, never above the current value", () => {
  assert.strictEqual(P.threadCap(8, 4), 4);
  assert.strictEqual(P.threadCap(8, 1), 1);
  assert.strictEqual(P.threadCap(2, 4), 1);
  assert.strictEqual(P.threadCap(1, 4), 1);
  assert.strictEqual(P.threadCap(undefined, 4), 1, "unknown core count is treated as 1 core... ");
  assert.strictEqual(P.threadCap(16, undefined), 8);
});

// ---- setup speed check (0.1.65) ---------------------------------------------------------

test("speed verdict: thresholds on the inference ratio", () => {
  const v = (ms) => P.speedVerdict({ windowMs: ms, audioS: 18, deviceMemory: 8, hardwareConcurrency: 8 });
  assert.strictEqual(v(3400).verdict, "ok");
  assert.strictEqual(v(3400).ratio, 0.189);
  assert.strictEqual(v(12600).verdict, "ok", "0.7 exactly is ok");
  assert.strictEqual(v(12601).verdict, "borderline");
  assert.strictEqual(v(18000).verdict, "borderline", "1.0 exactly is borderline");
  assert.strictEqual(v(18001).verdict, "too-slow");
  assert.strictEqual(v(18001).reason, "ratio");
  assert.strictEqual(v(3400).cores, 8);
  assert.strictEqual(v(3400).memGb, 8);
});

test("speed verdict thresholds sit under the busy machine's constants", () => {
  assert.ok(P.C.SPEED_OK_MAX < P.C.BUSY_EXIT_RTF);
  assert.strictEqual(P.C.SPEED_TOO_SLOW_RTF, P.C.BUSY_ENTER_RTF);
  assert.strictEqual(P.C.SPEED_WINDOW_TIMEOUT_MS, 3 * 18000);
});

test("speed verdict: timeout and low memory are too-slow, no measurement is an error", () => {
  assert.strictEqual(P.speedVerdict({ timedOut: true, audioS: 18 }).verdict, "too-slow");
  assert.strictEqual(P.speedVerdict({ timedOut: true }).reason, "timeout");
  const lowMem = P.speedVerdict({ windowMs: 2000, audioS: 18, deviceMemory: 2 });
  assert.strictEqual(lowMem.verdict, "too-slow");
  assert.strictEqual(lowMem.reason, "memory");
  assert.strictEqual(P.speedVerdict({ deviceMemory: 0.5 }).verdict, "too-slow", "memory alone decides, no model run needed");
  assert.strictEqual(P.speedVerdict({ windowMs: 2000, audioS: 18, deviceMemory: 4 }).verdict, "ok");
  assert.strictEqual(P.speedVerdict({ windowMs: 2000, audioS: 18 }).verdict, "ok", "unknown memory does not block");
  assert.strictEqual(P.speedVerdict({}).verdict, "error");
  assert.strictEqual(P.speedVerdict({ windowMs: 0, audioS: 18 }).verdict, "error");
});

test("setup pause flag marks its source and ratio; the popup notice adapts to it", () => {
  const rec = P.speedVerdict({ windowMs: 27000, audioS: 18 });
  const flag = P.makeSetupPauseFlag(rec, 123);
  assert.deepStrictEqual(flag, { at: 123, source: "setup-check", ratio: 1.5, reason: "ratio" });
  assert.ok(!P.audioAllowed({ pm_autoPausedSlow: flag }));
  const n = P.noticeModel(flag);
  assert.ok(/check during setup/.test(n.body));
  assert.ok(!/right now/.test(n.body), "a measurement is not a 'right now' state");
  assert.ok(/captions are still censored/i.test(n.body));
  assert.ok(/right now/.test(P.noticeModel({ at: 1, chronicCount: 3 }).body), "chronic pause keeps its copy");
});

test("speed check view: one state per situation", () => {
  const V = P.speedCheckView;
  const rec = (verdict, extra) => Object.assign({ verdict, ratio: 0.19, windowMs: 3400, reason: null }, extra);
  assert.strictEqual(V({ running: true }).text, "Checking that this computer can keep up…");
  assert.strictEqual(V({ record: rec("ok") }).text, "This computer can keep up.");
  assert.deepStrictEqual(V({ record: rec("ok") }).actions, []);
  assert.deepStrictEqual(V({ record: rec("ok"), past: true }).actions, ["again"]);
  assert.strictEqual(V({ record: rec("borderline") }).state, "borderline");
  assert.strictEqual(V({ busy: true }).state, "busy");
  assert.strictEqual(V({ error: true }).state, "error");
  assert.deepStrictEqual(V({}).actions, ["start"], "reopened with no result: offer, do not auto-run");
  const slow = V({ record: rec("too-slow", { ratio: 1.5, windowMs: 27000, reason: "ratio" }), paused: true });
  assert.strictEqual(slow.title, "This computer is probably too slow for audio muting");
  assert.ok(slow.body.indexOf("Profanity Muter is fully private: it runs only on your device and never sends anything you watch or hear anywhere. That means it uses your computer's own processing power") === 0);
  assert.ok(/27 seconds to work through 18 seconds/.test(slow.body));
  assert.ok(/Captions are still censored/.test(slow.body));
  assert.deepStrictEqual(slow.actions, ["captions-only", "try-anyway", "remove"]);
  const chosen = V({ record: rec("too-slow", { reason: "ratio", windowMs: 27000 }), paused: true, chosen: true });
  assert.deepStrictEqual(chosen.actions, []);
  const trying = V({ record: rec("too-slow", { reason: "ratio", windowMs: 27000 }), paused: false });
  assert.ok(/chose to try/.test(trying.text), "copy follows the real flag state");
  assert.deepStrictEqual(trying.actions, ["captions-only", "remove"]);
  assert.ok(/memory/.test(V({ record: rec("too-slow", { reason: "memory", memGb: 2, windowMs: null }), paused: true }).body));
  assert.ok(/in time/.test(V({ record: rec("too-slow", { reason: "timeout", windowMs: null }), paused: true }).body));
});

// ---- copy rules ----------------------------------------------------------------------

test("copy has no em-dashes, banned words or absolute claims", () => {
  const all = JSON.stringify(P.COPY);
  assert.ok(!new RegExp("[\\u2013\\u2014]").test(all));
  assert.ok(!new RegExp(["hon" + "est", "truth" + "ful", "gen" + "uine"].join("|"), "i").test(all));
  assert.ok(!/100%|guarantee/i.test(all));
  assert.strictEqual(P.COPY.pill, "Your computer is busy, so muting is falling behind. Closing other apps or tabs helps.");
});

console.log("pace_test.js: " + passed + "/" + (passed + failed) + " passed");
if (failed) process.exit(1);
