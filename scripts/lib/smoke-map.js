/**
 * Load the files the viewer smoke tests grep through.
 *
 * With a map name, reads an existing map from ./quiver-output (the old
 * behaviour). Without one, builds a fixture map with the current viewer code
 * into a temporary directory, so the smoke tests run on any checkout.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

function loadSmokeMap(mapName) {
  let rootOutputDir;
  let mapDir;

  if (mapName) {
    rootOutputDir = path.join(__dirname, "..", "..", "quiver-output");
    mapDir = path.join(rootOutputDir, "maps", mapName);
  } else {
    const { buildViewer } = require("../../src/build-viewer");
    const { FIXTURES } = require("../../test/fixtures/graphs");
    rootOutputDir = fs.mkdtempSync(path.join(os.tmpdir(), "quiver-smoke-"));
    mapDir = path.join(rootOutputDir, "maps", "smoke");
    process.on("exit", () => fs.rmSync(rootOutputDir, { recursive: true, force: true }));
    // buildViewer only does synchronous file writes, so the files exist as
    // soon as the call returns. Surface any error rather than losing it.
    buildViewer(FIXTURES["tab-app"].build(), mapDir, false, null, {
      name: "smoke",
      title: "Smoke test",
      rootOutputDir,
    }).catch((err) => {
      console.error(err);
      process.exit(1);
    });
  }

  return {
    html: fs.readFileSync(path.join(mapDir, "index.html"), "utf-8"),
    css: fs.readFileSync(path.join(rootOutputDir, "styles.css"), "utf-8"),
    js: fs.readFileSync(path.join(rootOutputDir, "viewer.js"), "utf-8"),
  };
}

module.exports = { loadSmokeMap };
