// Opening the viewer in a browser on each platform (reliability-and-layout Phase 6).
const test = require("node:test");
const assert = require("node:assert/strict");
const { browserCommand } = require("../src/open-in-browser");

const FILE = "/Users/sam/My Maps/quiver-output/index.html";

test("macOS and Linux pass the path as one argument, with no shell", () => {
  assert.deepEqual(browserCommand(FILE, "darwin"), { cmd: "open", args: [FILE], options: {} });
  assert.deepEqual(browserCommand(FILE, "linux"), { cmd: "xdg-open", args: [FILE], options: {} });
  const odd = '/tmp/a "quoted" $HOME `x`/index.html';
  assert.deepEqual(browserCommand(odd, "darwin").args, [odd]);
});

test("Windows gives start an empty title first, so the path isn't taken as the title", () => {
  const win = browserCommand("C:\\Users\\Sam\\My Maps\\index.html", "win32");
  assert.equal(win.cmd, "cmd.exe");
  assert.deepEqual(win.args, ["/d", "/c", 'start "" "C:\\Users\\Sam\\My Maps\\index.html"']);
  assert.equal(win.options.windowsVerbatimArguments, true);
  // A URL keeps its & inside the quotes, and a stray quote is encoded.
  assert.equal(browserCommand('http://localhost:3000/?a=1&b="2"', "win32").args[2], 'start "" "http://localhost:3000/?a=1&b=%222%22"');
});
