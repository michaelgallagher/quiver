const test = require("node:test");
const assert = require("node:assert/strict");
const android = require("../src/android-recorder");
const ios = require("../src/ios-recorder");

test("android parseNavLine reads route and args from a logcat line", () => {
  const line = "12-03 10:00:00.000  1234  1234 I QUIVER  : QUIVER_NAV|messages/{id}|id=message-1";
  assert.deepEqual(android.parseNavLine(line), { route: "messages/{id}", args: "id=message-1" });
  assert.deepEqual(android.parseNavLine("I QUIVER: QUIVER_NAV|home"), { route: "home", args: "" });
  assert.equal(android.parseNavLine("I QUIVER: QUIVER_NAV|null|"), null);
  assert.equal(android.parseNavLine("I SomethingElse: hello"), null);
});

test("android parseWebLine reads url and web view id", () => {
  assert.deepEqual(
    android.parseWebLine("I QUIVER: QUIVER_WEB|https://example.org/a|12345"),
    { url: "https://example.org/a", webViewId: "12345" },
  );
  assert.equal(android.parseWebLine("I QUIVER: QUIVER_WEB||1"), null);
});

test("android normalizeWebUrl drops fragment and trailing slash, keeps query", () => {
  assert.equal(android.normalizeWebUrl("https://example.org/a/?step=2#top"), "https://example.org/a/?step=2");
  assert.equal(android.normalizeWebUrl("https://example.org/a/#top"), "https://example.org/a");
});

test("android webUrlToLabel makes a readable label", () => {
  assert.equal(android.webUrlToLabel("https://example.org/triage/start-now"), "example.org › Start Now");
  assert.equal(android.webUrlToLabel("https://example.org/"), "example.org");
  assert.equal(android.webUrlToLabel("not a url"), "not a url");
});

test("ios parseNavLine reads the screen name and ignores diagnostics", () => {
  assert.deepEqual(
    ios.parseNavLine("2026-12-03 Df app[1:2] [quiver.recorder] QUIVER_NAV|Appointments|cls=X|title=Appointments"),
    { name: "Appointments" },
  );
  assert.equal(ios.parseNavLine("QUIVER_NAV|null|"), null);
  assert.equal(ios.parseNavLine("QUIVER_DBG|skip|cls=X"), null);
});

test("ios nameToLabel turns view names into labels", () => {
  assert.equal(ios.nameToLabel("BookAppointmentView"), "Book Appointment");
  assert.equal(ios.nameToLabel("settings_screen"), "Settings");
  assert.equal(ios.nameToLabel("order_step_two"), "Order Step Two");
  assert.equal(ios.nameToLabel("View"), "View");
});
