/**
 * Waiting for a web page to be ready to read or screenshot, in place of
 * "network idle or 3 seconds, whichever comes first".
 *
 * That old wait had two gaps:
 *  - After a click (made with noWaitAfter), the old page is usually already
 *    network-idle, so the wait could end before the navigation the click
 *    started had even reached the server, and the next step saw the old page.
 *  - A page that renders after its scripts load, with no network request
 *    in between, could be captured half-drawn.
 *
 * Use watchNavigation() before an action that may navigate, and call what it
 * returns afterwards. Use settlePage() on its own after page.goto().
 */

const LOAD_MAX_MS = 10_000; // the load event (images, stylesheets)
const NETWORK_IDLE_MAX_MS = 3_000; // pages that poll never get there
const NAV_START_MS = 500; // how long a click has to start a navigation
const NAV_COMMIT_MAX_MS = 15_000; // how long the new page has to arrive
const DOM_QUIET_MS = 300; // no DOM changes for this long counts as settled
const DOM_MAX_MS = 3_000;
const POLL_MS = 50;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait for the load event, network idle and a quiet DOM, each capped. Never
 * throws: a page that doesn't settle is used as it is.
 */
async function settlePage(page, timing = {}) {
  const t = {
    loadMaxMs: LOAD_MAX_MS,
    networkIdleMaxMs: NETWORK_IDLE_MAX_MS,
    domQuietMs: DOM_QUIET_MS,
    domMaxMs: DOM_MAX_MS,
    ...timing,
  };
  await page.waitForLoadState("load", { timeout: t.loadMaxMs }).catch(() => {});
  await page
    .waitForLoadState("networkidle", { timeout: t.networkIdleMaxMs })
    .catch(() => {});
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await page.evaluate(waitForQuietDom, { quietMs: t.domQuietMs, maxMs: t.domMaxMs });
      return;
    } catch {
      // A navigation replaced the document mid-wait: wait for the new one.
      await page.waitForLoadState("domcontentloaded", { timeout: t.loadMaxMs }).catch(() => {});
    }
  }
}

/**
 * Start watching for a navigation of the page's main frame. Call before an
 * action that may navigate (a click, a form submit), then await the returned
 * function after it: if the action started a navigation, that waits for the
 * new page to arrive, then settles it; if not, it only waits for the DOM to
 * stop changing.
 */
function watchNavigation(page, timing = {}) {
  const t = { navStartMs: NAV_START_MS, navCommitMaxMs: NAV_COMMIT_MAX_MS, ...timing };
  let started = false;
  let committed = false;
  const onRequest = (req) => {
    if (req.isNavigationRequest() && req.frame() === page.mainFrame()) started = true;
  };
  const onNavigated = (frame) => {
    if (frame === page.mainFrame()) committed = true;
  };
  page.on("request", onRequest);
  page.on("framenavigated", onNavigated);

  return async function settleAfterAction() {
    try {
      const startBy = Date.now() + t.navStartMs;
      while (!started && !committed && Date.now() < startBy) await sleep(POLL_MS);
      if (started) {
        const commitBy = Date.now() + t.navCommitMaxMs;
        while (!committed && Date.now() < commitBy && !page.isClosed()) await sleep(POLL_MS);
      }
    } finally {
      page.off("request", onRequest);
      page.off("framenavigated", onNavigated);
    }
    if (page.isClosed()) return;
    if (started || committed) {
      await settlePage(page, timing);
    } else {
      // Nothing navigated: only wait for the page to finish reacting.
      await quietDom(page, timing);
    }
  };
}

async function quietDom(page, timing = {}) {
  const quietMs = timing.domQuietMs ?? DOM_QUIET_MS;
  const maxMs = timing.domMaxMs ?? DOM_MAX_MS;
  await page.evaluate(waitForQuietDom, { quietMs, maxMs }).catch(() => {});
}

// Runs in the page: resolve once the DOM has gone quietMs without a change
// and web fonts have loaded, or after maxMs regardless.
function waitForQuietDom({ quietMs, maxMs }) {
  return new Promise((resolve) => {
    let quietTimer = null;
    let observer = null;
    const finish = () => {
      clearTimeout(quietTimer);
      clearTimeout(capTimer);
      if (observer) observer.disconnect();
      resolve();
    };
    const capTimer = setTimeout(finish, maxMs);
    const domQuiet = () => {
      const fonts = document.fonts ? document.fonts.ready : Promise.resolve();
      fonts.then(finish, finish);
    };
    quietTimer = setTimeout(domQuiet, quietMs);
    observer = new MutationObserver(() => {
      clearTimeout(quietTimer);
      quietTimer = setTimeout(domQuiet, quietMs);
    });
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  });
}

module.exports = { settlePage, watchNavigation };
