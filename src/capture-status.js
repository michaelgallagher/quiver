/**
 * Capture status for every node on a map with screenshots (plan Phase 4.1).
 *
 * node.captureStatus is one of:
 *   - "captured"     the screen has a screenshot (it may still have a reason,
 *                    such as an HTTP error page that was captured as it was)
 *   - "failed"       the run tried to capture the screen and couldn't
 *   - "unreachable"  the run never tried: no route to it, or not visited
 *
 * node.captureReason says why, from REASONS below. HTTP errors use
 * "http-<status>" (http-404, http-500, ...). node.captureDetail is optional
 * free text (an error message, a redirect target).
 *
 * Each pipeline sets what it knows at the point it knows it (markFailed,
 * markUnreachable). buildViewer then runs finishCaptureStatus, which fills in
 * every node still without a status from what the map shows, so every node
 * on a map with screenshots ends up with a status and a reason.
 */

const REASONS = {
  // captured, with a problem
  "guessed-params": { status: "captured", short: "GUESSED ID", text: "Captured, but the route needed a value (such as an ID) that Quiver couldn't find, so it used a placeholder. The screen may show no record or the wrong one. Set a real value with overrides.<screen>.params in the config." },
  // failed
  "needs-sign-in": { status: "failed", short: "NEEDS SIGN-IN", text: "The page redirected to a sign-in page, so it needs a different signed-in user. Use sessionData in the config to set the session for this part of the prototype." },
  redirect: { status: "failed", short: "REDIRECTED", text: "The page redirected somewhere else, usually because it needs answers or session data from earlier pages." },
  timeout: { status: "failed", short: "TIMED OUT", text: "The page didn't load in time." },
  "load-error": { status: "failed", short: "LOAD ERROR", text: "The page couldn't be loaded." },
  "screenshot-failed": { status: "failed", short: "NOT CAPTURED", text: "The screen loaded, but the screenshot couldn't be taken." },
  "launch-failed": { status: "failed", short: "LAUNCH FAILED", text: "The app couldn't be launched to this screen." },
  "not-captured-on-device": { status: "failed", short: "NOT CAPTURED", text: "A capture was run for this screen, but no screenshot came back from the device." },
  // unreachable
  "no-route": { status: "unreachable", short: "NO ROUTE", text: "Quiver found no way to open this screen directly, so it wasn't captured. On iOS this is often a screen deep inside a NavigationLink chain, or inside a sheet." },
  "needs-navigation-path": { status: "unreachable", short: "NOT CAPTURED", text: "Quiver opens iOS screens by setting the path of a NavigationStack(path:), and this prototype doesn't use one, so no screens were captured. Use --record to capture screens by using the app." },
  "unresolved-params": { status: "unreachable", short: "NEEDS AN ID", text: "The route needs a value (such as an ID) that Quiver couldn't work out. Add one in the config's overrides to capture it." },
  "not-visited": { status: "unreachable", short: "NOT VISITED", text: "Linked from a page on the map, but the scenario or recording didn't visit it." },
  "beyond-crawl-limit": { status: "unreachable", short: "NOT VISITED", text: "Beyond the crawl's depth or page limit." },
  external: { status: "unreachable", short: "OUTSIDE THE APP", text: "Opens outside the prototype (a website, Safari or another app), so it isn't captured." },
  unknown: { status: "unreachable", short: "NOT CAPTURED", text: "No screenshot, and the run didn't record why. Rebuilding the map with the current version may say more." },
};

function reasonInfo(reason) {
  if (!reason) return null;
  if (REASONS[reason]) return REASONS[reason];
  const http = /^http-(\d{3})$/.exec(reason);
  if (http) {
    return {
      status: "failed",
      short: `HTTP ${http[1]}`,
      text: `The page answered with HTTP status ${http[1]}${http[1] === "404" ? " (not found)" : http[1] === "405" ? " (only accepts form posts)" : ""}.`,
    };
  }
  return null;
}

function setStatus(node, status, reason, detail) {
  node.captureStatus = status;
  if (reason) node.captureReason = reason;
  else delete node.captureReason;
  if (detail) node.captureDetail = String(detail).slice(0, 300);
  else delete node.captureDetail;
}

function markCaptured(node, reason, detail) {
  setStatus(node, "captured", reason, detail);
}

function markFailed(node, reason, detail) {
  setStatus(node, "failed", reason, detail);
}

function markUnreachable(node, reason, detail) {
  setStatus(node, "unreachable", reason, detail);
}

// A redirect that landed on a sign-in page means the page needs a signed-in
// user (or a different one), not answers from earlier pages.
function isSignInPath(urlPath) {
  return /(^|\/)(auth|sign-?in|log-?in|login)(\/|-|$)/i.test(String(urlPath || ""));
}

// A Playwright navigation error → reason.
function reasonForError(err) {
  const name = (err && err.name) || "";
  const message = (err && err.message) || "";
  if (name === "TimeoutError" || /timeout/i.test(message)) return "timeout";
  return "load-error";
}

const EXTERNAL_TYPES = new Set(["external", "safari", "web-view", "webview", "external-link"]);

function isExternal(node) {
  if (EXTERNAL_TYPES.has(node.type)) return true;
  const p = String(node.urlPath || node.id || "");
  return /^https?:\/\//.test(p) && node.type !== "web-page";
}

/**
 * Give every node still without a status one, from what the map shows.
 * Returns a new graph; nodes that already have a status keep it. Maps
 * without screenshots are returned unchanged: there's nothing to capture.
 */
function finishCaptureStatus(graph, hasScreenshots) {
  if (!hasScreenshots) return { graph, changed: 0 };
  const scenarioMap = graph.nodes.some((n) => n.visitOrder !== undefined && n.visitOrder !== null);
  let changed = 0;
  const nodes = graph.nodes.map((n) => {
    if (n.captureStatus && (n.captureReason || n.captureStatus === "captured")) {
      // A captured screenshot that was later removed can't stay "captured".
      if (n.captureStatus === "captured" && !n.screenshot) {
        changed++;
        const c = { ...n };
        markFailed(c, "screenshot-failed");
        return c;
      }
      return n;
    }
    changed++;
    const c = { ...n };
    const http = /HTTP (\d{3})/.exec(c.error || "");
    if (c.screenshot) {
      // A web jump-off page that answered with an error is captured as it
      // was, but it isn't the page the prototype meant to show.
      if (http) markFailed(c, `http-${http[1]}`, c.error);
      else markCaptured(c);
    } else if (c.captureStatus === "failed") {
      // Older iOS maps set a status without a reason.
      markFailed(c, "screenshot-failed");
    } else if (c.captureStatus === "unreachable") {
      markUnreachable(c, "no-route");
    } else if (isExternal(c)) {
      markUnreachable(c, "external");
    } else if (scenarioMap && (c.visitOrder === undefined || c.visitOrder === null)) {
      markUnreachable(c, "not-visited");
    } else if (scenarioMap) {
      // Visited by the scenario or recording, but the screenshot failed.
      markFailed(c, "screenshot-failed");
    } else if (c.error) {
      // Web jump-off pages record the error they hit.
      markFailed(c, http ? `http-${http[1]}` : reasonForError({ message: c.error }), c.error);
    } else if (c.screenshotError) {
      markFailed(c, "screenshot-failed", c.screenshotError);
    } else {
      markUnreachable(c, "unknown");
    }
    return c;
  });
  return { graph: changed ? { ...graph, nodes } : graph, changed };
}

/**
 * Coverage of a finished map (plan Phase 4.2): how many screens were found,
 * captured and not captured, with the misses grouped by reason, most first.
 * An HTTP error page counts as failed under its reason. A screen captured
 * with a problem that doesn't stop it being the right screen (a guessed
 * route ID) counts as captured, in capturedWithProblems, and its reason is
 * listed in byReason with status "captured". Returns null for maps
 * without screenshots.
 */
function summarizeCoverage(graph, hasScreenshots) {
  if (!hasScreenshots) return null;
  const counts = new Map();
  let captured = 0;
  let failed = 0;
  let unreachable = 0;
  let capturedWithProblems = 0;
  for (const n of graph.nodes) {
    if (n.captureStatus === "captured") {
      captured++;
      // Captured, but with a problem worth listing (a guessed route ID).
      if (n.captureReason) {
        capturedWithProblems++;
        counts.set(n.captureReason, (counts.get(n.captureReason) || 0) + 1);
      }
      continue;
    }
    if (n.captureStatus === "failed") failed++;
    else unreachable++;
    const reason = n.captureReason || "unknown";
    counts.set(reason, (counts.get(reason) || 0) + 1);
  }
  const byReason = [...counts]
    .map(([reason, count]) => ({
      reason,
      status: (reasonInfo(reason) || REASONS.unknown).status,
      count,
    }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
  return {
    found: graph.nodes.length,
    captured,
    capturedWithProblems,
    notCaptured: failed + unreachable,
    failed,
    unreachable,
    byReason,
  };
}

// Console lines for a coverage summary, for the end of a run.
function formatCoverage(coverage) {
  if (!coverage) return [];
  const lines = [
    `Coverage: ${coverage.captured} of ${coverage.found} screens captured` +
      (coverage.capturedWithProblems ? ` (${coverage.capturedWithProblems} with a problem)` : "") +
      (coverage.notCaptured ? `, ${coverage.notCaptured} not (${coverage.failed} failed, ${coverage.unreachable} unreachable)` : ""),
  ];
  for (const { reason, count, status } of coverage.byReason) {
    const info = reasonInfo(reason) || REASONS.unknown;
    const note = status === "captured" ? "(captured) " : "";
    lines.push(`  ${String(count).padStart(4)}  ${reason.padEnd(22)} ${note}${info.text}`);
  }
  return lines;
}

module.exports = {
  summarizeCoverage,
  formatCoverage,
  REASONS,
  reasonInfo,
  markCaptured,
  markFailed,
  markUnreachable,
  reasonForError,
  isSignInPath,
  finishCaptureStatus,
};
