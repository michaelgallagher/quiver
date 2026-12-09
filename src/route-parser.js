const fs = require("fs");
const path = require("path");

/**
 * Parse Express route files (routes.js, app.js) to find explicit
 * route handlers with redirects and renders.
 */
function parseRoutes(prototypePath) {
  const routes = [];

  // Parse app/routes.js
  const routesFile = path.join(prototypePath, "app", "routes.js");
  if (fs.existsSync(routesFile)) {
    routes.push(...parseRouteFile(routesFile));
  }

  // Route files split out under app/routes/ (loaded from app/routes.js
  // with require), which many prototypes use for each section.
  const routesDir = path.join(prototypePath, "app", "routes");
  for (const file of listJsFiles(routesDir)) {
    routes.push(...parseRouteFile(file));
  }

  // Parse app.js for inline route handlers
  const appFile = path.join(prototypePath, "app.js");
  if (fs.existsSync(appFile)) {
    routes.push(...parseRouteFile(appFile));
  }

  return routes;
}

// Every .js file under dir, sorted so the order doesn't depend on the disk.
function listJsFiles(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".js")) out.push(full);
  }
  return out.sort();
}

// The index of the } closing the block that starts at `start` (just after
// its {), skipping strings, template literals and comments. The end of the
// text if it's never closed.
function matchingBrace(text, start) {
  let depth = 1;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") { i = text.indexOf("\n", i); if (i < 0) break; continue; }
    if (c === "/" && text[i + 1] === "*") { i = text.indexOf("*/", i + 2); if (i < 0) break; i++; continue; }
    if (c === "'" || c === '"' || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return text.length;
}

// A redirect target as a page: the query string (?showErrors=yes, an error
// state or answers) is the same page, not another one.
function pagePath(target) {
  return target.split(/[?#]/)[0] || "/";
}

// A rendered template as the address it's shown at: "regions/index" is
// served at /regions.
function renderedPath(template) {
  const p = "/" + template.replace(/^\/+/, "").replace(/\.(html|njk)$/, "");
  return p.replace(/\/index$/, "") || "/";
}

/**
 * Parse a single JS file for Express route definitions
 */
function parseRouteFile(filePath) {
  const content = fs.readFileSync(filePath, "utf-8");
  const routes = [];

  // Match router.get/post/use and app.get/post/use patterns. The handler's
  // body runs to its matching closing brace, so nested callbacks such as
  // .find(function () { … }) don't end it early.
  const routeRegex =
    /(?:router|app)\.(get|post|use)\s*\(\s*['"`]([^'"`]+)['"`]\s*,\s*(?:\(req,\s*res(?:,\s*next)?\)\s*=>|function\s*\(req,\s*res(?:,\s*next)?\))\s*\{/gm;

  let match;
  while ((match = routeRegex.exec(content)) !== null) {
    const method = match[1].toUpperCase();
    const routePath = match[2];
    const bodyStart = match.index + match[0].length;
    const bodyEnd = matchingBrace(content, bodyStart);
    const body = content.slice(bodyStart, bodyEnd);

    const route = {
      method,
      path: routePath,
      redirects: [],
      renders: [],
    };

    // Find res.redirect() calls
    const redirectRegex = /res\.redirect\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
    let redirectMatch;
    while ((redirectMatch = redirectRegex.exec(body)) !== null) {
      route.redirects.push(pagePath(redirectMatch[1]));
    }

    // Find res.render() calls
    const renderRegex = /res\.render\s*\(\s*['"`]([^'"`]+)['"`]/g;
    let renderMatch;
    while ((renderMatch = renderRegex.exec(body)) !== null) {
      route.renders.push(renderedPath(renderMatch[1]));
    }

    // Find dynamic redirects using urlFormat or template literals
    const dynamicRedirectRegex =
      /res\.redirect\s*\(\s*(?:urlFormat\s*\(\s*\{[\s\S]*?pathname:\s*[`'"]([^`'"]*)[`'"])/g;
    let dynMatch;
    while ((dynMatch = dynamicRedirectRegex.exec(body)) !== null) {
      if (dynMatch[1]) route.redirects.push(pagePath(dynMatch[1]));
    }

    // res.redirect(someVariable): the paths assigned to that variable in
    // the handler (redirectPath = "/next"), a common way to branch.
    const varRedirectRegex = /res\.redirect\s*\(\s*([A-Za-z_$][\w$]*)\s*\)/g;
    let varMatch;
    while ((varMatch = varRedirectRegex.exec(body)) !== null) {
      const assignRegex = new RegExp(
        `\\b${varMatch[1].replace(/\$/g, "\\$")}\\s*=\\s*['"\`](\\/[^'"\`$]*)['"\`]`, "g");
      let assign;
      while ((assign = assignRegex.exec(body)) !== null) {
        const target = pagePath(assign[1]);
        if (!route.redirects.includes(target)) route.redirects.push(target);
      }
    }

    // Kept even with no redirect or render found: a GET handler still means
    // there's a page at that path (src/graph-builder.js relies on this).
    routes.push(route);
  }

  // Also look for the catch-all POST→GET redirect pattern
  const catchAllPost = content.match(
    /app\.post\s*\(\s*\/\^\\\/\(\[.*?\]\+\)\$\/.*?res\.redirect/s,
  );
  if (catchAllPost) {
    routes.push({
      method: "POST",
      path: "/*",
      isCatchAll: true,
      redirects: ["SAME_PATH_AS_GET"],
      renders: [],
    });
  }

  return routes;
}

module.exports = { parseRoutes };
