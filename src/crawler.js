const { markCaptured, markFailed, markUnreachable, reasonForError, isSignInPath } = require("./capture-status");

// The session values (config sessionData) for a page: the longest path
// prefix that matches it on a segment boundary, or null.
function sessionDataFor(urlPath, sessionData) {
  let best = null;
  for (const prefix of Object.keys(sessionData || {})) {
    const matches = prefix === "/" || urlPath === prefix || urlPath.startsWith(prefix + "/");
    if (matches && (!best || prefix.length > best.length)) best = prefix;
  }
  return best && Object.keys(sessionData[best]).length ? sessionData[best] : null;
}
const { chromium } = require("playwright");
const { looksLikeGeneratedId, collapseLeadingSlashes } = require("./url-segments");
const { spawn, execFileSync } = require("child_process");
const path = require("path");
const fs = require("fs");

const NON_PAGE_PATH_PREFIXES = [
  "/assets/",
  "/public/",
  "/images/",
  "/img/",
  "/fonts/",
  "/js/",
  "/css/",
];

const NON_PAGE_EXACT_PATHS = new Set([
  "/favicon.ico",
  "/robots.txt",
  "/sitemap.xml",
]);

const NON_PAGE_EXTENSIONS = new Set([
  ".css",
  ".js",
  ".mjs",
  ".map",
  ".json",
  ".xml",
  ".txt",
  ".ico",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".pdf",
  ".zip",
]);

const GLOBAL_NAV_TEXTS = new Set([
  "accessibility",
  "accessibility statement",
  "contact us",
  "contact",
  "terms and conditions",
  "settings",
  "log out",
  "logout",
  "home",
]);

const GLOBAL_NAV_TARGETS = new Set([
  "/",
  "/accessibility-statement",
  "/contact",
  "/terms-and-conditions",
  "/settings",
]);

const GLOBAL_NAV_SOURCE_HINTS = [
  "/start",
  "/dashboard",
  "/reports",
  "/reading",
];

const LAYOUT_CONTAINER_HINTS = [
  "header",
  "footer",
  ".nhsuk-header",
  ".nhsuk-footer",
  ".nhsuk-header__navigation",
  ".nhsuk-footer__list",
];

// Selectors for global nav containers. Links inside <nav> are only treated as
// global nav if the <nav> is NOT inside <main> — this preserves in-page tab
// navigation (e.g. Today | Upcoming | Completed | All) which NHS prototypes
// render as <nav> elements inside the main content area.
const GLOBAL_NAV_CONTAINER_HINTS = [
  "nav",
  "[role='navigation']",
];

/**
 * Start the prototype server, crawl all known pages, and take screenshots.
 * Adds screenshot paths to graph nodes and returns runtime-discovered edges.
 */
async function crawlAndScreenshot(graph, options) {
  const {
    prototypePath,
    port,
    viewport,
    outputDir,
    startUrl,
    runtimeCrawl = false,
    sessionData = {},
  } = options;

  const screenshotsDir = path.join(outputDir, "screenshots");
  fs.mkdirSync(screenshotsDir, { recursive: true });

  const { child: server, port: actualPort } = await startServer(prototypePath, port);
  if (actualPort !== port) {
    console.log(`   Server started on port ${actualPort} (requested ${port})`);
  }

  let browser;
  const runtimeEdges = [];
  const runtimeEdgeKeys = new Set();
  const crawlStats = {
    pagesVisited: 0,
    runtimeLinksExtracted: 0,
    runtimeEdgesDiscovered: 0,
    runtimeLinksFiltered: 0,
    runtimeGlobalNavTagged: 0,
    runtimeGlobalNavSuppressed: 0,
  };

  try {
    browser = await chromium.launch();

    const baseUrl = `http://localhost:${actualPort}`;

    const startNodePaths = new Set(
      graph.nodes
        .filter((n) => n.isStartNode)
        .map((n) => canonicalizePath(n.urlPath)),
    );

    const CONCURRENCY = 6;
    let nextIndex = 0;

    async function processNext() {
      while (nextIndex < graph.nodes.length) {
        const node = graph.nodes[nextIndex++];

        try {
          // Use a fresh browser context per page so that each page gets
          // its own session. This prevents pages that modify session state
          // (e.g. sign-out pages) from breaking screenshots of other pages.
          const context = await browser.newContext({
            viewport,
            deviceScaleFactor: 2,
          });
          const requestedPath = canonicalizePath(node.urlPath);
          if (!requestedPath) {
            markUnreachable(node, "no-route", "the page's path has no usable URL");
            await context.close();
            continue;
          }
          const page = await context.newPage();

          // Set the session this part of the prototype needs (config
          // sessionData). The request shares the context's cookies.
          const values = sessionDataFor(requestedPath, sessionData);
          if (values) {
            await context.request
              .get(`${baseUrl}/?${new URLSearchParams(values)}`, { maxRedirects: 0, timeout: 15000 })
              .catch(() => {});
          }

          const url = `${baseUrl}${requestedPath}`;

          const response = await page.goto(url, {
            waitUntil: "domcontentloaded",
            timeout: 15000,
          });
          await Promise.race([
            page.waitForLoadState("networkidle").catch(() => {}),
            page.waitForTimeout(3000),
          ]);

          if (response && response.ok()) {
            crawlStats.pagesVisited += 1;
          }

          await page.waitForTimeout(200);

          const finalUrl = new URL(page.url());
          const landedPath = canonicalizePath(finalUrl.pathname);

          if (landedPath !== requestedPath) {
            console.warn(
              `   ⚠️  ${requestedPath} redirected to ${landedPath} — skipping screenshot`,
            );
            markFailed(node, isSignInPath(landedPath) ? "needs-sign-in" : "redirect", `redirected to ${landedPath}`);
            await context.close();
            continue;
          }

          // Dismiss modals, overlays, and notification banners
          try {
            await page.evaluate(() => {
              document.querySelectorAll(
                '.app-modal__overlay, .app-modal--open, [role="dialog"], .modal-backdrop, .modal.show, .overlay'
              ).forEach((el) => el.remove());
              document.body.classList.remove("app-modal-open");
              document.body.style.position = "";
              document.body.style.top = "";
              document.body.style.width = "";
              document.querySelectorAll(
                '.app-reading-opinion-banner, .nhsuk-notification-banner, .flash-message'
              ).forEach((el) => el.remove());
            });
          } catch { /* ignore */ }

          try {
            await page.evaluate(() => {
              const viewportH = window.innerHeight;
              const fixedEls = Array.from(
                document.querySelectorAll("*"),
              ).filter(
                (el) => window.getComputedStyle(el).position === "fixed",
              );

              if (fixedEls.length === 0) return;

              document.body.style.position = "relative";

              fixedEls.forEach((el) => {
                const rect = el.getBoundingClientRect();
                const isBottomFixed = rect.top > viewportH / 2;

                document.body.appendChild(el);
                el.style.position = "absolute";
                el.style.left = "0";
                el.style.right = "0";
                el.style.margin = "0";

                if (isBottomFixed) {
                  el.style.top = "auto";
                  el.style.bottom = "0";
                } else {
                  el.style.bottom = "auto";
                  el.style.top = "0";
                }
              });
            });
          } catch (evalErr) {
            if (evalErr.message.includes("Execution context was destroyed")) {
              console.warn(
                `   ⚠️  ${requestedPath} navigated away during processing — skipping screenshot`,
              );
              await context.close();
              continue;
            }
            throw evalErr;
          }

          const pageDims = await page.evaluate(() => ({
            width: window.innerWidth,
            height: document.body.scrollHeight,
          }));

          const filename = urlToFilename(requestedPath);
          const screenshotPath = path.join(screenshotsDir, filename);

          await page.screenshot({
            path: screenshotPath,
            fullPage: true,
          });

          node.screenshot = `screenshots/${filename}`;
          node.actualTitle = await page.title();
          node.screenshotAspectRatio = pageDims.height / pageDims.width;
          // An error page is captured as it was, but marked as failed.
          if (response && !response.ok()) markFailed(node, `http-${response.status()}`);
          else markCaptured(node);

          if (runtimeCrawl) {
            const extraction = await extractRuntimeLinks(
              page,
              requestedPath,
              baseUrl,
            );

            crawlStats.runtimeLinksExtracted += extraction.acceptedCount;
            crawlStats.runtimeLinksFiltered += extraction.filteredCount;

            for (const link of extraction.links) {
              if (
                link.target === requestedPath ||
                startNodePaths.has(link.target)
              ) {
                continue;
              }

              if (link.isGlobalNav) {
                crawlStats.runtimeGlobalNavTagged += 1;
                if (shouldSuppressGlobalNavLink(link, requestedPath)) {
                  crawlStats.runtimeGlobalNavSuppressed += 1;
                  continue;
                }
              }

              const key = createRuntimeEdgeKey({
                source: requestedPath,
                target: link.target,
                kind: link.kind,
                method: link.method,
                isGlobalNav: link.isGlobalNav,
              });

              if (runtimeEdgeKeys.has(key)) continue;
              runtimeEdgeKeys.add(key);

              runtimeEdges.push({
                from: requestedPath,
                to: link.target,
                source: requestedPath,
                target: link.target,
                type: link.kind === "form" ? "form" : "link",
                kind: link.kind,
                method: link.method,
                label: link.text || "",
                provenance: "runtime",
                sourceOrigin: "runtime",
                discoveredByCrawler: true,
                isGlobalNav: Boolean(link.isGlobalNav),
              });
            }
          }

          await context.close();
        } catch (err) {
          console.warn(
            `   ⚠️  Could not capture ${node.urlPath}: ${err.message}`,
          );
          if (!node.screenshot) markFailed(node, reasonForError(err), err.message);
        }
      }
    }

    await Promise.all(Array.from({ length: CONCURRENCY }, () => processNext()));

    crawlStats.runtimeEdgesDiscovered = runtimeEdges.length;

    if (startUrl && startUrl !== "/") {
      try {
        const canonicalStartUrl = canonicalizePath(startUrl);
        if (canonicalStartUrl) {
          const ctx = await browser.newContext({ viewport });
          const page = await ctx.newPage();
          await page.goto(`${baseUrl}${canonicalStartUrl}`, {
            waitUntil: "networkidle",
            timeout: 10000,
          });
          await ctx.close();
        }
      } catch {
        // ignore
      }
    }
  } finally {
    if (browser) await browser.close();
    await stopServer(server);
  }

  graph.runtimeEdges = runtimeEdges;
  graph.crawlStats = {
    ...(graph.crawlStats || {}),
    ...crawlStats,
  };

  return graph;
}

/**
 * Read the links and form actions on the current page.
 *
 * Options:
 *   skipHidden      drop links that aren't visible (used when chrome is
 *                   hidden with CSS, so hidden chrome links are dropped too)
 *   skipChrome      drop links inside page chrome, visible or not: the page
 *                   header, footer and site navigation (header, footer, nav
 *                   and their ARIA roles, outside the main content), plus
 *                   anything matching `chromeSelectors`
 *   chromeSelectors extra CSS selectors that mark chrome containers
 *
 * Returns { links, acceptedCount, filteredCount, hiddenCount, chromeCount }.
 */
async function extractRuntimeLinks(page, currentPath, baseUrl, options = {}) {
  const { skipHidden = false, skipChrome = false, chromeSelectors = [] } = options;
  const rawResult = await page.evaluate(({ layoutHints, globalNavHints, skipHidden, skipChrome, chromeSelectors }) => {
    function isLikelyLayoutLink(element) {
      if (!(element instanceof Element)) return false;

      // Direct layout containers (header, footer, NHS-specific)
      for (const selector of layoutHints) {
        try {
          if (element.closest(selector)) return true;
        } catch {
          // ignore invalid selector edge cases
        }
      }

      // Nav containers — only count as layout if NOT inside <main>.
      // This preserves in-page tab navigation (e.g. clinic tabs) which
      // NHS prototypes render as <nav> elements inside the main content.
      for (const selector of globalNavHints) {
        try {
          const navAncestor = element.closest(selector);
          if (navAncestor && !navAncestor.closest('main, [role="main"], .nhsuk-main-wrapper, #main-content')) {
            return true;
          }
        } catch {
          // ignore invalid selector edge cases
        }
      }

      return false;
    }

    // Treat a link as "user-reachable" only if itself and every ancestor
    // pass a basic visibility check. The web-jumpoff crawler injects CSS
    // that hides production chrome (header, bottom-nav, footer, cookie
    // banner) via `display: none`; without this filter, BFS still walks
    // the `<a href>` elements inside that hidden chrome and pulls in
    // pages the user can't actually reach. Used only when the caller
    // opts in via `options.skipHidden`.
    function isVisible(el) {
      if (!el) return false;
      for (let cur = el; cur; cur = cur.parentElement) {
        const cs = getComputedStyle(cur);
        if (cs.display === "none") return false;
        if (cs.visibility === "hidden") return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    }

    // Page chrome: the site header, footer and navigation, which repeat on
    // every page. Landmarks count only outside the main content, so a
    // <header> inside an article or in-page tabs in a <nav> are kept.
    const MAIN = 'main, [role="main"], .nhsuk-main-wrapper, #main-content';
    const LANDMARKS = 'header, footer, nav, [role="banner"], [role="contentinfo"], [role="navigation"]';
    function isInChrome(el) {
      for (const selector of chromeSelectors) {
        try {
          if (el.closest(selector)) return true;
        } catch {
          // ignore invalid selectors
        }
      }
      const landmark = el.closest(LANDMARKS);
      return Boolean(landmark && !landmark.closest(MAIN));
    }

    const links = [];
    let hiddenSkipped = 0;
    let chromeSkipped = 0;

    document.querySelectorAll("a[href]").forEach((a) => {
      const href = a.getAttribute("href");
      if (!href) return;
      if (skipChrome && isInChrome(a)) {
        chromeSkipped += 1;
        return;
      }
      if (skipHidden && !isVisible(a)) {
        hiddenSkipped += 1;
        return;
      }

      links.push({
        href,
        text: a.textContent.trim().substring(0, 80),
        kind: "anchor",
        isLikelyLayoutLink: isLikelyLayoutLink(a),
      });
    });

    document.querySelectorAll("form[action]").forEach((form) => {
      const action = form.getAttribute("action");
      if (!action) return;
      if (skipChrome && isInChrome(form)) {
        chromeSkipped += 1;
        return;
      }
      if (skipHidden && !isVisible(form)) {
        hiddenSkipped += 1;
        return;
      }

      links.push({
        href: action,
        text:
          "[form] " +
          (form.querySelector("button")?.textContent?.trim() || "Submit"),
        kind: "form",
        method: (form.getAttribute("method") || "GET").toUpperCase(),
        isLikelyLayoutLink: false,
      });
    });

    return { links, hiddenSkipped, chromeSkipped };
  }, { layoutHints: LAYOUT_CONTAINER_HINTS, globalNavHints: GLOBAL_NAV_CONTAINER_HINTS, skipHidden, skipChrome, chromeSelectors });

  const rawLinks = rawResult.links;
  const hiddenCount = rawResult.hiddenSkipped || 0;
  const chromeCount = rawResult.chromeSkipped || 0;
  const accepted = [];
  let filteredCount = 0;

  for (const link of rawLinks) {
    const normalizedTarget = resolveRuntimeTarget(
      link.href,
      currentPath,
      baseUrl,
    );

    if (!normalizedTarget) {
      filteredCount += 1;
      continue;
    }

    const normalizedText = normalizeLinkText(link.text || "");
    const isGlobalNav = classifyGlobalNavLink({
      source: currentPath,
      target: normalizedTarget,
      text: normalizedText,
      isLikelyLayoutLink: Boolean(link.isLikelyLayoutLink),
      kind: link.kind,
    });

    accepted.push({
      target: normalizedTarget,
      text: link.text || "",
      normalizedText,
      kind: link.kind,
      method: link.kind === "form" ? link.method || "GET" : undefined,
      isGlobalNav,
    });
  }

  return {
    links: accepted,
    acceptedCount: accepted.length,
    filteredCount,
    hiddenCount,
    chromeCount,
  };
}

function classifyGlobalNavLink(link) {
  if (!link || link.kind === "form") return false;

  if (link.isLikelyLayoutLink) return true;

  if (GLOBAL_NAV_TARGETS.has(link.target)) return true;

  if (GLOBAL_NAV_TEXTS.has(link.normalizedText)) return true;

  if (
    GLOBAL_NAV_SOURCE_HINTS.some((prefix) => link.source.startsWith(prefix)) &&
    GLOBAL_NAV_TEXTS.has(link.normalizedText)
  ) {
    return true;
  }

  return false;
}

function shouldSuppressGlobalNavLink(link, sourcePath) {
  if (!link || !link.isGlobalNav) return false;
  if (link.kind === "form") return false;

  if (GLOBAL_NAV_TEXTS.has(link.normalizedText)) {
    return true;
  }

  if (GLOBAL_NAV_TARGETS.has(link.target)) {
    return true;
  }

  if (
    GLOBAL_NAV_SOURCE_HINTS.some((prefix) => sourcePath.startsWith(prefix)) &&
    link.isGlobalNav
  ) {
    return true;
  }

  return false;
}

function normalizeLinkText(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function resolveRuntimeTarget(rawHref, currentPath, baseUrl) {
  if (!rawHref) return null;

  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("#")) return null;
  if (/^(javascript:|mailto:|tel:)/i.test(trimmed)) return null;

  try {
    const base = new URL(currentPath, `${baseUrl}/`);
    const resolved = new URL(trimmed, base);
    const baseOrigin = new URL(baseUrl).origin;

    if (resolved.origin !== baseOrigin) {
      return null;
    }

    return canonicalizePath(`${resolved.pathname}${resolved.search}`);
  } catch {
    return null;
  }
}

function canonicalizePath(urlPath) {
  if (!urlPath) return "/";

  let normalized = String(urlPath).trim();

  try {
    if (/^https?:\/\//i.test(normalized)) {
      const absolute = new URL(normalized);
      normalized = `${absolute.pathname}${absolute.search}${absolute.hash}`;
    }
  } catch {
    // ignore and continue with the raw value
  }

  if (!normalized.startsWith("/")) {
    normalized = `/${normalized}`;
  }
  normalized = collapseLeadingSlashes(normalized);

  let parsed;
  try {
    parsed = new URL(normalized, "http://runtime-local");
  } catch {
    return normalizeBasicPath(normalized);
  }

  const pathname = normalizeBasicPath(parsed.pathname);
  if (!isProbablyPagePath(pathname)) {
    return null;
  }

  const params = Array.from(parsed.searchParams.entries())
    .filter(([key]) => !isIgnorableQueryParam(key))
    .sort(([a], [b]) => a.localeCompare(b));

  const sortedSearch = new URLSearchParams(params).toString();
  const canonicalPath = normalizeTemplateLikeSegments(pathname);

  return `${canonicalPath}${sortedSearch ? `?${sortedSearch}` : ""}`;
}

function normalizeBasicPath(urlPath) {
  if (!urlPath) return "/";

  let normalized = String(urlPath).replace(/\/{2,}/g, "/");

  if (!normalized.startsWith("/")) {
    normalized = `/${normalized}`;
  }

  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.replace(/\/+$/, "");
  }

  return normalized || "/";
}

function normalizeTemplateLikeSegments(urlPath) {
  const pathname = normalizeBasicPath(urlPath);

  const normalizedSegments = pathname
    .split("/")
    .map((segment) => {
      if (!segment) return segment;

      const decoded = safeDecodeURIComponent(segment).trim();

      if (decoded.includes("{{") || decoded.includes("{%")) {
        return ":template";
      }

      if (/^[0-9]+$/.test(decoded)) {
        return ":id";
      }

      if (
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          decoded,
        )
      ) {
        return ":uuid";
      }

      if (/^\d{4}-\d{2}-\d{2}$/.test(decoded)) {
        return ":date";
      }

      // Short alphanumeric strings that look like generated IDs
      // (w48zu3om, bc724e9f), but not page names like question1.
      if (looksLikeGeneratedId(decoded)) {
        return ":id";
      }

      return segment;
    })
    .join("/");

  return normalizeBasicPath(normalizedSegments);
}

function isProbablyPagePath(urlPath) {
  if (!urlPath) return false;
  if (!urlPath.startsWith("/")) return false;
  if (NON_PAGE_EXACT_PATHS.has(urlPath)) return false;
  if (NON_PAGE_PATH_PREFIXES.some((prefix) => urlPath.startsWith(prefix))) {
    return false;
  }

  const pathname = urlPath.split("?")[0].split("#")[0];
  const ext = path.extname(pathname).toLowerCase();
  if (ext && NON_PAGE_EXTENSIONS.has(ext)) {
    return false;
  }

  return true;
}

function isIgnorableQueryParam(key) {
  return /^(utm_|gclid|fbclid|_ga|_gl|cacheBust|timestamp|ts)$/i.test(key);
}

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function createRuntimeEdgeKey(edge) {
  return [
    canonicalizePath(edge.source),
    canonicalizePath(edge.target),
    edge.kind || "",
    (edge.method || "").toUpperCase(),
    edge.isGlobalNav ? "global-nav" : "",
  ].join("|");
}

/**
 * Check if a port is already in use by attempting to connect to it.
 */
function isPortInUse(port) {
  return new Promise((resolve) => {
    const net = require("net");
    const socket = new net.Socket();
    socket.setTimeout(500);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.connect(port, "127.0.0.1");
  });
}

/**
 * Start the prototype's Express server
 */
async function startServer(prototypePath, port) {
  // Check if the requested port is already in use before starting
  const inUse = await isPortInUse(port);
  if (inUse) {
    throw new Error(
      `Port ${port} is already in use. Stop the other process or use --port to specify a different port.`,
    );
  }

  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PORT: String(port),
      NODE_ENV: "development",
      USE_AUTH: "false",
      WATCH: "false",
      // PROXY tells nhsuk-prototype-kit to skip BrowserSync/nodemon and
      // start Express directly. We don't need hot-reload, and BrowserSync
      // injects a client script + notification bar that interferes with
      // the recorder toolbar and page screenshots.
      PROXY: "true",
    };

    const child = spawn("node", ["app.js"], {
      cwd: prototypePath,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let started = false;
    let detectedPort = port;

    const onData = (data) => {
      const output = data.toString();
      if (!started) {
        // Try to detect the actual port from server output.
        // Only extract port from success messages, not error messages.
        if (!output.includes("in use")) {
          const portMatch = output.match(
            /(?:localhost|127\.0\.0\.1):(\d{4,5})|(?:port|listening\s+on)\s+(\d{4,5})/i,
          );
          if (portMatch) {
            detectedPort = parseInt(portMatch[1] || portMatch[2], 10);
          }
        }

        if (output.includes("Running at") || output.includes("Running on") || output.includes("localhost")) {
          started = true;
          clearTimeout(giveUp);
          setTimeout(() => resolve({ child, port: detectedPort }), 1000);
        }
      }
    };

    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    child.on("error", reject);

    // Poll the port as a fallback — some kits (e.g. nhsuk-prototype-kit
    // in PROXY mode) start the server silently with no stdout output.
    const pollInterval = setInterval(async () => {
      if (started) {
        clearInterval(pollInterval);
        return;
      }
      const listening = await isPortInUse(detectedPort);
      if (listening && !started) {
        started = true;
        clearInterval(pollInterval);
        clearTimeout(giveUp);
        setTimeout(() => resolve({ child, port: detectedPort }), 500);
      }
    }, 500);

    // Stop waiting after 15 s. Cleared once the server is up, or this timer
    // alone would keep every run going for at least 15 s.
    const giveUp = setTimeout(() => {
      clearInterval(pollInterval);
      if (!started) {
        started = true;
        resolve({ child, port: detectedPort });
      }
    }, 15000);
  });
}

/**
 * Stop the prototype server
 */
function stopServer(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }

    // Processes the server started (a prototype kit may run esbuild, for
    // example). If the server is force-killed they're left running, and one
    // holding the server's output pipe kept Quiver from ever exiting.
    const descendants = descendantPids(child.pid);

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      for (const pid of descendants) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        if (stream) stream.destroy();
      }
      resolve();
    };

    child.on("exit", finish);
    child.kill("SIGTERM");

    setTimeout(() => {
      // child.killed only means a signal was sent; check it actually exited.
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      finish();
    }, 3000);
  });
}

/** All processes below pid (children, their children, ...). Empty where pgrep isn't available. */
function descendantPids(pid) {
  const found = [];
  const queue = [pid];
  while (queue.length > 0 && found.length < 200) {
    const parent = queue.shift();
    let out = "";
    try {
      out = execFileSync("pgrep", ["-P", String(parent)], { encoding: "utf-8" });
    } catch {
      continue; // no children, or no pgrep
    }
    for (const line of out.split("\n")) {
      const child = Number(line.trim());
      if (child) {
        found.push(child);
        queue.push(child);
      }
    }
  }
  return found;
}

/**
 * Convert URL path to a safe screenshot filename
 */
function urlToFilename(urlPath) {
  const safeName =
    String(urlPath || "")
      .replace(/^\/+/, "")
      .replace(/\/+/g, "-")
      .replace(/[^a-zA-Z0-9-_]/g, "-") || "home";

  return `${safeName}.png`;
}

module.exports = {
  crawlAndScreenshot,
  normalizeUrlPath: canonicalizePath,
  canonicalizePath,
  isProbablyPagePath,
  startServer,
  stopServer,
  extractRuntimeLinks,
  urlToFilename,
  sessionDataFor,
};
