// Route handlers in split route files (plan Phase 4.3).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { parseRoutes } = require("../src/route-parser");

const ROUTES = `
module.exports = (router) => {
  router.get('/things', (req, res) => {
    res.render('things/index')
  })

  router.get('/things/:id', (req, res) => {
    const thing = req.session.data.things.find(function (t) {
      return t.id === req.params.id
    })
    res.render('things/show', { thing })
  })

  router.post('/things/answer', (req, res) => {
    const picked = req.session.data.things.find(function (t) {
      return t.id === "}"
    })
    let redirectPath
    if (!picked) {
      redirectPath = "/things/choose?showErrors=yes"
    } else {
      redirectPath = '/things/check'
    }
    res.redirect(redirectPath)
  })

  router.post('/things/done', (req, res) => {
    res.redirect('/things?added=yes')
  })
}
`;

function parse() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-routes-"));
  try {
    fs.mkdirSync(path.join(dir, "app", "routes", "sub"), { recursive: true });
    fs.writeFileSync(path.join(dir, "app", "routes.js"), "require('./routes/things')(router)\n");
    fs.writeFileSync(path.join(dir, "app", "routes", "sub", "things.js"), ROUTES);
    return parseRoutes(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("handlers in app/routes/ are read, including subfolders", () => {
  const keys = parse().map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(keys, ["GET /things", "GET /things/:id", "POST /things/answer", "POST /things/done"]);
});

test("a handler's body runs to its matching brace, past nested callbacks", () => {
  const answer = parse().find((r) => r.path === "/things/answer");
  assert.deepEqual(answer.redirects, ["/things/choose", "/things/check"]);
});

test("redirects drop the query string; index renders are the folder's address", () => {
  const routes = parse();
  assert.deepEqual(routes.find((r) => r.path === "/things/done").redirects, ["/things"]);
  assert.deepEqual(routes.find((r) => r.path === "/things").renders, ["/things"]);
});

test("a GET handler with no redirect or literal render is still kept", () => {
  const show = parse().find((r) => r.path === "/things/:id");
  assert.ok(show);
  assert.deepEqual(show.renders, ["/things/show"]);
});
