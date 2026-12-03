// The viewer must draw exactly what src/layout returns. This catches the two
// drifting apart (for example, the viewer adjusting positions after layout).
const test = require("node:test");
const assert = require("node:assert/strict");
const { FIXTURES } = require("./fixtures/graphs");
const { layoutPositions } = require("../src/layout/positions");
const { measureLayout, closeBrowser } = require("../scripts/lib/viewer-positions");

test.after(closeBrowser);

for (const [name, fixture] of Object.entries(FIXTURES)) {
  test(`viewer draws the layout module's positions: ${name}`, async () => {
    const graph = fixture.build();
    const expected = layoutPositions(graph, fixture.options || {});
    const drawn = await measureLayout(graph, fixture.options || {});
    assert.deepEqual(drawn, expected);
  });
}
