// Who may save to the map server (reliability-and-layout Phase 6).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { startServer, checkWrite } = require("../src/server");

test("checkWrite: token, localhost and reachable-without-token servers", () => {
  const local = { token: "", loopback: true };
  assert.equal(checkWrite({ ...local, hostHeader: "localhost:3000" }).ok, true);
  assert.equal(checkWrite({ ...local, hostHeader: "127.0.0.1:3000" }).ok, true);
  assert.equal(checkWrite({ ...local, hostHeader: "[::1]:3000" }).ok, true);
  // DNS rebinding: a page on another name that resolves to this machine.
  assert.equal(checkWrite({ ...local, hostHeader: "evil.example:3000" }).status, 403);

  const open = { token: "", loopback: false };
  assert.equal(checkWrite({ ...open, hostHeader: "maps.example" }).status, 403);

  const guarded = { token: "s3cret", loopback: false, hostHeader: "maps.example" };
  assert.equal(checkWrite({ ...guarded, authorization: "Bearer s3cret" }).ok, true);
  assert.equal(checkWrite({ ...guarded, authorization: "bearer s3cret" }).ok, true);
  assert.equal(checkWrite({ ...guarded, authorization: "Bearer wrong!" }).status, 401);
  assert.equal(checkWrite({ ...guarded, authorization: "Bearer s3cre" }).status, 401);
  assert.equal(checkWrite(guarded).status, 401);
});

function request(port, { method = "GET", pathName, host, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: pathName,
        headers: {
          Host: host || `localhost:${port}`,
          ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null }));
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function withServer(options, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-serve-"));
  fs.mkdirSync(path.join(dir, "maps", "demo"), { recursive: true });
  const log = console.log;
  console.log = () => {};
  let server;
  try {
    server = await startServer({ outputDir: dir, port: 0, ...options });
  } finally {
    console.log = log;
  }
  try {
    await fn(server.address(), dir);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const POSITIONS = { "/a": { x: 1, y: 2 } };

test("by default the server listens on localhost and lets this computer save", async () => {
  await withServer({ token: "" }, async ({ address, port }, dir) => {
    assert.equal(address, "127.0.0.1");
    assert.equal((await request(port, { pathName: "/api/health" })).json.writes, "local");
    const ok = await request(port, { method: "PUT", pathName: "/api/maps/demo/positions", body: POSITIONS });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "maps", "demo", "positions.json"), "utf-8")), POSITIONS);
    const rebound = await request(port, { method: "PUT", pathName: "/api/maps/demo/hidden", host: `evil.example:${port}`, body: { "/a": true } });
    assert.equal(rebound.status, 403);
    assert.equal(fs.existsSync(path.join(dir, "maps", "demo", "hidden.json")), false);
    // Reads are never blocked.
    assert.equal((await request(port, { pathName: "/api/maps/demo/positions", host: `evil.example:${port}` })).status, 200);
  });
});

test("with a token, saving needs it", async () => {
  await withServer({ token: "s3cret" }, async ({ port }) => {
    assert.equal((await request(port, { pathName: "/api/health" })).json.writes, "token");
    const pathName = "/api/maps/demo/positions";
    assert.equal((await request(port, { method: "PUT", pathName, body: POSITIONS })).status, 401);
    const withToken = await request(port, { method: "PUT", pathName, body: POSITIONS, headers: { Authorization: "Bearer s3cret" } });
    assert.equal(withToken.status, 200);
  });
});

test("reachable from other machines with no token: read-only", async () => {
  await withServer({ host: "0.0.0.0", token: "" }, async ({ port }) => {
    assert.equal((await request(port, { pathName: "/api/health" })).json.writes, "off");
    const res = await request(port, { method: "PUT", pathName: "/api/maps/demo/positions", body: POSITIONS });
    assert.equal(res.status, 403);
    assert.match(res.json.error, /QUIVER_TOKEN/);
  });
});
