const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

/**
 * Start a web server that serves the flow map output directory
 * and provides a REST API for collaborative features (positions, etc.).
 *
 * Listens on localhost unless `host` says otherwise. Saving (PUT) is guarded:
 * - with a token (option or QUIVER_TOKEN), a save must send it as
 *   `Authorization: Bearer <token>`;
 * - without one, saves are allowed only on a localhost server, and only for
 *   requests addressed to localhost (so a page using DNS rebinding can't);
 *   a server other machines can reach is read-only.
 */
async function startServer({ outputDir, port = 3000, host = "127.0.0.1", token = process.env.QUIVER_TOKEN || "" }) {
  const resolvedDir = path.resolve(outputDir);
  const loopback = LOOPBACK_HOSTS.has(host);

  if (!fs.existsSync(resolvedDir)) {
    throw new Error(`Output directory not found: ${resolvedDir}`);
  }

  const app = express();

  app.use(express.json({ limit: "1mb" }));
  app.use("/api", guardWrites({ token, loopback }));

  // ── API routes ────────────────────────────────────────────────

  app.get("/api/health", (_req, res) => {
    // Tells the viewer whether saving needs a token.
    res.json({ status: "ok", writes: token ? "token" : loopback ? "local" : "off" });
  });

  // GET /api/maps/:name/positions — read saved positions
  app.get("/api/maps/:name/positions", (req, res) => {
    const mapName = req.params.name;
    if (!isValidMapName(mapName)) {
      return res.status(400).json({ error: "Invalid map name" });
    }

    const posPath = path.join(resolvedDir, "maps", mapName, "positions.json");
    if (!fs.existsSync(posPath)) {
      return res.json({});
    }

    try {
      const data = JSON.parse(fs.readFileSync(posPath, "utf-8"));
      res.json(data);
    } catch {
      res.json({});
    }
  });

  // PUT /api/maps/:name/positions — save positions
  app.put("/api/maps/:name/positions", (req, res) => {
    const mapName = req.params.name;
    if (!isValidMapName(mapName)) {
      return res.status(400).json({ error: "Invalid map name" });
    }

    const mapDir = path.join(resolvedDir, "maps", mapName);
    if (!fs.existsSync(mapDir)) {
      return res.status(404).json({ error: "Map not found" });
    }

    const positions = req.body;
    if (!isValidPositions(positions)) {
      return res.status(400).json({ error: "Invalid positions data" });
    }

    const posPath = path.join(mapDir, "positions.json");
    fs.writeFileSync(posPath, JSON.stringify(positions, null, 2));
    res.json({ saved: true, count: Object.keys(positions).length });
  });

  // GET /api/maps/:name/hidden — read hidden nodes
  app.get("/api/maps/:name/hidden", (req, res) => {
    const mapName = req.params.name;
    if (!isValidMapName(mapName)) {
      return res.status(400).json({ error: "Invalid map name" });
    }

    const hiddenPath = path.join(resolvedDir, "maps", mapName, "hidden.json");
    if (!fs.existsSync(hiddenPath)) {
      return res.json({});
    }

    try {
      const data = JSON.parse(fs.readFileSync(hiddenPath, "utf-8"));
      res.json(data);
    } catch {
      res.json({});
    }
  });

  // PUT /api/maps/:name/hidden — save hidden nodes
  app.put("/api/maps/:name/hidden", (req, res) => {
    const mapName = req.params.name;
    if (!isValidMapName(mapName)) {
      return res.status(400).json({ error: "Invalid map name" });
    }

    const mapDir = path.join(resolvedDir, "maps", mapName);
    if (!fs.existsSync(mapDir)) {
      return res.status(404).json({ error: "Map not found" });
    }

    const hidden = req.body;
    if (!isValidHidden(hidden)) {
      return res.status(400).json({ error: "Invalid hidden data" });
    }

    const hiddenPath = path.join(mapDir, "hidden.json");
    fs.writeFileSync(hiddenPath, JSON.stringify(hidden, null, 2));
    res.json({ saved: true, count: Object.keys(hidden).length });
  });

  // ── Static file serving ───────────────────────────────────────

  // Serve the output directory as static files
  app.use(express.static(resolvedDir));

  // Redirect /maps/:name to /maps/:name/ so relative paths work
  app.get("/maps/:name", (req, res) => {
    res.redirect(301, `/maps/${req.params.name}/`);
  });

  // ── Start server ──────────────────────────────────────────────

  return new Promise((resolve, reject) => {
    const server = app.listen(port, host, () => {
      const shown = loopback ? "localhost" : host;
      console.log(`\n📐 Quiver — Server\n`);
      console.log(`   Serving:  ${resolvedDir}`);
      console.log(`   URL:      http://${shown}:${port}`);
      console.log(`   API:      http://${shown}:${port}/api/health`);
      if (token) {
        console.log(`   Saving:   needs the token. Share maps as …/maps/<name>/?token=<token> with people who should save.`);
      } else if (loopback) {
        console.log(`   Saving:   on, for this computer only`);
      } else {
        console.log(`   Saving:   off. Other machines can reach this server, so set QUIVER_TOKEN to allow saving.`);
      }
      console.log(`\n   Press Ctrl+C to stop.\n`);
      resolve(server);
    });

    server.on("error", (err) => {
      if (err.code === "EADDRINUSE") {
        reject(new Error(`Port ${port} is already in use`));
      } else {
        reject(err);
      }
    });
  });
}

// ── Write guard ───────────────────────────────────────────────────

/** Express middleware: let reads through, and check every other request. */
function guardWrites({ token, loopback }) {
  return (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD") return next();
    const verdict = checkWrite({
      token,
      loopback,
      authorization: req.get("authorization"),
      hostHeader: req.get("host"),
    });
    if (verdict.ok) return next();
    res.status(verdict.status).json({ error: verdict.error });
  };
}

/** Decide whether a save is allowed. Pure, for testing. */
function checkWrite({ token, loopback, authorization, hostHeader }) {
  if (token) {
    const sent = /^Bearer\s+(.+)$/i.exec(authorization || "");
    if (sent && safeEqual(sent[1].trim(), token)) return { ok: true };
    return { ok: false, status: 401, error: "Saving needs the map's token." };
  }
  if (!loopback) {
    return { ok: false, status: 403, error: "Saving is off on this server. Set QUIVER_TOKEN to turn it on." };
  }
  const hostname = String(hostHeader || "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  if (!LOOPBACK_HOSTS.has(hostname)) {
    return { ok: false, status: 403, error: "Saving is only allowed from this computer." };
  }
  return { ok: true };
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// ── Validation helpers ────────────────────────────────────────────

function isValidMapName(name) {
  return typeof name === "string" && /^[a-z0-9][a-z0-9-]*$/.test(name);
}

function isValidPositions(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  for (const [key, value] of Object.entries(data)) {
    if (typeof key !== "string") return false;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    if (typeof value.x !== "number" || typeof value.y !== "number") return false;
    if (!isFinite(value.x) || !isFinite(value.y)) return false;
  }
  return true;
}

function isValidHidden(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  for (const [key, value] of Object.entries(data)) {
    if (typeof key !== "string") return false;
    if (value !== true) return false;
  }
  return true;
}

module.exports = { startServer, checkWrite };
