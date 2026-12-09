// Which web links become edges: links inside page chrome are dropped, and
// links to pages that aren't on the map aren't written to graph-data.json.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { chromium } = require("playwright");
const { extractRuntimeLinks } = require("../src/crawler");
const { dropDanglingEdges } = require("../src/drop-dangling-edges");
const { buildViewer } = require("../src/build-viewer");

// A page in the NHS prototype-kit shape: site header and footer, an app
// bottom bar marked by class, and content with its own <header> and in-page
// tabs in a <nav>.
const PAGE = `<!doctype html><html><body>
  <header class="nhsuk-header"><a href="/">Home</a><a href="/search">Search</a></header>
  <nav class="breadcrumbs"><a href="/section">Section</a></nav>
  <main id="main-content">
    <article><header><a href="/article-author">Author</a></header></article>
    <nav aria-label="Tabs"><a href="/today">Today</a><a href="/upcoming">Upcoming</a></nav>
    <a href="/next-step">Continue</a>
    <form action="/answer" method="post"><button>Submit</button></form>
  </main>
  <div class="app-bottom-navigation"><a href="/messages">Messages</a></div>
  <footer><a href="/privacy">Privacy</a><a href="/cookies">Cookies</a></footer>
</body></html>`;

let browser;
test.before(async () => { browser = await chromium.launch(); });
test.after(async () => { if (browser) await browser.close(); });

async function linksOn(options) {
  const page = await browser.newPage();
  try {
    await page.setContent(PAGE);
    return await extractRuntimeLinks(page, "/current", "http://localhost", options);
  } finally {
    await page.close();
  }
}

test("chrome links are dropped when asked, visible or not", async () => {
  const { links, chromeCount } = await linksOn({ skipChrome: true, chromeSelectors: [".app-bottom-navigation"] });
  const targets = links.map((l) => l.target).sort();
  assert.deepEqual(targets, ["/answer", "/article-author", "/next-step", "/today", "/upcoming"]);
  // Home, Search, Section, Messages, Privacy, Cookies.
  assert.equal(chromeCount, 6);
});

test("chrome links are kept by default", async () => {
  const { links, chromeCount } = await linksOn({});
  assert.equal(chromeCount, 0);
  assert.ok(links.some((l) => l.target === "/privacy"));
  assert.ok(links.some((l) => l.target === "/messages"));
});

test("edges to pages that aren't on the map are dropped", () => {
  const graph = {
    nodes: [{ id: "a" }, { id: "b" }],
    edges: [
      { source: "a", target: "b" },
      { source: "a", target: "elsewhere" },
      { source: "nowhere", target: "b" },
    ],
  };
  const { graph: out, dropped } = dropDanglingEdges(graph);
  assert.equal(dropped, 2);
  assert.deepEqual(out.edges, [{ source: "a", target: "b" }]);
  assert.equal(graph.edges.length, 3, "the input graph is not changed");
  assert.equal(dropDanglingEdges(out).graph, out, "a clean graph is returned as is");
});

test("buildViewer doesn't write edges to pages that aren't on the map", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-web-links-"));
  try {
    const graph = {
      nodes: [{ id: "a", label: "A" }, { id: "b", label: "B" }],
      edges: [{ source: "a", target: "b", type: "link" }, { source: "b", target: "https://example.org/x", type: "link" }],
    };
    await buildViewer(graph, dir, false, null, { name: "t", title: "t" });
    const written = JSON.parse(fs.readFileSync(path.join(dir, "graph-data.json"), "utf8"));
    assert.deepEqual(written.edges.map((e) => e.target), ["b"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
