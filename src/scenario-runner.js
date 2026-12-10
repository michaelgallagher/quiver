const { chromium } = require("playwright");
const path = require("path");
const { rowsFollowForwardLinks } = require("./layout-ranks");
const { markFailed, reasonForError, isSignInPath } = require("./capture-status");
const fs = require("fs");
const { settlePage, watchNavigation } = require("./page-settle");
const {
  startServer,
  stopServer,
  extractRuntimeLinks,
  canonicalizePath,
  urlToFilename,
} = require("./crawler");

/**
 * Run one or more scenarios against a prototype server.
 * Starts the server once, runs each scenario in an isolated browser context,
 * then stops the server.
 *
 * @param {Array} scenarios - Validated scenario objects
 * @param {Object} options
 * @param {string} options.prototypePath - Path to prototype project
 * @param {number} options.port - Server port
 * @param {Object} options.viewport - { width, height }
 * @param {Map} options.mapOutputDirs - Map of scenario.name → output directory
 * @param {Object} options.config - Full config object
 * @param {Map} options.resolvedStepsMap - Map of scenario.name → resolved steps
 *
 * Returns an array of scenario results, each with { name, graph, crawlStats }.
 */
async function runScenarios(scenarios, options) {
  const {
    prototypePath,
    port,
    viewport,
    mapOutputDirs,
    config,
    resolvedStepsMap,
  } = options;

  const { child: server, port: actualPort } = await startServer(prototypePath, port);
  if (actualPort !== port) {
    console.log(`   Server started on port ${actualPort} (requested ${port})`);
  }
  const baseUrl = `http://localhost:${actualPort}`;
  let browser;

  try {
    browser = await chromium.launch();
    const results = [];

    for (const scenario of scenarios) {
      const resolvedSteps = resolvedStepsMap.get(scenario.name);
      const mapOutputDir = mapOutputDirs.get(scenario.name);
      const result = await runSingleScenario(scenario, {
        browser,
        baseUrl,
        viewport,
        mapOutputDir,
        resolvedSteps,
        config,
      });
      results.push(result);
    }

    return results;
  } finally {
    if (browser) await browser.close();
    await stopServer(server);
  }
}

/**
 * Run a single scenario in its own browser context.
 * Two modes:
 * - Visit-driven: map steps contain `visit` steps — the script defines exactly
 *   which pages to map, in order. Edges are built from the links each page
 *   actually contains, but only to other visited pages.
 * - BFS-crawl: no `visit` steps — crawls from startUrl following links in scope.
 */
async function runSingleScenario(scenario, options) {
  const { browser, baseUrl, viewport, mapOutputDir, resolvedSteps, config } = options;

  const scenarioScreenshotsDir = path.join(mapOutputDir, "screenshots");
  // Clean screenshots from previous runs to avoid stale images
  if (fs.existsSync(scenarioScreenshotsDir)) {
    fs.rmSync(scenarioScreenshotsDir, { recursive: true });
  }
  fs.mkdirSync(scenarioScreenshotsDir, { recursive: true });

  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
  });

  const nodes = new Map();
  const edges = [];
  const edgeKeys = new Set();
  const crawlStats = {
    pagesVisited: 0,
    runtimeLinksExtracted: 0,
    runtimeEdgesDiscovered: 0,
    setupStepsExecuted: 0,
  };

  try {
    const page = await context.newPage();

    // Split steps at beginMap
    const { setupSteps, mapSteps } = splitAtBeginMap(resolvedSteps);

    // Execute setup steps
    for (const step of setupSteps) {
      try {
        await executeStep(page, step, baseUrl);
        crawlStats.setupStepsExecuted++;
      } catch (err) {
        console.warn(
          `   Setup step failed, continuing with remaining steps...`,
        );
      }
    }

    // Check if this is a visit-driven scenario
    const hasVisitSteps = mapSteps.some((s) => s.type === "visit" || s.type === "snapshot");

    if (hasVisitSteps) {
      // Visit-driven mode: follow the script exactly
      await visitDrivenMap({
        page,
        baseUrl,
        scenario,
        mapSteps,
        nodes,
        edges,
        edgeKeys,
        crawlStats,
        screenshotsDir: scenarioScreenshotsDir,
      });
    } else {
      // BFS-crawl mode: navigate to startUrl, then crawl
      const currentPath = canonicalizePath(new URL(page.url()).pathname);
      if (currentPath !== canonicalizePath(scenario.startUrl)) {
        await page.goto(`${baseUrl}${scenario.startUrl}`, {
          waitUntil: "domcontentloaded",
          timeout: 15000,
        });
        await settlePage(page);
      }

      // Execute any post-beginMap non-visit steps before crawling
      for (const step of mapSteps) {
        if (step.type === "endMap") break;
        await executeStep(page, step, baseUrl);
      }

      await bfsCrawl({
        page,
        context,
        baseUrl,
        scenario,
        nodes,
        edges,
        edgeKeys,
        crawlStats,
        screenshotsDir: scenarioScreenshotsDir,
        config,
      });
    }

    await page.close();
  } finally {
    await context.close();
  }

  return {
    name: scenario.name,
    graph: {
      nodes: Array.from(nodes.values()),
      edges,
    },
    crawlStats,
  };
}

/**
 * Visit-driven mapping: follow the script's visit steps exactly.
 *
 * 1. Collect all visit URLs to know the full set of pages to map.
 * 2. Visit each in order, taking a screenshot on first visit.
 * 3. On each page, extract links from the DOM.
 * 4. Create edges only between pages that are both in the visit set.
 *
 * This produces a graph that reflects the user's actual journey with
 * cross-links between sibling pages (e.g. tab navigation).
 */
async function visitDrivenMap(options) {
  const {
    page,
    baseUrl,
    scenario,
    mapSteps,
    nodes,
    edges,
    edgeKeys,
    crawlStats,
    screenshotsDir,
  } = options;

  // In visit-driven mode, use raw URLs as node IDs (not canonicalized).
  // The user explicitly listed each page, so /events/9i4uil3x/opinion and
  // /events/czom9wzg/opinion should be separate nodes with separate screenshots.
  // We normalize the path (trim, ensure leading slash, strip trailing slash)
  // but do NOT collapse entity IDs to :id.
  // (normalizePath, defined at module level below.)

  // Collect all visit URLs (the full set of pages to include in the map)
  const visitUrls = mapSteps
    .filter((s) => s.type === "visit")
    .map((s) => normalizePath(s.url));
  const visitSet = new Set(visitUrls);

  // Map from canonicalized path → raw visit URL, for resolving edge targets.
  // When a page links to a canonical path that matches one of our visit URLs,
  // we map it to the raw URL. If multiple raw URLs share a canonical path,
  // we keep the first (the canonical form is ambiguous anyway).
  const canonicalToRaw = new Map();
  for (const raw of visitUrls) {
    const canonical = canonicalizePath(raw);
    if (!canonicalToRaw.has(canonical)) {
      canonicalToRaw.set(canonical, raw);
    }
  }

  // Track links extracted from each page (for building cross-edges)
  const pageLinks = new Map();

  // Track the unique visit order (first appearance only)
  const visitOrder = [];
  // Visits that failed, by path: { reason, detail }. Marked on the map's node
  // for that page if it's on the map, and kept in crawlStats.failedVisits.
  const failedVisits = new Map();

  // Track the last captured page URL to create sequential navigation edges.
  // When click steps navigate between two captured pages, we add an edge
  // even if the DOM links don't directly match (e.g. via redirects).
  let lastCapturedUrl = null;

  for (const step of mapSteps) {
    if (step.type === "endMap") break;

    if (step.type === "visit") {
      const urlPath = normalizePath(step.url);

      // Navigate to the page
      try {
        await page.goto(`${baseUrl}${step.url}`, {
          waitUntil: "domcontentloaded",
          timeout: 15000,
        });
        await settlePage(page);
      } catch (err) {
        console.warn(`   Could not visit ${urlPath}: ${err.message}`);
        if (!nodes.has(urlPath)) failedVisits.set(urlPath, { reason: reasonForError(err), detail: err.message });
        continue;
      }

      // Check if the page redirected away from the expected URL
      const landedPath = normalizePath(new URL(page.url()).pathname);
      if (landedPath !== urlPath) {
        console.warn(
          `   ⚠️  ${urlPath} redirected to ${landedPath} — skipping screenshot. ` +
          `You may need to add interaction steps before this visit to set up session state.`,
        );
        if (!nodes.has(urlPath)) failedVisits.set(urlPath, { reason: isSignInPath(landedPath) ? "needs-sign-in" : "redirect", detail: `redirected to ${landedPath}` });
        continue;
      }

      // Only screenshot and extract links on first visit to this exact URL
      if (!nodes.has(urlPath)) {
        visitOrder.push(urlPath);
        const result = await visitPage(page, urlPath, {
          baseUrl,
          scenario,
          screenshotsDir,
          crawlStats,
        });

        if (result) {
          nodes.set(urlPath, result.node);
          pageLinks.set(urlPath, result.links);
        }
      }
      lastCapturedUrl = urlPath;
    } else if (step.type === "snapshot") {
      // Capture whatever page the browser is currently on.
      // Useful after goto/click steps that navigate to dynamic URLs.
      // The goto/click steps before this already waited for any navigation
      // they started; settle again for script redirects or late rendering.
      await settlePage(page);
      const currentUrl = new URL(page.url());
      const urlPath = normalizePath(currentUrl.pathname);

      if (!nodes.has(urlPath)) {
        visitOrder.push(urlPath);
        visitSet.add(urlPath);
        // Also register in canonicalToRaw for edge resolution
        const canonical = canonicalizePath(urlPath);
        if (!canonicalToRaw.has(canonical)) {
          canonicalToRaw.set(canonical, urlPath);
        }

        const result = await visitPage(page, urlPath, {
          baseUrl,
          scenario,
          screenshotsDir,
          crawlStats,
        });

        if (result) {
          nodes.set(urlPath, result.node);
          pageLinks.set(urlPath, result.links);
        }
      }

      // Create a sequential navigation edge from the last captured page.
      // This handles click-driven navigation through redirects where
      // the DOM link target doesn't directly match the visited page URL.
      if (lastCapturedUrl && lastCapturedUrl !== urlPath) {
        addEdge(edges, edgeKeys, lastCapturedUrl, {
          target: urlPath,
          text: "",
          kind: "link",
        });
      }
      lastCapturedUrl = urlPath;
    } else {
      // Execute non-visit steps (click, fill, etc.) inline
      try {
        await executeStep(page, step, baseUrl);
      } catch (err) {
        console.warn(`   Step failed: ${describeStep(step)} — ${err.message}`);
      }
    }
  }

  // Resolve a link target to a visit-set node ID.
  // 1. Direct match against raw visit URLs (e.g. link to /clinics/wtrl7jud matches exactly)
  // 2. Canonical match: canonicalize the target and look up canonicalToRaw
  //    (e.g. link to /clinics/wtrl7jud matches visit URL /clinics/wtrl7jud even
  //    if canonicalizePath would turn it to /clinics/:id)
  // 3. Redirect resolution (deferred — see below)
  function resolveTarget(rawTarget) {
    const normalized = normalizePath(rawTarget);
    if (visitSet.has(normalized)) return normalized;
    const canonical = canonicalizePath(rawTarget);
    const mapped = canonicalToRaw.get(canonical);
    if (mapped) return mapped;
    return null;
  }

  // Collect unresolved link targets and probe for redirects
  const redirectMap = new Map();
  const unknownTargets = new Set();
  for (const [sourcePath, links] of pageLinks) {
    for (const link of links) {
      if (!link.target) continue;
      const resolved = resolveTarget(link.target);
      if (!resolved && !unknownTargets.has(link.target)) {
        unknownTargets.add(link.target);
      }
    }
  }

  const landings = await probeRedirects(page.context().request, baseUrl, [...unknownTargets]);
  for (const [target, landedRaw] of landings) {
    const landedResolved = resolveTarget(landedRaw);
    if (landedResolved && landedResolved !== normalizePath(target)) {
      redirectMap.set(normalizePath(target), landedResolved);
      // Also map the canonical form of the target
      redirectMap.set(canonicalizePath(target), landedResolved);
    }
  }

  // Build edges: for each visited page, check which of its DOM links
  // point to other visited pages (directly, via canonical mapping, or via redirect)
  for (const [sourcePath, links] of pageLinks) {
    for (const link of links) {
      if (!link.target) continue;
      let target = resolveTarget(link.target);
      if (!target) {
        // Try redirect resolution
        target = redirectMap.get(normalizePath(link.target))
          || redirectMap.get(canonicalizePath(link.target));
      }
      if (!target || target === sourcePath) continue;

      addEdge(edges, edgeKeys, sourcePath, {
        ...link,
        target,
      });
    }
  }

  // Compute layout ranks: group tab siblings (mutual cross-links) into the
  // same rank layer, then assign incrementing ranks following visit order.
  // This produces a "layer cake" layout: sibling tabs side-by-side, with
  // each journey step progressing downward.
  //
  // Sibling detection: two pages are siblings if they ALL have mutual links
  // (bidirectional edges) with each other AND share a common URL parent.
  // This strict all-to-all requirement prevents false grouping — e.g. a
  // detail page that links back to one tab won't get merged into the tab group.
  const edgeLookup = new Set(edges.map((e) => `${e.source}→${e.target}`));

  function urlParent(p) {
    return p.substring(0, p.lastIndexOf("/")) || "/";
  }

  function areMutuallyLinked(a, b) {
    if (!edgeLookup.has(`${a}→${b}`) || !edgeLookup.has(`${b}→${a}`)) return false;
    return urlParent(a) === urlParent(b);
  }

  // Group consecutive visits where ALL members are mutually linked.
  const assigned = new Set();
  const rankGroups = []; // array of arrays — each sub-array is one rank layer

  for (let i = 0; i < visitOrder.length; i++) {
    const nodeId = visitOrder[i];
    if (assigned.has(nodeId)) continue;

    const group = [nodeId];
    assigned.add(nodeId);

    // Extend the group with consecutive visits that are mutually linked
    // with ALL existing members of the group.
    for (let j = i + 1; j < visitOrder.length; j++) {
      const candidate = visitOrder[j];
      if (assigned.has(candidate)) continue;
      const fitsGroup = group.every((m) => areMutuallyLinked(m, candidate));
      if (fitsGroup) {
        group.push(candidate);
        assigned.add(candidate);
      } else {
        break;
      }
    }

    rankGroups.push(group);
  }

  // Stamp visitOrder and layoutRank onto visited nodes
  for (let rank = 0; rank < rankGroups.length; rank++) {
    for (const nodeId of rankGroups[rank]) {
      const node = nodes.get(nodeId);
      if (node) {
        node.visitOrder = visitOrder.indexOf(nodeId);
        node.layoutRank = rank;
      }
    }
  }

  // Mark the first visited node as the start node so the viewer pins it to the top
  if (visitOrder.length > 0) {
    const firstNode = nodes.get(visitOrder[0]);
    if (firstNode) {
      firstNode.isStartNode = true;
    }
  }

  // Assign ranks to unvisited nodes via BFS from visited nodes.
  // Each unvisited node gets rank = parent's rank + 1, following forward edges.
  const maxVisitedRank = rankGroups.length - 1;
  const forwardEdgeMap = new Map(); // source → [target, ...]
  for (const e of edges) {
    if (!forwardEdgeMap.has(e.source)) forwardEdgeMap.set(e.source, []);
    forwardEdgeMap.get(e.source).push(e.target);
  }

  const bfsQueue = [];
  for (const [nodeId, node] of nodes) {
    if (node.layoutRank !== undefined) {
      bfsQueue.push(nodeId);
    }
  }

  while (bfsQueue.length > 0) {
    const current = bfsQueue.shift();
    const currentNode = nodes.get(current);
    const currentRank = currentNode.layoutRank;
    const targets = forwardEdgeMap.get(current) || [];
    for (const target of targets) {
      const targetNode = nodes.get(target);
      if (targetNode && targetNode.layoutRank === undefined) {
        targetNode.layoutRank = currentRank + 1;
        bfsQueue.push(target);
      }
    }
  }

  // Visit order can put a page beside or above a page that links on to it.
  rowsFollowForwardLinks([...nodes.values()], edges);

  // Pages the scenario tried to visit and couldn't.
  for (const [urlPath, failure] of failedVisits) {
    const node = nodes.get(urlPath);
    if (node && !node.screenshot) markFailed(node, failure.reason, failure.detail);
  }
  crawlStats.failedVisits = [...failedVisits].map(([urlPath, f]) => ({ urlPath, ...f }));

  crawlStats.runtimeEdgesDiscovered = edges.length;
}

/**
 * Split resolved steps into setup (before beginMap) and map (after beginMap).
 */
function splitAtBeginMap(steps) {
  const beginIdx = steps.findIndex((s) => s.type === "beginMap");
  if (beginIdx === -1) {
    // No beginMap — all steps are setup, crawl starts after
    return { setupSteps: steps, mapSteps: [] };
  }
  return {
    setupSteps: steps.slice(0, beginIdx),
    mapSteps: steps.slice(beginIdx + 1),
  };
}

/**
 * Execute a single scenario step against a Playwright page.
 */
async function executeStep(page, step, baseUrl) {
  const stepDesc = describeStep(step);
  try {
    switch (step.type) {
      case "goto":
        await page.goto(`${baseUrl}${step.url}`, {
          waitUntil: "domcontentloaded",
          timeout: 15000,
        });
        await settlePage(page);
        break;

      case "click": {
        const clickLocator = page.locator(step.selector).first();
        // Wait for the element to be visible and enabled.
        // Some prototypes use JS to enable buttons after page load (e.g. nhsuk-button-init),
        // so we poll until the disabled attribute is removed.
        await clickLocator.waitFor({ state: "visible", timeout: 10000 });
        try {
          await clickLocator.evaluate(
            (el) => new Promise((resolve) => {
              if (!el.disabled) return resolve();
              const observer = new MutationObserver(() => {
                if (!el.disabled) { observer.disconnect(); resolve(); }
              });
              observer.observe(el, { attributes: true, attributeFilter: ["disabled"] });
              setTimeout(() => { observer.disconnect(); resolve(); }, 10000);
            }),
          );
        } catch {
          // If evaluate fails, proceed with click anyway
        }
        const settleAfterClick = watchNavigation(page);
        await clickLocator.click({ timeout: 10000, noWaitAfter: true });
        await settleAfterClick();
        break;
      }

      case "clickLink": {
        // Find the first <a> link with the given text (substring match, ignores whitespace)
        // Falls back to any <a> element by text, to handle <a role="button"> (e.g. NHS button macro)
        const linkText = step.text.trim();
        let linkLocator = page.getByRole("link", { name: linkText, exact: false }).first();
        if (await linkLocator.count() === 0) {
          linkLocator = page.locator(`a:has-text("${linkText}")`).first();
        }
        if (await linkLocator.count() === 0) {
          console.error(`   ❌ No link found with text: "${step.text}"`);
          throw new Error(`No link found with text: "${step.text}"`);
        }
        await linkLocator.waitFor({ state: "visible", timeout: 10000 });
        const settleAfterLink = watchNavigation(page);
        await linkLocator.click({ timeout: 10000, noWaitAfter: true });
        await settleAfterLink();
        break;
      }

      case "clickButton": {
        // Find a <button> or <a role="button"> with the given text, or <input type="button/submit"> with the given value
        // The <a role="button"> fallback handles NHS button macro which renders links as role="button"
        const buttonSelector = `button:has-text("${step.text}"), input[type="button"][value="${step.text}"], input[type="submit"][value="${step.text}"], a[role="button"]:has-text("${step.text}")`;
        const buttonLocator = page.locator(buttonSelector).first();
        if (await buttonLocator.count() === 0) {
          console.error(`   ❌ No button found with text: "${step.text}"`);
          throw new Error(`No button found with text: "${step.text}"`);
        }
        await buttonLocator.waitFor({ state: "visible", timeout: 10000 });
        const settleAfterButton = watchNavigation(page);
        await buttonLocator.click({ timeout: 10000, noWaitAfter: true });
        await settleAfterButton();
        break;
      }

      case "fill":
        await page.fill(step.selector, step.value, { timeout: 5000 });
        break;

      case "select":
        await page.selectOption(step.selector, step.value, { timeout: 5000 });
        break;

      case "check":
        await page.check(step.selector, { timeout: 5000 });
        break;

      case "fillIn":
        await page.getByLabel(step.label).fill(step.value, { timeout: 5000 });
        break;

      case "selectFrom":
        await page.getByLabel(step.label).selectOption(step.value, { timeout: 5000 });
        break;

      case "checkByLabel":
        await page.getByRole("checkbox", { name: step.label }).check({ timeout: 5000 });
        break;

      case "choose":
        await page.getByRole("radio", { name: step.label }).check({ timeout: 5000 });
        break;

      case "submit": {
        const form = await page.waitForSelector(step.selector, {
          timeout: 5000,
        });
        const settleAfterSubmit = watchNavigation(page);
        await form.evaluate((el) => el.submit());
        await settleAfterSubmit();
        break;
      }

      case "waitForUrl":
        // Support prefix matching: /dashboard matches /dashboard?query=...
        await page.waitForURL(
          (url) => url.pathname.startsWith(step.url) || url.pathname === step.url,
          { timeout: 10000 },
        );
        break;

      case "waitForSelector":
        await page.waitForSelector(step.selector, { timeout: 10000 });
        break;

      case "wait":
        await page.waitForTimeout(step.ms);
        break;

      case "beginMap":
      case "endMap":
        // Handled by the caller
        break;
    }
  } catch (err) {
    console.warn(`   ⚠️  Step failed: ${stepDesc} — ${err.message}`);
    throw err;
  }
}

function describeStep(step) {
  switch (step.type) {
    case "goto":
      return `goto ${step.url}`;
    case "click":
      return `click "${step.selector}"`;
    case "clickLink":
      return `clickLink "${step.text}"`;
    case "clickButton":
      return `clickButton "${step.text}"`;
    case "fill":
      return `fill "${step.selector}" with "${step.value}"`;
    case "select":
      return `select "${step.value}" in "${step.selector}"`;
    case "check":
      return `check "${step.selector}"`;
    case "fillIn":
      return `fillIn "${step.label}" with "${step.value}"`;
    case "selectFrom":
      return `select "${step.value}" from "${step.label}"`;
    case "checkByLabel":
      return `check "${step.label}"`;
    case "choose":
      return `choose "${step.label}"`;
    case "submit":
      return `submit "${step.selector}"`;
    case "waitForUrl":
      return `waitForUrl ${step.url}`;
    case "waitForSelector":
      return `waitForSelector "${step.selector}"`;
    case "wait":
      return `wait ${step.ms}ms`;
    case "beginMap":
      return `beginMap`;
    case "endMap":
      return `endMap`;
    case "visit":
      return `visit ${step.url}`;
    case "snapshot":
      return `snapshot (current page)`;
    default:
      return step.type;
  }
}

/**
 * BFS crawl from the current page, following links within scope.
 */
async function bfsCrawl(options) {
  const {
    page: initialPage,
    context,
    baseUrl,
    scenario,
    nodes,
    edges,
    edgeKeys,
    crawlStats,
    screenshotsDir,
    config,
  } = options;

  const suppressGlobalNav =
    config?.runtimeMapping?.filters?.suppressGlobalNav !== false;

  // In scenario mode, only suppress links that are clearly utility/global nav
  // by target or text — not by layout position (which catches tab nav, etc.)
  function isDefinitelyGlobalNav(link) {
    if (!suppressGlobalNav) return false;
    if (!link.isGlobalNav) return false;

    const text = (link.normalizedText || link.text || "").toLowerCase().trim();
    const globalNavTexts = new Set([
      "accessibility", "accessibility statement",
      "contact us", "contact",
      "terms and conditions",
      "log out", "logout",
      "settings",
    ]);
    if (globalNavTexts.has(text)) return true;

    const globalNavTargets = new Set([
      "/", "/accessibility-statement", "/contact",
      "/terms-and-conditions", "/settings",
    ]);
    if (globalNavTargets.has(link.target)) return true;

    return false;
  }

  const { maxPages, maxDepth } = scenario.limits;
  const visited = new Set();

  // Track how many concrete URLs we've visited per canonical pattern.
  // For an experience map we only need one instance of each pattern —
  // every clinic or patient has identical screens, just different content.
  const MAX_PER_CANONICAL = 1;
  const canonicalVisitCounts = new Map();

  function shouldVisitUrl(url) {
    if (visited.has(url)) return false;
    const canonical = canonicalizePath(url);
    if (canonical === url) return true;
    const count = canonicalVisitCounts.get(canonical) || 0;
    return count < MAX_PER_CANONICAL;
  }

  function recordVisit(url) {
    visited.add(url);
    const canonical = canonicalizePath(url);
    if (canonical !== url) {
      canonicalVisitCounts.set(
        canonical,
        (canonicalVisitCounts.get(canonical) || 0) + 1,
      );
    }
  }

  // Queue entries: { url, depth }
  const queue = [];

  // Process the initial page (the startUrl after setup)
  const startPath = canonicalizePath(new URL(initialPage.url()).pathname);
  recordVisit(startPath);

  const startResult = await visitPage(initialPage, startPath, {
    baseUrl,
    scenario,
    screenshotsDir,
    crawlStats,
  });

  if (startResult) {
    nodes.set(startPath, startResult.node);
    for (const link of startResult.links) {
      if (isDefinitelyGlobalNav(link)) continue;
      if (isInScope(link.target, scenario) && shouldVisitUrl(link.target)) {
        queue.push({ url: link.target, depth: 1 });
      }
      if (isInScope(link.target, scenario)) {
        addEdge(edges, edgeKeys, startPath, link);
      }
    }
  }

  // BFS loop
  while (queue.length > 0 && nodes.size < maxPages) {
    const { url, depth } = queue.shift();

    if (!shouldVisitUrl(url)) continue;
    if (depth > maxDepth) continue;
    recordVisit(url);

    let page;
    try {
      page = await context.newPage();
      const response = await page.goto(`${baseUrl}${url}`, {
        waitUntil: "domcontentloaded",
        timeout: 15000,
      });

      if (!response || !response.ok()) {
        await page.close();
        continue;
      }

      await settlePage(page);

      // Check for redirects
      const landedPath = canonicalizePath(new URL(page.url()).pathname);
      if (landedPath !== url) {
        // Record redirect edge but use landed page
        if (isInScope(landedPath, scenario) && shouldVisitUrl(landedPath)) {
          addEdge(edges, edgeKeys, url, {
            target: landedPath,
            text: "",
            kind: "redirect",
          });
          // Visit the landed page if not already visited
          if (!nodes.has(landedPath)) {
            recordVisit(landedPath);
            const result = await visitPage(page, landedPath, {
              baseUrl,
              scenario,
              screenshotsDir,
              crawlStats,
            });
            if (result) {
              nodes.set(landedPath, result.node);

              for (const link of result.links) {
                if (isDefinitelyGlobalNav(link)) continue;
                if (
                  isInScope(link.target, scenario) &&
                  shouldVisitUrl(link.target) &&
                  depth + 1 <= maxDepth
                ) {
                  queue.push({ url: link.target, depth: depth + 1 });
                }
                if (isInScope(link.target, scenario)) {
                  addEdge(edges, edgeKeys, landedPath, link);
                }
              }
            }
          }
        }
        await page.close();
        continue;
      }

      const result = await visitPage(page, url, {
        baseUrl,
        scenario,
        screenshotsDir,
        crawlStats,
      });

      if (result) {
        nodes.set(url, result.node);

        for (const link of result.links) {
          if (isDefinitelyGlobalNav(link)) continue;
          if (
            isInScope(link.target, scenario) &&
            shouldVisitUrl(link.target) &&
            depth + 1 <= maxDepth
          ) {
            queue.push({ url: link.target, depth: depth + 1 });
          }
          if (isInScope(link.target, scenario)) {
            addEdge(edges, edgeKeys, url, link);
          }
        }
      }

      await page.close();
    } catch (err) {
      console.warn(`   ⚠️  Could not visit ${url}: ${err.message}`);
      if (page) await page.close().catch(() => {});
    }
  }

  crawlStats.runtimeEdgesDiscovered = edges.length;
}

/**
 * Visit a page: take screenshot, extract links.
 * Returns { node, links } or null if the page is invalid.
 */
async function visitPage(page, urlPath, options) {
  const { baseUrl, scenario, screenshotsDir, crawlStats } = options;

  crawlStats.pagesVisited++;

  // Dismiss modals, overlays, BrowserSync UI, and notification banners before screenshotting
  try {
    await page.evaluate(() => {
      // Remove modal overlays and dialogs
      document.querySelectorAll(
        '.app-modal__overlay, .app-modal--open, [role="dialog"], .modal-backdrop, .modal.show, .overlay'
      ).forEach((el) => el.remove());
      document.body.classList.remove("app-modal-open");
      document.body.style.position = "";
      document.body.style.top = "";
      document.body.style.width = "";

      // Remove BrowserSync notification bar
      const bsNotify = document.getElementById("__bs_notify__");
      if (bsNotify) bsNotify.remove();

      // Remove notification/flash banners that may overlay content
      document.querySelectorAll(
        '.app-reading-opinion-banner, .nhsuk-notification-banner, .flash-message'
      ).forEach((el) => el.remove());
    });
  } catch { /* ignore */ }

  // Reposition fixed elements for full-page screenshot.
  // We convert them to absolute positioning IN PLACE (no DOM moves) to avoid
  // corrupting sibling layout (e.g. sticky sidebars collapsing when a fixed
  // bottom bar is ripped out of the layout container).
  try {
    await page.evaluate(() => {
      const viewportH = window.innerHeight;
      const scrollY = window.scrollY || document.documentElement.scrollTop;
      const docH = document.documentElement.scrollHeight;
      const fixedEls = Array.from(document.querySelectorAll("*")).filter(
        (el) => window.getComputedStyle(el).position === "fixed",
      );
      if (fixedEls.length === 0) return;
      fixedEls.forEach((el) => {
        const rect = el.getBoundingClientRect();
        const isBottomFixed = rect.top > viewportH / 2;
        // Convert to absolute in place — no appendChild
        el.style.position = "absolute";
        el.style.left = rect.left + "px";
        el.style.width = rect.width + "px";
        el.style.margin = "0";
        if (isBottomFixed) {
          // Pin to the bottom of the document
          el.style.top = (docH - rect.height) + "px";
          el.style.bottom = "auto";
        } else {
          // Pin to the top of the document
          el.style.top = "0";
          el.style.bottom = "auto";
        }
      });
    });
  } catch (evalErr) {
    if (evalErr.message.includes("Execution context was destroyed")) {
      return null;
    }
  }

  // Measure actual page dimensions for dynamic node sizing
  const pageDims = await page.evaluate(() => ({
    width: window.innerWidth,
    height: document.body.scrollHeight,
  }));

  // Screenshot
  const filename = urlToFilename(urlPath);
  const screenshotPath = path.join(screenshotsDir, filename);
  // A page that never finishes loading can't be screenshotted (Playwright
  // waits for it, then times out). Keep the page on the map as failed and
  // carry on, rather than ending the whole run.
  let screenshotError = null;
  try {
    await page.screenshot({ path: screenshotPath, fullPage: true });
  } catch (err) {
    screenshotError = err.message.split("\n")[0];
    fs.rmSync(screenshotPath, { force: true });
    console.warn(`   ⚠️  Screenshot failed for ${urlPath}: ${screenshotError}`);
  }

  const title = await page.title();

  // Extract links
  const extraction = await extractRuntimeLinks(page, urlPath, baseUrl);
  crawlStats.runtimeLinksExtracted += extraction.acceptedCount;

  // Build node
  const node = {
    id: urlPath,
    label: title || urlPath,
    urlPath,
    filePath: null,
    screenshot: `screenshots/${filename}`,
    type: "page",
    actualTitle: title,
    scenario: scenario.name,
    screenshotAspectRatio: pageDims.height / pageDims.width,
  };
  if (screenshotError) {
    delete node.screenshot;
    delete node.screenshotAspectRatio;
    markFailed(node, "screenshot-failed", screenshotError);
  }

  return { node, links: extraction.links };
}

/**
 * Check if a URL path is within the scenario's scope.
 */
function normalizePath(url) {
  let p = String(url).trim();
  if (!p.startsWith("/")) p = "/" + p;
  if (p.length > 1 && p.endsWith("/")) p = p.replace(/\/+$/, "");
  return p;
}

/**
 * Find where each link target lands, for links that didn't match a visited
 * page. Sends plain GET requests through the browser context's request API,
 * so they carry the session cookie (prototype redirects often depend on what
 * the user entered) and follow HTTP redirects, without rendering anything.
 * Runs `concurrency` at a time.
 *
 * Returns a Map of target → normalised path it landed on, for targets that
 * answered with a 2xx. Targets that fail or time out are left out.
 */
async function probeRedirects(request, baseUrl, targets, { concurrency = 6, timeout = 8000 } = {}) {
  const landings = new Map();
  let next = 0;
  async function worker() {
    while (next < targets.length) {
      const target = targets[next++];
      try {
        const response = await request.get(`${baseUrl}${target}`, { timeout, maxRedirects: 10 });
        if (response.ok()) landings.set(target, normalizePath(new URL(response.url()).pathname));
        await response.dispose();
      } catch { /* can't resolve this target */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, worker));
  return landings;
}

function isInScope(urlPath, scenario) {
  if (!urlPath || urlPath === "#") return false;

  const { includePrefixes, excludePrefixes } = scenario.scope;

  // Check excludes first
  if (excludePrefixes.length > 0) {
    for (const prefix of excludePrefixes) {
      if (urlPath.startsWith(prefix)) return false;
    }
  }

  // If includes are defined, path must match at least one
  if (includePrefixes.length > 0) {
    return includePrefixes.some((prefix) => urlPath.startsWith(prefix));
  }

  return true;
}

/**
 * Add an edge, deduplicating by key.
 * If a duplicate exists but the new link is non-global-nav, upgrade the
 * existing edge — a main-content link is more intentional than a header link.
 */
function addEdge(edges, edgeKeys, fromPath, link) {
  const key = `${fromPath}|${link.target}|${link.kind || "link"}|${(link.method || "GET").toUpperCase()}`;

  if (edgeKeys.has(key)) {
    // Upgrade: if existing edge is global-nav but new one isn't, prefer non-global-nav
    if (!link.isGlobalNav) {
      const existing = edges.find(
        (e) => e.source === fromPath && e.target === link.target &&
          e.type === (link.kind === "form" ? "form" : "link"),
      );
      if (existing && existing.isGlobalNav) {
        existing.isGlobalNav = false;
        existing.label = link.text || existing.label;
      }
    }
    return;
  }

  edgeKeys.add(key);

  edges.push({
    source: fromPath,
    target: link.target,
    type: link.kind === "form" ? "form" : "link",
    label: link.text || "",
    method: link.method || "GET",
    provenance: "runtime",
    isGlobalNav: Boolean(link.isGlobalNav),
  });
}

module.exports = { runScenarios, visitPage, probeRedirects };
