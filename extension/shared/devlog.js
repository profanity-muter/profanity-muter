// shared/devlog.js
// Plain script (NOT an ES module) - loaded as an isolated-world content
// script AFTER shared/wordlist.js and BEFORE content.js/captions.js (see
// manifest.json content_scripts order). Defines globalThis.PMDevlog.
//
// WHY THIS EXISTS
// ---------------
// The question that keeps coming up and could not be answered after the
// fact is: "why did word X get through on video Y?". Everything needed to
// answer it already existed in memory at the time (the analyzed windows,
// the matches found in each, the padded mute intervals, which regions
// played while still unanalyzed) - but all of it lived only in the
// per-tab console ring buffer in content.js, which dies with the tab and
// is only recoverable if the user happened to click "Copy logs" BEFORE
// navigating away. By the time anyone asks the question, the evidence is
// gone.
//
// This module keeps a small, durable, structured record of the last 10
// videos watched in chrome.storage.local under `pm_devlog`, and the
// popup's "Copy debug log" button hands the whole thing over as JSON. It
// is deliberately NOT a second copy of the console log: it stores the
// decisions and their inputs (window spans, matched words + timestamps,
// mute intervals, unanalyzed-playback gaps, caption censor events,
// errors), not the running commentary.
//
// Storage schema (chrome.storage.LOCAL - NOT synced; this is per-install
// diagnostic data, write-frequent, and can approach 256KB):
//
//   pm_devlog  { version: 1, videos: Entry[] }   default absent -> treated
//              as {version: 1, videos: []}. `videos` is OLDEST FIRST,
//              newest last, at most MAX_VIDEOS (10) long. One entry per
//              videoId; re-watching a video already in the ring UPDATES
//              its entry and moves it to the newest slot rather than
//              adding a duplicate.
//
//   Entry = {
//     videoId:    string        - the YouTube `v` param (or pathname), the
//                                 same id content.js keys its session on
//     title:      string|null   - document.title at session start (refined
//                                 once the player has actually resolved,
//                                 since at document_start it is often still
//                                 the pre-navigation title)
//     startedAt:  number        - Date.now() when the video's session began
//     version:    string        - extension version from the manifest
//     settings:   {enabled, strictness, wordlistSource, wordCount,
//                  additionalWordCount, catchupMode, muteAudio,
//                  censorCaptions, padding}
//                                 - RESOLVED settings snapshot at video
//                                 start (see below). Deliberately NOT the
//                                 full word list: a custom list can be
//                                 thousands of entries and is the single
//                                 biggest size risk in this whole record,
//                                 while `wordlistSource` + `wordCount` is
//                                 what actually answers "was the word even
//                                 in the active list". As of 0.1.29
//                                 `wordlistSource` names the built-in TIER
//                                 and the user's own count together
//                                 ("tier:strict+own:3"), since the active
//                                 list is tier + additions and a bare tier
//                                 name no longer says where a match could
//                                 have come from.
//     windows:    Window[]      - one per analyzed audio window
//     gaps:       Gap[]         - unanalyzed-playback periods
//     captions:   CaptionEvent[]- caption censor events
//     captionCount: number      - TOTAL caption censor events, including
//                                 ones dropped from `captions` by the cap
//                                 below (so the list being short never
//                                 reads as "captions weren't censoring")
//     errors:     ErrorEvent[]  - TERROR/pipeline errors
//     truncated:  boolean       - true once the size guard has dropped
//                                 anything from this entry (see
//                                 enforceSizeCap); a consumer must never
//                                 read a truncated entry as complete
//   }
//
//   Window = {
//     t0, t1:              number  - media-time span of the analyzed window
//     transcriptWordCount: number  - how many words the transcript held
//     matches:             [{word, t}]        - matched word/phrase + the
//                                               media time it starts at
//     muteIntervals:       [{start, end}]     - the PADDED intervals those
//                                               matches produced
//     text?:               string  - 0.1.67: the recognized words as the
//                                    matcher saw them (after loop collapse
//                                    and overlap dedupe), space-joined, each
//                                    matched word wrapped in {braces}.
//                                    Absent when filtering is off. Bounded:
//                                    see MAX_TEXT_CHARS / TEXT_VIDEOS. A
//                                    loop collapse is recorded in `errors`
//                                    as [PM-HALLUCINATION] with the window
//                                    span, the phrase and the repeat count.
//   }
//
//   textDropped: true (0.1.67) on an entry once any window text was
//                dropped by the caps below, so a missing text never reads
//                as "nothing was said".
//
//   Gap = {start, end, mode, reason?, open?}  - a period during which playback advanced
//                               while the playhead was NOT covered by any
//                               analyzed region: exactly the audio that
//                               catch-up mode "play" lets through
//                               unchecked. Recorded in EVERY catch-up mode
//                               (with `mode` naming the one in force), so
//                               the same record answers both "what did
//                               play mode leak" and "what would it have
//                               leaked if I turned it on".
//                               `open: true` (0.1.67) marks a gap still
//                               growing at the last write: its end is the
//                               playhead then, not where it finally closed.
//
//   CaptionEvent = {t, original, censored}  - one word actually rewritten
//                               in the caption DOM, at media time `t`.
//                               Per-WORD, not per-segment: the audio
//                               transcript (Window.text) already says
//                               what was said, and only once.
//
//   ErrorEvent = {t, wall, text} - `t` is media time (or null if unknown),
//                               `wall` is Date.now().
//
// 0.1.67: window text is recorded by default (it was behind a console-only
// pm_devlogVerbose flag, now retired), because without it a miss cannot be
// told apart as "misheard" vs "not matched" vs "never analyzed". It stays in
// this local record and leaves the device only in a report the user copies
// or sends. Size is bounded so it can never push out what was here before:
// MAX_TEXT_CHARS per video, text only in the TEXT_VIDEOS newest videos, and
// the size guard sheds text before anything else.
//
// Like shared/wordlist.js, this file is written so the pure logic works
// with zero dependency on chrome.* - see PMDevlogCore below - so it can be
// required directly under Node for unit tests (test/devlog_test.js). All
// chrome.storage wiring is guarded so a context without chrome.* (Node, a
// stripped page) never throws.

(function (root) {
  "use strict";

  // ---- tunables ----------------------------------------------------------
  // MAX_VIDEOS is the product requirement (last 10 videos). The rest are
  // per-entry sanity ceilings that keep a single very long video from
  // filling the whole budget by itself before the size guard ever runs -
  // the size guard is the backstop, these are the routine bound. A 3-hour
  // video analyzed in ~10s windows produces ~1000 windows, so 600 keeps
  // the most recent ~1.7 hours of analysis for a worst-case long video and
  // is comfortably under the byte cap for anything normal.
  var SCHEMA_VERSION = 1;
  var MAX_VIDEOS = 10;
  var MAX_WINDOWS = 600;
  var MAX_GAPS = 300;
  var MAX_CAPTIONS = 400;
  var MAX_ERRORS = 100;
  // Health transitions are rare by construction (one verdict per state
  // change, throttled to one evaluation per 15s of playback), so a small
  // cap is plenty and a runaway is itself a bug worth capping.
  var MAX_HEALTH = 40;
  // ~256KB serialized. Measured against JSON.stringify's output length
  // (UTF-16 code units, not bytes) - deliberately the cheap approximation
  // rather than a TextEncoder round trip on every flush; for ASCII-ish
  // English content the two agree, and for content where they don't, the
  // code-unit count is an UNDER-estimate of bytes only for astral-plane
  // characters (rare in this data), while chrome.storage.local's own quota
  // is an order of magnitude larger (10MB unlimited-storage-free) than this
  // self-imposed cap. Being off by a little here has no failure mode.
  var MAX_BYTES = 256 * 1024;
  // Errors logged before any video session has started (e.g. a failed
  // chrome.runtime.connect during content.js's own startup, which happens
  // BEFORE its first resetSession call) are held here and attached to the
  // first entry created. Without this, the single most diagnostic class of
  // error - the pipeline failing to come up at all - would be the one class
  // that never makes it into the log.
  var MAX_PENDING_ERRORS = 20;
  // 0.1.67: window text caps. A 20-minute talk at ~145 words a minute is
  // ~15K characters (soak logs), so 20K holds about 25 minutes of steady
  // speech per video; past that the OLDEST windows lose their text first.
  // Only the 3 newest videos keep text (the report's TRUNCATE_TO_VIDEOS), so
  // text adds at most ~60KB to the log.
  var MAX_TEXT_CHARS = 20000;
  var TEXT_VIDEOS = 3;

  // ---- flush batching ----------------------------------------------------
  // chrome.storage.local has a write budget and this module is fed from an
  // rAF-cadence tick loop and a per-window transcription callback - writing
  // on every event would be both wasteful and, on a busy video, close to
  // rate-limiting. Everything mutates an in-memory entry; storage sees at
  // most one read-modify-write every FLUSH_MS, plus one final flush on
  // pagehide (which is the flush that actually matters, since that is when
  // the tab is about to take the in-memory copy with it).
  var FLUSH_MS = 5000;

  // ======================================================================
  // PURE CORE - no chrome.*, no DOM, no timers. Everything below this line
  // that touches the browser goes through it. Exported for Node tests.
  // ======================================================================

  function emptyLog() {
    return { version: SCHEMA_VERSION, videos: [] };
  }

  // Coerce whatever came back from storage into a well-formed log. A
  // corrupted/foreign value is replaced wholesale rather than merged: this
  // is diagnostic data, and silently carrying half-parsed junk forward
  // would poison every later read of it.
  function normalizeLog(raw) {
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.videos)) {
      return emptyLog();
    }
    return { version: SCHEMA_VERSION, videos: raw.videos.slice() };
  }

  function createEntry(meta) {
    meta = meta || {};
    return {
      videoId: meta.videoId == null ? "unknown" : String(meta.videoId),
      title: meta.title == null ? null : String(meta.title),
      startedAt: typeof meta.startedAt === "number" ? meta.startedAt : Date.now(),
      version: meta.version == null ? "unknown" : String(meta.version),
      settings: meta.settings || null,
      windows: [],
      gaps: [],
      captions: [],
      captionCount: 0,
      errors: [],
      // 0.1.32: health verdicts for this video, oldest first. Every
      // transition, in both directions, so a log shows not just that a
      // warning fired but whether it later cleared. Deliberately NOT
      // trimmed by the size guard below: the whole list is a handful of
      // small records, and it is the single most useful thing in the file
      // when the question is "was the extension even working".
      health: [],
      // 0.1.37: language decisions, including the ones that declined to
      // act. A wrong switch swaps the active word list to another
      // language's pack and stops English profanity matching entirely, so
      // "why did it think this was Korean" has to be answerable from a
      // pasted log rather than reproduced.
      language: [],
      // 0.1.41: run topology decisions (boundary suppressed, run opened,
      // run retired, rebuild requested). A seek storm reshapes which demux
      // run serves which region, and when that mapping goes wrong the
      // symptom is audio that simply never decodes. Without these records
      // a paste shows the consequence and none of the decisions.
      runs: [],
      // 0.1.42: seek-preemption decisions, including the declines. The
      // wager (estimated remaining work against respawn cost) is only
      // checkable after the fact if both sides of it were recorded.
      preempt: [],
      truncated: false
    };
  }

  // Bounded push: keeps the NEWEST `max` items. Oldest-first ordering is
  // preserved throughout, so "drop the oldest" is always a shift from the
  // front, here and in the size guard.
  function pushCapped(list, item, max) {
    list.push(item);
    while (list.length > max) list.shift();
    return list;
  }

  // Upsert `entry` into `log` as the NEWEST video and trim the ring to
  // MAX_VIDEOS. Re-watching a video already present updates that entry in
  // place (by videoId) and moves it to the newest slot instead of creating
  // a duplicate - otherwise a page refresh, which starts a fresh session
  // for the same videoId, would burn two of the ten slots on one video.
  function mergeEntry(log, entry, maxVideos) {
    maxVideos = maxVideos || MAX_VIDEOS;
    var out = normalizeLog(log);
    var kept = [];
    for (var i = 0; i < out.videos.length; i++) {
      if (out.videos[i] && out.videos[i].videoId === entry.videoId) continue;
      kept.push(out.videos[i]);
    }
    kept.push(entry);
    while (kept.length > maxVideos) kept.shift();
    out.videos = kept;
    return out;
  }

  function serializedSize(log) {
    try {
      return JSON.stringify(log).length;
    } catch (e) {
      return Infinity;
    }
  }

  // Size guard. Drop order, per spec: window TEXT first (0.1.67), then
  // oldest VIDEOS, then oldest WINDOWS within the oldest surviving video.
  //
  // The video-dropping phase deliberately stops at one video rather than
  // emptying the ring: the newest entry is the video the user is watching
  // right now, i.e. the one they are almost certainly asking about, so it
  // is never dropped whole - it gets trimmed from the inside instead.
  //
  // Within-entry trimming walks oldest-video-first and, inside each,
  // drops the oldest windows (the largest field by far) before falling back to the other lists. Any entry that
  // loses anything is stamped `truncated: true` so a reader can never
  // mistake a trimmed entry for a complete one.
  //
  // NOTE: entries are trimmed IN PLACE (normalizeLog copies the videos
  // array, not the entries in it). That is deliberate - the newest entry
  // is the live in-memory `current` object, and a window dropped to fit the
  // budget should stay dropped rather than being re-serialized on the next
  // flush and re-dropped forever.
  function enforceSizeCap(log, maxBytes) {
    maxBytes = maxBytes || MAX_BYTES;
    var out = normalizeLog(log);
    if (serializedSize(out) <= maxBytes) return out;

    // Phase 0 (0.1.67): window text goes first, oldest video first, so it
    // never evicts anything the log held before it existed.
    for (var v = 0; v < out.videos.length && serializedSize(out) > maxBytes; v++) {
      dropText(out.videos[v], 0);
    }
    if (serializedSize(out) <= maxBytes) return out;

    // Phase 1: oldest videos first, down to a single (newest) entry.
    while (out.videos.length > 1 && serializedSize(out) > maxBytes) {
      out.videos.shift();
    }
    if (serializedSize(out) <= maxBytes) return out;

    // Phase 2: oldest windows within the oldest surviving video, then the
    // remaining lists; if a single entry is somehow still over budget with
    // everything trimmed, there is nothing left to shed and we return the
    // smallest form we can produce.
    var guard = 0;
    while (serializedSize(out) > maxBytes && guard++ < 100000) {
      var trimmed = false;
      for (var i = 0; i < out.videos.length && !trimmed; i++) {
        var e = out.videos[i];
        if (!e) continue;
        if (e.windows && e.windows.length) {
          e.windows.shift();
          e.truncated = true;
          trimmed = true;
        } else if (e.captions && e.captions.length) {
          e.captions.shift(); // captionCount deliberately survives the trim
          e.truncated = true;
          trimmed = true;
        } else if (e.gaps && e.gaps.length) {
          e.gaps.shift();
          e.truncated = true;
          trimmed = true;
        } else if (e.errors && e.errors.length) {
          e.errors.shift();
          e.truncated = true;
          trimmed = true;
        }
      }
      if (!trimmed) break; // nothing left anywhere to drop
    }
    return out;
  }

  // Round a media-time number to 2dp, preserving null/undefined and
  // rejecting NaN/Infinity. Every timestamp stored anywhere in this record
  // goes through here: raw floats like 12.340000000000002 are both noise
  // and, multiplied across a thousand windows, real bytes.
  function t2(n) {
    if (typeof n !== "number" || !isFinite(n)) return null;
    return Math.round(n * 100) / 100;
  }

  // Drop window text, oldest windows first, until the entry's text fits in
  // `maxChars` (0: drop it all). Marks the entry textDropped. In place.
  function dropText(entry, maxChars) {
    var ws = (entry && entry.windows) || [];
    var total = 0;
    for (var i = 0; i < ws.length; i++) if (ws[i] && ws[i].text) total += ws[i].text.length;
    for (var j = 0; j < ws.length && total > maxChars; j++) {
      if (!ws[j] || !ws[j].text) continue;
      total -= ws[j].text.length;
      delete ws[j].text;
      entry.textDropped = true;
    }
  }

  // Text only in the TEXT_VIDEOS newest entries of a (merged) log. In place.
  function limitTextVideos(log, keep) {
    var vs = log.videos;
    for (var i = 0; i < vs.length - keep; i++) dropText(vs[i], 0);
    return log;
  }

  function normalizeWindow(w) {
    w = w || {};
    var matches = [];
    var rawMatches = w.matches || [];
    for (var i = 0; i < rawMatches.length; i++) {
      matches.push({ word: String(rawMatches[i].word), t: t2(rawMatches[i].t) });
    }
    var intervals = [];
    var rawIntervals = w.muteIntervals || [];
    for (var j = 0; j < rawIntervals.length; j++) {
      intervals.push({ start: t2(rawIntervals[j].start), end: t2(rawIntervals[j].end) });
    }
    var out = {
      t0: t2(w.t0),
      t1: t2(w.t1),
      transcriptWordCount: typeof w.transcriptWordCount === "number" ? w.transcriptWordCount : 0,
      matches: matches,
      muteIntervals: intervals
    };
    if (typeof w.text === "string" && w.text) out.text = w.text;
    return out;
  }

  // Which words a censorText() pass actually rewrote, derived by aligning
  // the original and censored strings token by token.
  //
  // This alignment is sound because of a specific property of
  // wordlist.js's censorTextCore: both its phrase path (censorPhrase maps
  // word-by-word over the phrase, preserving the whitespace splits) and
  // its single-token path (a regex replace of one token with censorWord's
  // output) preserve the whitespace-separated token COUNT. The one path
  // that does not is substringMode (used only by packs configured for it),
  // which can collapse or reshape tokens - that case is detected by the
  // length mismatch and reported as "unknown", so the caller records a
  // count without inventing a per-word attribution it cannot actually make.
  // Returns [] when nothing changed.
  function diffCensored(original, censored) {
    if (typeof original !== "string" || typeof censored !== "string") return [];
    if (original === censored) return [];
    var a = original.split(/\s+/);
    var b = censored.split(/\s+/);
    if (a.length !== b.length) return null; // caller: count-only, no attribution
    var out = [];
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) out.push({ original: a[i], censored: b[i] });
    }
    return out;
  }

  var PMDevlogCore = {
    SCHEMA_VERSION: SCHEMA_VERSION,
    MAX_VIDEOS: MAX_VIDEOS,
    MAX_WINDOWS: MAX_WINDOWS,
    MAX_GAPS: MAX_GAPS,
    MAX_CAPTIONS: MAX_CAPTIONS,
    MAX_ERRORS: MAX_ERRORS,
    MAX_BYTES: MAX_BYTES,
    MAX_TEXT_CHARS: MAX_TEXT_CHARS,
    TEXT_VIDEOS: TEXT_VIDEOS,
    dropText: dropText,
    limitTextVideos: limitTextVideos,
    emptyLog: emptyLog,
    normalizeLog: normalizeLog,
    createEntry: createEntry,
    pushCapped: pushCapped,
    mergeEntry: mergeEntry,
    serializedSize: serializedSize,
    enforceSizeCap: enforceSizeCap,
    normalizeWindow: normalizeWindow,
    diffCensored: diffCensored,
    t2: t2
  };

  // ======================================================================
  // BROWSER WIRING - in-memory current entry + batched storage flush.
  // ======================================================================

  // Only the CURRENT video's entry is held in memory. The ring itself lives
  // in storage and is only ever touched through a read-modify-write at
  // flush time. This is deliberate: it means two tabs watching two videos
  // both end up in the ring instead of one tab's stale in-memory copy of
  // the whole log clobbering the other's, and it means this module holds
  // O(one video) of memory regardless of how long the browser session runs.
  var current = null;
  var dirty = false;
  var flushTimer = null;
  var pendingErrors = [];
  // 0.1.67: gaps still open (content.js slot key -> record). Never pushed
  // into current.gaps; each flush writes them alongside the closed ones,
  // marked `open: true`, so a page that dies before its final flush lands
  // loses at most one FLUSH_MS of the gap. The close replaces it.
  var openGaps = {};
  // Media-time source, installed by content.js (which owns <video>
  // resolution - there are routinely several <video> elements on a YouTube
  // page and picking the wrong one is a solved problem over there, not one
  // worth solving twice). Until it is set, timestamps record as null rather
  // than as a wrong number.
  var timeSource = null;

  function hasLocalStorage() {
    return (
      typeof chrome !== "undefined" &&
      chrome &&
      chrome.storage &&
      chrome.storage.local &&
      typeof chrome.storage.local.get === "function" &&
      typeof chrome.storage.local.set === "function"
    );
  }

  function now() {
    return Date.now();
  }

  function mediaTime() {
    if (typeof timeSource !== "function") return null;
    try {
      return t2(timeSource());
    } catch (e) {
      return null;
    }
  }

  function setTimeSource(fn) {
    timeSource = typeof fn === "function" ? fn : null;
  }

  function markDirty() {
    dirty = true;
    scheduleFlush();
  }

  function scheduleFlush() {
    if (flushTimer || !hasLocalStorage()) return;
    try {
      flushTimer = setTimeout(function () {
        flushTimer = null;
        flush();
      }, FLUSH_MS);
    } catch (e) {
      flushTimer = null;
    }
  }

  // Read-modify-write the ring. Never throws into a caller: every logging
  // entry point is on a hot path in the muting pipeline, and a storage
  // failure must degrade to "no debug log", never to "muting broke".
  function flush() {
    if (!dirty || !current || !hasLocalStorage()) return;
    dirty = false;
    var live = current;
    var entry = withOpenGaps(live);
    try {
      chrome.storage.local.get(["pm_devlog"], function (items) {
        try {
          if (chrome.runtime && chrome.runtime.lastError) return;
          var merged = limitTextVideos(mergeEntry(items && items.pm_devlog, entry), TEXT_VIDEOS);
          merged = enforceSizeCap(merged, MAX_BYTES);
          if (entry.truncated) live.truncated = true;
          if (entry.textDropped) live.textDropped = true;
          chrome.storage.local.set({ pm_devlog: merged }, function () {
            // Swallow lastError explicitly: reading it is what stops Chrome
            // logging "Unchecked runtime.lastError" noise into the very
            // Errors page this feature exists to make unnecessary.
            if (chrome.runtime && chrome.runtime.lastError) return;
          });
        } catch (e) {
          /* ignore */
        }
      });
    } catch (e) {
      /* ignore */
    }
  }

  // The entry as it should be written: `current` itself, or a shallow copy
  // whose gaps list also carries the open gaps. The copy shares every other
  // list with `current`, so the size guard's in-place trims still stick.
  function withOpenGaps(entry) {
    var extra = [];
    for (var k in openGaps) if (openGaps[k]) extra.push(openGaps[k]);
    if (!extra.length) return entry;
    var copy = {};
    for (var f in entry) copy[f] = entry[f];
    copy.gaps = entry.gaps.concat(extra);
    return copy;
  }

  // Force an immediate flush (pagehide, video change). Cancels any pending
  // timer so the two paths can't both fire a write for the same state.
  function flushNow() {
    if (flushTimer) {
      try {
        clearTimeout(flushTimer);
      } catch (e) {}
      flushTimer = null;
    }
    flush();
  }

  // ---- public logging API ------------------------------------------------

  // Begin a new video's entry. Flushes the outgoing entry first, so the
  // video the user just left is durable before its in-memory copy is
  // dropped - a video change is exactly when the previous video's evidence
  // becomes the thing worth keeping.
  function startVideo(videoId, meta) {
    meta = meta || {};
    flushNow();
    openGaps = {};
    current = createEntry({
      videoId: videoId,
      title: meta.title,
      version: meta.version,
      settings: meta.settings || null,
      startedAt: now()
    });
    // Attach anything logged before there was an entry to attach it to.
    for (var i = 0; i < pendingErrors.length; i++) {
      pushCapped(current.errors, pendingErrors[i], MAX_ERRORS);
    }
    pendingErrors = [];
    markDirty();
  }

  // Refine the entry's metadata after the fact. content.js calls this once
  // the player element has actually resolved, because at document_start
  // (when startVideo runs) document.title is still frequently the previous
  // page's title on a YouTube SPA navigation, and PMWordlist may not have
  // finished its first async settings refresh either.
  function updateMeta(meta) {
    if (!current || !meta) return;
    if (meta.title != null) current.title = String(meta.title);
    if (meta.version != null) current.version = String(meta.version);
    if (meta.settings) current.settings = meta.settings;
    markDirty();
  }

  function logWindow(w) {
    if (!current) return;
    pushCapped(current.windows, normalizeWindow(w), MAX_WINDOWS);
    dropText(current, MAX_TEXT_CHARS);
    markDirty();
  }

  function gapRecord(gap) {
    var start = t2(gap.start);
    var end = t2(gap.end);
    if (start == null || end == null || end <= start) return null;
    var rec = { start: start, end: end, mode: String(gap.mode || "unknown") };
    // 0.1.66: why analysis was suspended (backoff | autopause | unanalyzable);
    // absent on an ordinary catch-up gap.
    if (gap.reason) rec.reason = String(gap.reason);
    return rec;
  }

  function logGap(gap) {
    if (!current || !gap) return;
    var rec = gapRecord(gap);
    if (!rec) return;
    pushCapped(current.gaps, rec, MAX_GAPS);
    markDirty();
  }

  // 0.1.67: checkpoint (or, with a null gap, forget) the gap still open in
  // content.js slot `key`. Called on every tick of a growing gap; it only
  // marks the entry dirty, so storage still sees one write per FLUSH_MS.
  function setOpenGap(key, gap) {
    if (!current) return;
    var rec = gap ? gapRecord(gap) : null;
    if (rec) rec.open = true;
    if (!rec && !openGaps[key]) return;
    openGaps[key] = rec;
    markDirty();
  }

  // Record a caption censor pass. Takes the BEFORE and AFTER text of a
  // single caption node and stores only the words that actually changed
  // (see diffCensored) - never the surrounding caption text, which would
  // amount to persisting a transcript of the video.
  function logCaptionCensor(original, censored) {
    if (!current) return;
    var pairs = diffCensored(original, censored);
    if (pairs === null) {
      // Token counts didn't align (substringMode pack) - count it, but
      // don't guess at which word became which.
      current.captionCount++;
      markDirty();
      return;
    }
    if (!pairs.length) return;
    var t = mediaTime();
    for (var i = 0; i < pairs.length; i++) {
      current.captionCount++;
      pushCapped(
        current.captions,
        { t: t, original: pairs[i].original, censored: pairs[i].censored },
        MAX_CAPTIONS
      );
    }
    markDirty();
  }

  // A health verdict transition (see shared/health.js). Kept separate from
  // `errors` because it is a CONCLUSION, not a symptom: errors say what
  // went wrong, this says whether the extension was working, which is the
  // question a user's report actually starts from.
  function logHealth(entry) {
    if (!current || !entry) return;
    pushCapped(
      current.health,
      {
        t: mediaTime(),
        wall: now(),
        status: String(entry.status || "unknown"),
        reason: entry.reason == null ? null : String(entry.reason),
        playbackMs: typeof entry.playbackMs === "number" ? entry.playbackMs : null,
        windowsCompleted:
          typeof entry.windowsCompleted === "number" ? entry.windowsCompleted : null,
        audioSegments: typeof entry.audioSegments === "number" ? entry.audioSegments : null
      },
      MAX_HEALTH
    );
    markDirty();
  }

  function logLanguage(entry) {
    if (!current || !entry) return;
    pushCapped(
      current.language,
      {
        t: mediaTime(),
        wall: now(),
        observed: entry.observed == null ? null : String(entry.observed),
        score: typeof entry.score === "number" ? entry.score : null,
        action: String(entry.action || "unknown"),
        reason: entry.reason == null ? null : String(entry.reason),
        active: entry.active == null ? null : String(entry.active),
        model: entry.model == null ? null : String(entry.model)
      },
      MAX_HEALTH
    );
    markDirty();
  }

  function logRunTopology(entry) {
    if (!current || !entry) return;
    pushCapped(
      current.runs,
      {
        t: mediaTime(),
        wall: now(),
        event: String(entry.event || "unknown"),
        reason: entry.reason == null ? null : String(entry.reason),
        spanStart: typeof entry.spanStart === "number" ? entry.spanStart : null,
        spanEnd: typeof entry.spanEnd === "number" ? entry.spanEnd : null,
        atS: typeof entry.atS === "number" ? entry.atS : null
      },
      MAX_HEALTH
    );
    markDirty();
  }

  function logPreempt(entry) {
    if (!current || !entry) return;
    pushCapped(
      current.preempt,
      {
        t: mediaTime(),
        wall: now(),
        action: String(entry.action || "unknown"),
        reason: entry.reason == null ? null : String(entry.reason),
        remainingMs: typeof entry.remainingMs === "number" ? Math.round(entry.remainingMs) : null,
        costMs: typeof entry.costMs === "number" ? Math.round(entry.costMs) : null,
        actualCostMs: typeof entry.actualCostMs === "number" ? entry.actualCostMs : null
      },
      MAX_HEALTH
    );
    markDirty();
  }

  function logError(text) {
    var ev = { t: mediaTime(), wall: now(), text: String(text) };
    if (!current) {
      pushCapped(pendingErrors, ev, MAX_PENDING_ERRORS);
      return;
    }
    pushCapped(current.errors, ev, MAX_ERRORS);
    markDirty();
  }

  // Final flush when the page goes away. `pagehide` (not `unload`) for the
  // same reason content.js's stats flush uses it: it is the event that
  // actually fires on a bfcache-eligible navigation. content.js registers
  // its own pagehide handler for pm_stats; these are independent listeners
  // on independent state and don't need to coordinate.
  if (typeof window !== "undefined" && window.addEventListener) {
    try {
      window.addEventListener("pagehide", function () {
        flushNow();
      });
    } catch (e) {
      /* ignore */
    }
  }

  root.PMDevlog = {
    startVideo: startVideo,
    updateMeta: updateMeta,
    logWindow: logWindow,
    logGap: logGap,
    setOpenGap: setOpenGap,
    logCaptionCensor: logCaptionCensor,
    logError: logError,
    logHealth: logHealth,
    logLanguage: logLanguage,
    logRunTopology: logRunTopology,
    logPreempt: logPreempt,
    setTimeSource: setTimeSource,
    flushNow: flushNow,
    // exposed for tests/inspection; not part of the contract consumers use
    _core: PMDevlogCore,
    _current: function () { return current; }
  };

  // Also expose the core for Node-based unit testing via module.exports,
  // without turning this file into an ES module (same pattern as
  // shared/wordlist.js).
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { PMDevlogCore: PMDevlogCore };
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
