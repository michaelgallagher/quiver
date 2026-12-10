const test = require("node:test");
const assert = require("node:assert/strict");
const { canonicalizePath } = require("../src/crawler");
const { normalizeUrlPath } = require("../src/graph-builder");

// The two normalisers must agree: a page found statically and the same page
// found by the crawler should get the same id.

const AGREED = [
  ["/", "/"],
  ["/pages/home", "/pages/home"],
  ["/pages/home/", "/pages/home"],
  ["/pages/home#section", "/pages/home"],
  ["/events/123/participant", "/events/:id/participant"],
  ["/a/550e8400-e29b-41d4-a716-446655440000", "/a/:uuid"],
  ["/x/2024-01-01", "/x/:date"],
  ["/prescriptions/abc", "/prescriptions/abc"],
  ["/clinics/wtrl7jud", "/clinics/:id"],
  ["/items/bc724e9f/edit", "/items/:id/edit"],
  // Page names with a number aren't ids.
  ["/apply/question1", "/apply/question1"],
  ["/steps/step12", "/steps/step12"],
  ["/dose/10mg", "/dose/10mg"],
  ["/pages/home-p9", "/pages/home-p9"],
  ["/pages/home?x=1", "/pages/home?x=1"],
  ["/search?page=2&q=flu", "/search?page=2&q=flu"],
  ["//double//slash", "/double/slash"],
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

test("graph-builder still collapses template expressions in static links", () => {
  assert.equal(normalizeUrlPath("/items/{{ item.id }}"), "/items/:id");
  assert.equal(normalizeUrlPath("/items?id={{ item.id }}"), "/items?id=%3Aparam");
});
