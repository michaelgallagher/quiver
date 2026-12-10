/**
 * Helpers shared by the native recorders (src/android-recorder.js and
 * src/ios-recorder.js).
 */

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { serializeFlow } = require("./flow-serializer");

/**
 * Parse a log line carrying "<marker>|<value>|<rest>" into { value, rest }.
 * Returns null without the marker, or when the value is empty or "null".
 */
function parseMarkerLine(line, marker) {
  const idx = line.indexOf(`${marker}|`);
  if (idx === -1) return null;
  const after = line.slice(idx + marker.length + 1);
  const sep = after.indexOf("|");
  const value = (sep === -1 ? after : after.slice(0, sep)).trim();
  const rest = sep === -1 ? "" : after.slice(sep + 1).trim();
  if (!value || value === "null") return null;
  return { value, rest };
}

/** Read width/height from a PNG's IHDR chunk. Returns null if not a PNG. */
function pngDimensions(buf) {
  if (!buf || buf.length < 24) return null;
  // PNG signature + IHDR: width at byte 16, height at byte 20 (big-endian).
  if (buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function writeFlowFile(prototypePath, name, firstRoute, mapSteps) {
  const scenariosDir = path.join(prototypePath, "scenarios");
  fs.mkdirSync(scenariosDir, { recursive: true });

  const base = name || "recorded";
  let outputFilename = `${base}.flow`;
  let flowFilePath = path.join(scenariosDir, outputFilename);
  if (fs.existsSync(flowFilePath)) {
    let suffix = 2;
    while (fs.existsSync(path.join(scenariosDir, `${base}-${suffix}.flow`))) {
      suffix++;
    }
    outputFilename = `${base}-${suffix}.flow`;
    flowFilePath = path.join(scenariosDir, outputFilename);
  }

  // Drop consecutive duplicate Snapshots (same noise the web recorder strips).
  const deduped = mapSteps.filter(
    (step, i) =>
      !(
        step.type === "snapshot" &&
        i > 0 &&
        mapSteps[i - 1].type === "snapshot"
      ),
  );

  const content = serializeFlow({
    startUrl: firstRoute || "/",
    setupSteps: [],
    mapSteps: deduped,
  });
  fs.writeFileSync(flowFilePath, content, "utf-8");
  return flowFilePath;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resolve when the user presses Enter (or Ctrl-C). While waiting, Space invokes
 * onSpace() for an on-demand capture. Uses raw keypress mode in a TTY; falls
 * back to line-based Enter-to-finish when stdin isn't a TTY (no manual capture).
 */
function awaitFinish(onSpace) {
  const stdin = process.stdin;
  // Once finished, stop stdin keeping Node running: a paused stdin still holds
  // the event loop open, so the recorder would never exit (seen with piped
  // input).
  const release = () => {
    stdin.pause();
    if (typeof stdin.unref === "function") stdin.unref();
  };
  if (!stdin.isTTY) {
    return new Promise((resolve) => {
      const rl = readline.createInterface({ input: stdin });
      rl.question("", () => {
        rl.close();
        release();
        resolve();
      });
    });
  }
  return new Promise((resolve) => {
    readline.emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    function onKey(str, key) {
      if (!key) return;
      if (key.name === "return" || (key.ctrl && key.name === "c")) {
        stdin.removeListener("keypress", onKey);
        stdin.setRawMode(false);
        release();
        resolve();
      } else if (key.name === "space") {
        onSpace();
      }
    }
    stdin.on("keypress", onKey);
  });
}

module.exports = {
  parseMarkerLine,
  pngDimensions,
  writeFlowFile,
  sleep,
  awaitFinish,
};
