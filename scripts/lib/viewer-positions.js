/**
 * Measure where the real viewer places each node.
 *
 * Builds a map with the CURRENT viewer code (src/build-viewer.js) into a
 * temporary directory, opens it headless in Chromium, and reads each node's
 * box from the rendered SVG. Saved positions are never applied: this measures
 * the automatic layout only.
 *
 * Since Phase 2 the viewer gets its positions from src/layout, so the tests
 * and report call that directly (src/layout/positions.js). This end-to-end
 * path is kept to check the real viewer still draws what the module returns
 * (test/layout-viewer.test.js and `layout-report --viewer`).
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { buildViewer } = require("../../src/build-viewer");

let browserPromise = null;

function getBrowser() {
  if (!browserPromise) {
    const { chromium } = require("playwright");
    browserPromise = chromium.launch();
  }
  return browserPromise;
}

async function closeBrowser() {
  if (!browserPromise) return;
  const b = await browserPromise;
  browserPromise = null;
  await b.close();
}

/**
 * @param {{nodes: Array, edges: Array}} graph
 * @param {object} [opts]
 * @param {boolean} [opts.hasScreenshots=false] - lay out as screenshot cards
 * @param {{width:number,height:number}} [opts.viewport]
 * @returns {Promise<Object<string,{x:number,y:number,w:number,h:number}>>}
 */
async function measureLayout(graph, opts = {}) {
  const { hasScreenshots = false, viewport = null } = opts;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-layout-"));
  try {
    await buildViewer(graph, dir, hasScreenshots, viewport, { name: "measure", title: "measure", quiet: true });
    const browser = await getBrowser();
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
    try {
      await page.goto("file://" + path.join(dir, "index.html"));
      if (graph.nodes.length > 0) {
        await page.waitForSelector("g[data-node-id]", { timeout: 15_000 });
      }
      return await page.$$eval("g[data-node-id]", (groups) => {
        const out = {};
        for (const g of groups) {
          const m = /translate\(\s*([-\d.e]+)[ ,]+([-\d.e]+)\s*\)/.exec(g.getAttribute("transform") || "");
          const rect = g.querySelector("rect");
          if (!m || !rect) continue;
          out[g.dataset.nodeId] = {
            x: Number(m[1]),
            y: Number(m[2]),
            w: Number(rect.getAttribute("width")),
            h: Number(rect.getAttribute("height")),
          };
        }
        return out;
      });
    } finally {
      await page.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { measureLayout, closeBrowser };
