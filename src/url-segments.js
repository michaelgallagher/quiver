/**
 * Rules shared by the two URL normalisers (canonicalizePath in crawler.js
 * and normalizeUrlPath in graph-builder.js), so a page found statically and
 * the same page found in a browser get the same id.
 */

/**
 * A path segment that looks like a generated id: 6–12 letters and digits,
 * with both. A word followed by a number (question1, step12) or a number
 * followed by a word (2fa-style, 10mg) is a page name, not an id.
 */
function looksLikeGeneratedId(segment) {
  if (!/^[a-z0-9]{6,12}$/i.test(segment)) return false;
  if (!/\d/.test(segment) || !/[a-z]/i.test(segment)) return false;
  if (/^[a-z]+\d+$/i.test(segment) || /^\d+[a-z]+$/i.test(segment)) return false;
  return true;
}

/** "//a//b" → "/a//b": a leading run of slashes is a path, not a host. */
function collapseLeadingSlashes(urlPath) {
  return String(urlPath).replace(/^\/{2,}/, "/");
}

module.exports = { looksLikeGeneratedId, collapseLeadingSlashes };
