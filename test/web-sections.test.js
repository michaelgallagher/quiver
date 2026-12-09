// Section columns for web maps with no start or tab structure (plan Phase 3.9).
const test = require("node:test");
const assert = require("node:assert/strict");
const { assignSectionColumns, sectionKeys } = require("../src/web-sections");

const page = (id) => ({ id, urlPath: id, type: "page" });
function graphFrom(specs, extra = []) {
  const edges = specs.map((s) => {
    const [source, target] = s.split(">");
    return { source, target, type: "link" };
  });
  const ids = [];
  for (const e of edges) for (const id of [e.source, e.target]) if (!ids.includes(id)) ids.push(id);
  for (const id of extra) if (!ids.includes(id)) ids.push(id);
  return { nodes: ids.map(page), edges };
}
const byId = (g) => Object.fromEntries(g.nodes.map((n) => [n.id, n]));

test("top-level pages with nothing below share the root column", () => {
  const keys = sectionKeys(["/", "/start", "/clear-data", "/apply", "/apply/name"].map(page));
  assert.equal(keys.get("/"), "");
  assert.equal(keys.get("/start"), "");
  assert.equal(keys.get("/clear-data"), "");
  // /apply has pages below it, so it heads the apply section.
  assert.equal(keys.get("/apply"), "apply");
  assert.equal(keys.get("/apply/name"), "apply");
});

test("a section whose pages mostly sit in subfolders is split by subfolder", () => {
  const ids = ["/pages/messages/inbox", "/pages/messages/read", "/pages/profile/edit", "/pages/profile/view", "/pages/login", "/pages/home", "/other/a", "/other/b"];
  const keys = sectionKeys(ids.map(page));
  assert.equal(keys.get("/pages/messages/inbox"), "pages/messages");
  assert.equal(keys.get("/pages/profile/view"), "pages/profile");
  assert.equal(keys.get("/pages/login"), "pages");
  assert.equal(keys.get("/other/a"), "other");
});

test("a section with only a few pages in subfolders isn't split", () => {
  const ids = ["/apply/a", "/apply/b", "/apply/c", "/apply/mmr/x", "/apply/mmr/y", "/apply/flu/x"];
  const keys = sectionKeys(ids.map(page));
  for (const id of ids) assert.equal(keys.get(id), "apply", id);
});

test("a section of one page joins its parent column", () => {
  const keys = sectionKeys(["/", "/lone/page", "/pages/a/x", "/pages/a/y", "/pages/b/x", "/pages/b/y", "/pages/c/x", "/pages/home"].map(page));
  assert.equal(keys.get("/lone/page"), "");
  assert.equal(keys.get("/pages/c/x"), "pages");
  assert.equal(keys.get("/pages/a/x"), "pages/a");
});

test("each section's start is its entry page, not a page halfway down", () => {
  const { graph, applied, sections } = assignSectionColumns(graphFrom([
    "/apply/start>/apply/name", "/apply/name>/apply/check", "/apply/check>/apply/done",
    "/account/home>/account/edit", "/account/home>/apply/start",
  ]));
  assert.equal(applied, true);
  const n = byId(graph);
  assert.equal(n["/apply/start"].isStartNode, true);
  assert.equal(n["/apply/check"].isStartNode, undefined);
  assert.equal(n["/apply/done"].layoutRank, 3);
  assert.equal(n["/apply/done"].subgraphOwner, "/apply/start");
  assert.equal(n["/apply/done"].section, "/apply");
  // Larger sections first.
  assert.deepEqual(sections.map((s) => s.key), ["/apply", "/account"]);
});

test("a page its section's start doesn't reach stays in the column", () => {
  const { graph } = assignSectionColumns(graphFrom(["/help/index>/help/faq"], ["/help/old"]));
  const n = byId(graph);
  assert.equal(n["/help/old"].subgraphOwner, "/help/index");
  assert.equal(n["/help/old"].unreachable, undefined);
  assert.equal(n["/help/old"].isOrphanRoot, undefined);
  // A row under the start, so the layout hangs it there.
  assert.equal(n["/help/old"].layoutRank, 1);
});

test("unlinked section pages wrap into a grid under the start, not one wide row", () => {
  const { layoutPositions } = require("../src/layout/positions");
  const extra = Array.from({ length: 12 }, (_, i) => `/help/p${String(i).padStart(2, "0")}`);
  const { graph } = assignSectionColumns(graphFrom(["/help/index>/help/faq"], extra));
  const pos = layoutPositions(graph, {});
  const rows = new Set(Object.values(pos).map((b) => b.y));
  const start = pos["/help/index"];
  assert.ok(rows.size >= 3, `only ${rows.size} rows`);
  for (const id of extra) assert.ok(pos[id].y > start.y, `${id} is beside the start`);
});

test("maps with start, row or visit structure are left alone", () => {
  for (const field of ["isStartNode", "layoutRank", "subgraphOwner", "visitOrder"]) {
    const g = graphFrom(["/a/b>/a/c"]);
    g.nodes[0][field] = field === "subgraphOwner" ? "/a/b" : field === "isStartNode" ? true : 0;
    const out = assignSectionColumns(g);
    assert.equal(out.applied, false, field);
    assert.equal(out.graph, g);
  }
  const tabbed = graphFrom(["/a/b>/a/c"]);
  tabbed.edges[0].type = "tab";
  assert.equal(assignSectionColumns(tabbed).applied, false);
  // Native screens have no URL paths.
  assert.equal(assignSectionColumns({ nodes: [{ id: "Home" }], edges: [] }).applied, false);
});

test("the input graph isn't changed", () => {
  const g = graphFrom(["/a/b>/a/c"]);
  assignSectionColumns(g);
  assert.equal(g.nodes[0].isStartNode, undefined);
  assert.equal(g.nodes[0].section, undefined);
});

test("section columns don't depend on node or edge order", () => {
  const specs = [
    "/apply/start>/apply/name", "/apply/name>/apply/check", "/account/home>/account/edit",
    "/account/home>/apply/start", "/help/index>/help/faq",
  ];
  const sig = (g) => JSON.stringify(g.nodes
    .map((n) => [n.id, n.section, n.subgraphOwner, n.layoutRank, n.isStartNode, n.startOrder])
    .sort());
  const forward = assignSectionColumns(graphFrom(specs, ["/help/old"])).graph;
  const reversed = graphFrom([...specs].reverse(), ["/help/old"]);
  reversed.nodes.reverse();
  assert.equal(sig(assignSectionColumns(reversed).graph), sig(forward));
});
