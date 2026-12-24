// report/report.js
// The "Report a problem" page. Reachable from the popup's Debugging row
// and from the last screen of onboarding, and deliberately NOT gated by
// the parental lock: someone hitting a problem must always be able to
// report it, and nothing here changes a setting. The debug log is gated,
// though (0.1.67): it carries watched titles and what was said, so with a
// lock set it is withheld unless the unlocked popup opened this page
// (pm_reportUnlocked, see popup.js openReportProblem). A deterrent like the
// lock itself: devtools on this page can still read storage.
//
// All assembly lives in shared/report.js (pure, unit-tested). This file
// is the DOM around it: read storage, fill the form, and on send do the
// two things that need a browser - write the clipboard and open a mail
// draft. See shared/report.js's header for why it's clipboard-and-paste
// rather than an attachment.

(function () {
  "use strict";

  var whatEl = document.getElementById("rp-what");
  var videoEl = document.getElementById("rp-video");
  var consentEl = document.getElementById("rp-consent");
  var logSummaryEl = document.getElementById("rp-log-summary");
  var sendEl = document.getElementById("rp-send");
  var statusEl = document.getElementById("rp-status");
  var doneEl = document.getElementById("rp-done");
  var mailtoEl = document.getElementById("rp-mailto");
  var emailEl = document.getElementById("rp-email");
  var copyAgainEl = document.getElementById("rp-copy-again");
  var consentRowEl = document.getElementById("rp-consent-row");
  var lockedEl = document.getElementById("rp-locked");

  var hasLocalStorage =
    typeof chrome !== "undefined" &&
    chrome &&
    chrome.storage &&
    chrome.storage.local;

  // The devlog as read at page load. Held in memory so "Send" doesn't
  // race a second storage read, and so "copy again" reproduces exactly
  // what was copied the first time.
  var devlog = null;
  var speedCheck = null; // pm_speedCheck (0.1.65), machine facts only
  var logLocked = false; // set once storage is read; devlog stays null until then

  function includeLog() { return !logLocked && consentEl.checked; }
  // Will the clipboard actually carry a log? Drives "full log" vs "report"
  // in the copy text (0.1.67), so it never promises a log that isn't there.
  function logIncluded() { return includeLog() && !!(devlog && devlog.videos && devlog.videos.length); }

  function reportApi() {
    return (typeof window !== "undefined" && window.PMReport) || null;
  }

  function supportEmail() {
    var m = (typeof window !== "undefined" && window.PMMoments) || null;
    return (m && m.SUPPORT_EMAIL) || "";
  }

  function extensionVersion() {
    try {
      return chrome.runtime.getManifest().version;
    } catch (e) {
      return "unknown";
    }
  }

  function setStatus(text) {
    statusEl.textContent = text || "";
    if (text) {
      window.clearTimeout(setStatus._t);
      setStatus._t = window.setTimeout(function () {
        statusEl.textContent = "";
      }, 4000);
    }
  }

  function show(el, visible) {
    el.classList.toggle("pm-hidden", !visible);
    el.setAttribute("aria-hidden", visible ? "false" : "true");
  }

  // A one-line, plain summary of what the checkbox will actually attach,
  // in numbers rather than adjectives - including the truncation, before
  // it happens rather than as a surprise inside the report.
  function renderLogSummary() {
    var what = document.querySelectorAll(".rp-copy-what");
    for (var i = 0; i < what.length; i++) what[i].textContent = logIncluded() ? "full log" : "report";
    var api = reportApi();
    if (!api) return;
    if (!includeLog()) {
      logSummaryEl.textContent = "No debug log will be included.";
      return;
    }
    if (!devlog || !devlog.videos || !devlog.videos.length) {
      logSummaryEl.textContent =
        "No debug log has been recorded yet - that's fine, send the report anyway.";
      return;
    }
    var trim = api.truncateDevlog(devlog);
    if (trim.truncated) {
      logSummaryEl.textContent =
        "Your log covers " +
        trim.originalVideos +
        " videos and is too large to send in full, so the " +
        trim.videosIncluded +
        " most recent will be included.";
      return;
    }
    logSummaryEl.textContent =
      "Will include " + trim.videosIncluded + " recent video(s) of activity.";
  }

  function load() {
    if (!hasLocalStorage) {
      renderLogSummary();
      return;
    }
    readLock(function (locked) {
      logLocked = locked;
      if (locked) {
        show(consentRowEl, false);
        show(logSummaryEl, false);
        show(lockedEl, true);
      }
      chrome.storage.local.get(["pm_devlog", "pm_speedCheck"], onLocal);
    });
  }

  // Calls back true when a lock is set and no fresh unlock signal was left
  // by the popup. The signal is consumed here, so it opens one page load.
  function readLock(cb) {
    var session = chrome.storage.session;
    chrome.storage.sync.get(["pm_lock"], function (items) {
      var record = (items && items.pm_lock) || null;
      var lockApi = window.PMLock;
      // Unreadable or no lock module: a real record still counts as set.
      var lockSet = lockApi ? lockApi.isLockRecord(record) : !!record;
      if (!lockSet || !session) { cb(lockSet); return; }
      session.get(["pm_reportUnlocked"], function (s) {
        session.remove("pm_reportUnlocked", function () {});
        cb(reportApi().isLogLocked(true, s && s.pm_reportUnlocked, Date.now()));
      });
    });
  }

  function onLocal(items) {
    if (chrome.runtime && chrome.runtime.lastError) {
      renderLogSummary();
      return;
    }
    devlog = (items && items.pm_devlog) || null;
    speedCheck = (items && items.pm_speedCheck) || null;
    var api = reportApi();
    // Prefill the video field from the newest devlog entry, so the user
    // doesn't have to go back and find the video they were watching.
    // Only ever a prefill - it stays fully editable and clearable.
    // Not while locked (0.1.67): the link names a watched video.
    if (api && !videoEl.value && !logLocked) {
      videoEl.value = api.latestVideoUrl(devlog);
    }
    renderLogSummary();
  }

  function currentReport() {
    var api = reportApi();
    return api.buildReport({
      extensionVersion: extensionVersion(),
      userAgent: (typeof navigator !== "undefined" && navigator.userAgent) || "unknown",
      whatHappened: whatEl.value,
      videoUrl: videoEl.value.trim(),
      includeLog: includeLog(),
      logLocked: logLocked,
      devlog: devlog,
      speedCheck: speedCheck,
      now: Date.now()
    });
  }

  function copyReport() {
    var api = reportApi();
    if (!api) return Promise.reject(new Error("report module missing"));
    if (!navigator.clipboard || !navigator.clipboard.writeText) {
      return Promise.reject(new Error("clipboard unavailable"));
    }
    return navigator.clipboard.writeText(api.reportToJson(currentReport()));
  }

  // The mail draft (Tier 1). Carries the compact, counts-only summary in
  // the body so the report is actionable even if nobody pastes anything;
  // see shared/report.js for why that inversion was the point of 0.1.33.
  // The consent checkbox governs per-video data in BOTH tiers.
  function currentMailto() {
    var api = reportApi();
    return api.buildMailto({
      email: supportEmail(),
      extensionVersion: extensionVersion(),
      userAgent: (typeof navigator !== "undefined" && navigator.userAgent) || "",
      whatHappened: whatEl.value,
      videoUrl: videoEl.value.trim(),
      devlog: includeLog() ? devlog : null,
      speedCheck: speedCheck,
      logWithheld: !includeLog(),
      logLocked: logLocked
    });
  }

  function send() {
    var api = reportApi();
    if (!api) return;
    copyReport().then(
      function () {
        var mailto = currentMailto();
        mailtoEl.href = mailto;
        emailEl.textContent = supportEmail();
        show(doneEl, true);
        setStatus("Report copied");
        // Open the draft by clicking the same anchor the user can click
        // themselves, rather than assigning location - if no mail client
        // is configured, nothing happens and the visible fallback link
        // (plus the plain address next to it) is already on screen.
        try {
          mailtoEl.click();
        } catch (e) {
          /* the fallback link is right there */
        }
      },
      function () {
        // Never a dead end: if the clipboard is unavailable, the report
        // still has to be gettable, so fall back to selecting it in the
        // textarea for a manual copy.
        // The clipboard is the OPTIONAL tier now, so its failure is a
        // minor inconvenience rather than a dead end: the mail draft
        // already carries the summary that makes the report actionable.
        setStatus("Couldn't copy the " + (logIncluded() ? "full log" : "report") + " - the email still has the summary");
        show(doneEl, true);
        emailEl.textContent = supportEmail();
        mailtoEl.href = currentMailto();
        try {
          mailtoEl.click();
        } catch (e) {
          /* the fallback link is right there */
        }
      }
    );
  }

  consentEl.addEventListener("change", renderLogSummary);
  sendEl.addEventListener("click", send);
  copyAgainEl.addEventListener("click", function () {
    copyReport().then(
      function () { setStatus("Report copied again"); },
      function () { setStatus("Couldn't copy"); }
    );
  });

  renderLogSummary();
  load();
})();
