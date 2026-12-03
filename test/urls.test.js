const test = require("node:test");
const assert = require("node:assert/strict");
const { canonicalizePath } = require("../src/crawler");
const { normalizeUrlPath } = require("../src/graph-builder");

// Characterisation tests: record what each normaliser does today. The two are
// meant to agree (a page found statically and a page found by the crawler
// should get the same id), but they don't yet — see the todo tests below.

const AGREED = [
  ["/", "/"],
  ["/pages/home", "/pages/home"],
  ["/pages/home/", "/pages/home"],
  ["/pages/home#section", "/pages/home"],
  ["/events/123/participant", "/events/:id/participant"],
  ["/a/550e8400-e29b-41d4-a716-446655440000", "/a/:uuid"],
  ["/x/2024-01-01", "/x/:date"],
  ["/prescriptions/abc", "/prescriptions/abc"],
];

for (const [input, expected] of AGREED) {
  test(`both normalisers map ${input} to ${expected}`, () => {
    assert.equal(canonicalizePath(input), expected);
    assert.equal(normalizeUrlPath(input), expected);
  });
}

test("crawler collapses random-looking id segments", () => {
  assert.equal(canonicalizePath("/clinics/wtrl7jud"), "/clinics/:id");
  assert.equal(canonicalizePath("/items/ab12cd34ef"), "/items/:id");
});

test("crawler keeps query strings, sorted", () => {
  assert.equal(canonicalizePath("/search?b=2&a=1"), "/search?a=1&b=2");
});

test("the two normalisers agree on random-looking id segments", { todo: "graph-builder keeps /clinics/wtrl7jud; crawler makes it /clinics/:id, so the same page can get two ids" }, () => {
  assert.equal(normalizeUrlPath("/clinics/wtrl7jud"), canonicalizePath("/clinics/wtrl7jud"));
});

test("graph-builder leaves query values alone", { todo: "graph-builder turns /pages/home?x=1 into /pages/home?x=%3Aid" }, () => {
  assert.equal(normalizeUrlPath("/pages/home?x=1"), "/pages/home?x=1");
});

test("a path starting with // is not treated as a host", { todo: "both normalisers turn //double//slash into /slash" }, () => {
  assert.equal(canonicalizePath("//double//slash"), "/double/slash");
  assert.equal(normalizeUrlPath("//double//slash"), "/double/slash");
});
