/**
 * Idempotently injects quiver launch-args route-handler code into
 * a SwiftUI prototype for the simctl-based screenshot pipeline.
 *
 * Requires the prototype to use iOS 16+ NavigationStack(path:) with a typed
 * navigationDestination(for:) modifier. Call detectNavigationStackPattern()
 * first to gate — if it returns false, fall back to the XCUITest path.
 *
 * Inject targets:
 *  1. App entry point (@main struct) — skip splash/loading animation
 *  2. NavigationHost (owns NavigationStack(path:)) — .task dispatcher,
 *     .navigationDestination(for: String.self), quiverSubDestination() helper
 *  3. Parent views with sheet/fullScreenCover children — .task to open modals
 *
 * All injections are idempotent (guarded by a sentinel comment) and are
 * reverted by calling the cleanup function returned by injectQuiverRouteHandler.
 */

const fs = require("fs");
const path = require("path");
const { globSync } = require("glob");
const { braceMatchedBody, delegatedHelperBody } = require("./swift-nav-utils");

// Test targets to leave out when looking for a view's source: folders such as
// AppTests/ and AppUITests/. Not a folder named just Tests/, which in a
// prototype is usually a feature area (test results), not a test target.
const SWIFT_SOURCE_IGNORE = ["**/?*Tests/**", "**/Pods/**"];

const SENTINEL = "// [quiver-injected]";

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Detect whether the prototype uses the iOS 16+ NavigationStack(path:) pattern
 * that the launch-args injector supports. Call before injecting.
 *
 * @param {string} prototypePath
 * @returns {boolean}
 */
function detectNavigationStackPattern(prototypePath) {
  const swiftFiles = globSync("**/*.swift", {
    cwd: prototypePath,
    absolute: true,
    ignore: SWIFT_SOURCE_IGNORE,
  });

  for (const f of swiftFiles) {
    const content = fs.readFileSync(f, "utf-8");
    if (
      content.includes("NavigationStack(path:") ||
      content.includes("NavigationStack(path :")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Inject the flow-map route-handler code into the prototype.
 *
 * @param {object} graph - { nodes, edges } from swift-graph-builder
 * @param {string} prototypePath
 * @param {object[]} parsedViews - array of parsed view objects from swift-parser
 * @returns {{ cleanup: function, routePlan: object }} cleanup restores files;
 *   routePlan is the set of routes the runner should loop over.
 */
function injectQuiverRouteHandler(graph, prototypePath, parsedViews) {
  const backups = []; // { filePath, original }

  // Keep only the first copy of each file: a later injection into a file
  // that's already been changed must not overwrite the original on cleanup.
  function backup(filePath, content) {
    if (backups.some((b) => b.filePath === filePath)) return;
    backups.push({ filePath, original: content });
  }

  // Build a map of viewName → parsed view data for fast lookup
  const viewMap = new Map(parsedViews.map((v) => [v.viewName, v]));

  // 1. Find the NavigationHost file
  const hostInfo = findNavigationHost(prototypePath);
  if (!hostInfo) {
    throw new Error(
      "Could not find a NavigationStack(path:) host view. " +
        "Ensure the prototype uses iOS 16+ path-based navigation.",
    );
  }
  const { filePath: hostFile, enumType } = hostInfo;
  const hostContent = fs.readFileSync(hostFile, "utf-8");

  // 2. Parse enum-case → view-name mapping from the existing navigationDestination switch
  const caseMap = parseCaseMap(hostContent, enumType, prototypePath);

  // 3. Build the full route plan from the graph
  // Extract the host view name so buildRoutePlan can add the root "home" route
  const hostViewNameMatch = hostContent.match(/\bstruct\s+(\w+)\s*:\s*(?:some\s+)?View\b/);
  const hostViewName = hostViewNameMatch ? hostViewNameMatch[1] : null;
  const routePlan = buildRoutePlan(graph, caseMap, parsedViews, prototypePath, hostViewName);

  // 4. Inject NavigationHost
  if (!hostContent.includes(SENTINEL)) {
    const injected = injectIntoNavigationHost(hostContent, routePlan, enumType, parsedViews, prototypePath);
    backup(hostFile, hostContent);
    fs.writeFileSync(hostFile, injected, "utf-8");
  }

  // 5. Inject App.swift splash-skip
  const appInfo = injectAppSplashSkip(prototypePath, backup);
  void appInfo; // may be null if no splash pattern found

  // 6. Inject parent-view sheet/cover triggers
  injectSheetTriggers(graph, viewMap, prototypePath, routePlan, backup);

  // 7. Inject into sub-NavigationStack hosts (sheet children that own NavigationStack(path:))
  for (const [subHostViewName, subHost] of routePlan.subNavigationHosts) {
    const parsedView = viewMap.get(subHostViewName);
    if (!parsedView || !parsedView.filePath) continue;
    const filePath = parsedView.filePath;
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, "utf-8");
    if (content.includes(SENTINEL)) continue;
    const injected = injectIntoSubNavigationHost(content, subHost, parsedViews, prototypePath);
    backup(filePath, content);
    fs.writeFileSync(filePath, injected, "utf-8");
  }

  // 8. Drive NavigationLink chains inside sheets and covers whose content is
  // a plain NavigationStack (plan Phase 4.4, docs/plans/deep-flow-capture.md).
  injectDeepFlowHosts(routePlan, backup);

  function cleanup() {
    for (const { filePath, original } of backups) {
      try {
        fs.writeFileSync(filePath, original, "utf-8");
      } catch (err) {
        console.warn(`   ⚠️  Could not restore ${filePath}: ${err.message}`);
      }
    }
  }

  return { cleanup, routePlan };
}

// ---------------------------------------------------------------------------
// Route plan
// ---------------------------------------------------------------------------

/**
 * Build the set of routes we'll capture, derived from the graph.
 *
 * Returns an object:
 *   routePlan.level1Routes  — [{ routeKey, viewName, caseExpr }]
 *   routePlan.pushRoutes    — [{ routeKey, viewName }]
 *   routePlan.allRoutes     — [{ route, nodeId }]
 *   routePlan.sheetRoutes   — [{ route, parentViewName, stateVar, nodeId }]
 *   routePlan.pushableViews — Set<string>
 *   routePlan.subNavigationHosts — Map<viewName, { viewName, pushRoutes, pushableViews }>
 *     Sub-NavigationStack hosts: sheet children that own their own NavigationStack(path:).
 *     Their push-reachable children get compound routes and dedicated injection.
 *   routePlan.deepFlowHosts — [{ parentViewName, parentFile, rootViewName, steps }]
 *     Sheets and covers whose content is a plain NavigationStack { Root(...) }
 *     with a NavigationLink chain from Root. Each step is { viewName, route,
 *     initCall }; see planDeepFlow.
 */
function buildRoutePlan(graph, caseMap, parsedViews, prototypePath, hostViewName) {
  // Build adjacency: source → [{ target, edgeType }]
  const adj = new Map();
  for (const edge of graph.edges) {
    if (!adj.has(edge.source)) adj.set(edge.source, []);
    adj.get(edge.source).push({ target: edge.target, type: edge.type });
  }

  const level1Routes = [];
  const pushRoutes = [];
  const allRoutes = [];
  const sheetRoutes = [];
  const subNavigationHosts = new Map();
  const deepFlowHosts = [];

  // BFS: for each level-1 node, collect its push-reachable descendants
  for (const [routeKey, viewName] of caseMap) {
    const l1Node = graph.nodes.find((n) => n.id === viewName || n.label === viewName);
    if (!l1Node) continue;

    const caseExpr = `.${routeKey}`;
    level1Routes.push({ routeKey, viewName, caseExpr });
    allRoutes.push({ route: routeKey, nodeId: l1Node.id });

    // BFS from level-1 node for push-navigation descendants
    const visited = new Set([l1Node.id]);
    const queue = [{ nodeId: l1Node.id, prefix: routeKey }];

    while (queue.length > 0) {
      const { nodeId, prefix } = queue.shift();
      for (const { target, type } of adj.get(nodeId) || []) {
        if (visited.has(target)) continue;
        visited.add(target);

        const targetNode = graph.nodes.find((n) => n.id === target);
        if (!targetNode) continue;

        if (type === "link") {
          // Push navigation — can address via String path. Skip views we
          // can't construct: the helper has no case for them, so the push
          // would land on EmptyView and be captured as a blank screen.
          if (hasRequiredInitParams(targetNode.id, parsedViews, prototypePath) &&
              !synthesizeSwiftValue(targetNode.id, prototypePath)) continue;
          const routeKey2 = targetNode.id;
          const fullRoute = `${prefix}/${routeKey2}`;
          pushRoutes.push({ routeKey: routeKey2, viewName: targetNode.id });
          allRoutes.push({ route: fullRoute, nodeId: targetNode.id });
          queue.push({ nodeId: target, prefix: fullRoute });
        } else if (type === "sheet" || type === "full-screen") {
          // Sheet/cover — triggered by parent view's .task, not path push
          const parentViewName = nodeId;
          const fullRoute = `${prefix}/${targetNode.id}`;
          sheetRoutes.push({
            route: fullRoute,
            parentViewName,
            stateVar: null, // resolved later by injectSheetTriggers
            nodeId: targetNode.id,
          });
          allRoutes.push({ route: fullRoute, nodeId: targetNode.id });

          // A sheet whose content is a plain NavigationStack { Child(...) }:
          // drive the child's NavigationLink chain with an injected path.
          if (!subNavigationHosts.has(targetNode.id) &&
              !deepFlowHosts.some((h) => h.parentViewName === parentViewName && h.rootViewName === targetNode.id) &&
              !viewOwnsNavigationStack(targetNode.id, parsedViews, prototypePath)) {
            const deep = planDeepFlow(parentViewName, targetNode.id, fullRoute, adj, parsedViews, prototypePath);
            if (deep) {
              deepFlowHosts.push(deep);
              for (const step of deep.steps) allRoutes.push({ route: step.route, nodeId: step.viewName });
            }
          }

          // If the sheet child owns its own NavigationStack, BFS its push children
          // to generate compound routes (e.g. profile/ProfileSwitcherView/AddCareProfileView).
          if (!subNavigationHosts.has(targetNode.id) &&
              viewOwnsNavigationStack(targetNode.id, parsedViews, prototypePath)) {
            const subPushRoutes = [];
            const subVisited = new Set([targetNode.id]);
            const subQueue = [{ nodeId: targetNode.id, prefix: fullRoute }];

            while (subQueue.length > 0) {
              const { nodeId: subNodeId, prefix: subPrefix } = subQueue.shift();
              for (const { target: subTarget, type: subType } of adj.get(subNodeId) || []) {
                if (subVisited.has(subTarget)) continue;
                subVisited.add(subTarget);
                if (subType !== "link") continue;

                const subTargetNode = graph.nodes.find((n) => n.id === subTarget);
                if (!subTargetNode) continue;

                // Skip views we can't instantiate — but try synthesis first before giving up
                if (hasRequiredInitParams(subTargetNode.id, parsedViews, prototypePath) &&
                    !synthesizeSwiftValue(subTargetNode.id, prototypePath)) continue;

                const subFullRoute = `${subPrefix}/${subTargetNode.id}`;
                subPushRoutes.push({ routeKey: subTargetNode.id, viewName: subTargetNode.id });
                allRoutes.push({ route: subFullRoute, nodeId: subTargetNode.id });
                subQueue.push({ nodeId: subTarget, prefix: subFullRoute });
              }
            }

            if (subPushRoutes.length > 0) {
              subNavigationHosts.set(targetNode.id, {
                viewName: targetNode.id,
                pushRoutes: subPushRoutes,
                pushableViews: new Set(subPushRoutes.map((r) => r.viewName)),
              });
            }
          }
        }
      }
    }
  }

  // The NavigationHost (e.g. HomeView) is never a NavigationDestination case —
  // add it as a "home" route so we capture the root screen.
  if (hostViewName) {
    const hostNode = graph.nodes.find((n) => n.id === hostViewName);
    if (hostNode) {
      allRoutes.push({ route: "home", nodeId: hostNode.id });
    }
  }

  // Deduplicate pushRoutes by viewName
  const seenPush = new Set();
  const dedupedPushRoutes = pushRoutes.filter(({ viewName }) => {
    if (seenPush.has(viewName)) return false;
    seenPush.add(viewName);
    return true;
  });

  const pushableViews = new Set(dedupedPushRoutes.map((r) => r.viewName));

  return { level1Routes, pushRoutes: dedupedPushRoutes, allRoutes, sheetRoutes, pushableViews, subNavigationHosts, deepFlowHosts };
}

/**
 * Return true if the named view owns a NavigationStack(path:) in its file.
 */
function viewOwnsNavigationStack(viewName, parsedViews, prototypePath) {
  if (!parsedViews || !prototypePath) return false;
  const view = parsedViews && parsedViews.find((v) => v.viewName === viewName);
  let filePath = view && view.filePath;
  if (!filePath) {
    const candidates = globSync(`**/${viewName}.swift`, {
      cwd: prototypePath, absolute: true, ignore: SWIFT_SOURCE_IGNORE,
    });
    filePath = candidates[0] || null;
  }
  if (!filePath) return false;
  try {
    const content = fs.readFileSync(filePath, "utf-8");
    return content.includes("NavigationStack(path:");
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// NavigationHost injection
// ---------------------------------------------------------------------------

/**
 * Find the Swift file that contains NavigationStack(path: $...) — the NavigationHost.
 * Returns { filePath, enumType } or null.
 */
function findNavigationHost(prototypePath) {
  const swiftFiles = globSync("**/*.swift", {
    cwd: prototypePath,
    absolute: true,
    ignore: SWIFT_SOURCE_IGNORE,
  });

  for (const filePath of swiftFiles) {
    const content = fs.readFileSync(filePath, "utf-8");
    if (!content.includes("NavigationStack(path:") && !content.includes("NavigationStack(path :")) {
      continue;
    }
    // Extract the enum type from: navigationDestination(for: <Type>.self)
    const enumMatch = content.match(/\.navigationDestination\(for:\s*([A-Z][A-Za-z0-9_]+)\.self/);
    if (!enumMatch) continue;
    return { filePath, enumType: enumMatch[1] };
  }
  return null;
}

/**
 * Parse the existing navigationDestination switch in the NavigationHost to build
 * a Map of routeKey → viewName.
 *
 * Looks for patterns like:
 *   case .messages: MessagesView()
 *   case .profile: ProfileView()
 */
function parseCaseMap(hostContent, enumType, prototypePath) {
  const caseMap = new Map();

  // Strategy 1: an inline switch inside the navigationDestination closure, e.g.
  //   .navigationDestination(for: Foo.self) { d in switch d { case .a: AView() … } }
  const ndPattern = new RegExp(
    `\\.navigationDestination\\(for:\\s*${enumType}\\.self[^{]*\\{[^{]*switch[^{]*\\{([\\s\\S]*?)\\}\\s*\\}\\s*\\}`,
    "m",
  );
  const ndMatch = hostContent.match(ndPattern);
  if (ndMatch) collectCaseViews(ndMatch[1], caseMap);
  if (caseMap.size > 0) return caseMap;

  // Strategy 2: the closure delegates to a @ViewBuilder helper rather than
  // switching inline, e.g.
  //   .navigationDestination(for: Foo.self) { d in destinationView(for: d) }
  //   @ViewBuilder func destinationView(for d: Foo) -> some View { switch d { … } }
  // Follow the indirection and parse the helper's switch. Without this the route
  // plan is empty and only the root screen gets captured.
  const helperBody = findDelegatedDestinationBody(hostContent, enumType);
  if (helperBody) collectCaseViews(helperBody, caseMap);

  return caseMap;
}

/**
 * Collect `case .x: ViewName(` mappings from a switch body into caseMap
 * (routeKey → viewName). Handles the case body being on the same or next line.
 */
function collectCaseViews(switchBody, caseMap) {
  // Comment lines may sit between the case and its view:
  //   case .profile:
  //       // Opened from the profile bar, so it closes rather than goes back.
  //       ProfileView()
  const casePattern = /case\s+\.([a-z][A-Za-z0-9_]*):\s*(?:\/\/[^\n]*\n\s*)*([A-Z][A-Za-z0-9_]+)\s*\(/g;
  let m;
  while ((m = casePattern.exec(switchBody)) !== null) {
    caseMap.set(m[1], m[2]);
  }
}

/**
 * When the navigationDestination closure delegates to a helper function instead
 * of switching inline, return that helper's body. Finds the first function call
 * in the closure, then locates `func <name>(…) { … }` in the same file and
 * returns its brace-matched body. Returns null if no delegation is found.
 */
function findDelegatedDestinationBody(hostContent, enumType) {
  const ndStart = hostContent.search(
    new RegExp(`\\.navigationDestination\\(for:\\s*${enumType}\\.self`),
  );
  if (ndStart === -1) return null;

  // The closure body, e.g. "destination in destinationView(for: destination)".
  const closure = braceMatchedBody(hostContent, ndStart);
  if (!closure) return null;
  return delegatedHelperBody(closure, hostContent);
}

/**
 * Inject the flow-map code into the NavigationHost file content.
 *
 * Three insertions:
 *  A. Inside the NavigationStack content (after existing navigationDestination(for: EnumType.self)):
 *     .navigationDestination(for: String.self) { ... }
 *
 *  B. Outside the NavigationStack (as a .task on the List/root, or after closing brace):
 *     .task { ... route dispatcher ... }
 *
 *  C. Bottom of struct: quiverSubDestination() @ViewBuilder helper
 */
function injectIntoNavigationHost(content, routePlan, enumType, parsedViews, prototypePath) {
  const { level1Routes, pushRoutes, pushableViews } = routePlan;

  // -- A: .navigationDestination(for: String.self) --
  // Insert it after the existing .navigationDestination(for: EnumType.self) { ... } block
  const ndEnumPattern = new RegExp(
    `(\\.navigationDestination\\(for:\\s*${enumType}\\.self[^{]*\\{[\\s\\S]*?^\\s*\\})`,
    "m",
  );
  // The block ends at the closing } of the closure — we need to find it with brace-counting
  const ndStringHandler = `\n            .navigationDestination(for: String.self) { viewName in\n                ${SENTINEL}\n                quiverSubDestination(viewName)\n            }`;

  let result = content;

  // Find the navigationDestination(for: EnumType.self) block and insert after it
  const insertAfterEnum = insertAfterNavigationDestination(content, enumType, ndStringHandler);
  if (insertAfterEnum) {
    result = insertAfterEnum;
  }

  // -- B: .task dispatcher --
  // Insert as a modifier on the NavigationStack (after its closing brace + .id() if present)
  const taskCode = generateTaskCode(level1Routes, pushableViews, enumType);
  result = insertTaskAfterNavigationStack(result, taskCode);

  // -- C: quiverSubDestination helper --
  // Insert into the struct that actually hosts the NavigationStack — not merely
  // the last struct in the file. Host files commonly define sub-views or
  // extensions *after* the host struct, and a helper placed there is a method of
  // the wrong type, unreachable from the navigationDestination closure
  // ("cannot find 'quiverSubDestination' in scope").
  const helperCode = generateHelperFunction(pushRoutes, parsedViews, prototypePath);
  const hostStructName = findEnclosingStructName(result, result.search(/NavigationStack\(path:/));
  result = hostStructName
    ? insertHelperIntoNamedStruct(result, hostStructName, helperCode)
    : insertHelperAtStructBottom(result, helperCode);

  // -- D: QuiverRoute, which every injected task reads the route from --
  if (!result.includes(ROUTE_SENTINEL)) result = result.replace(/\s*$/, "\n") + QUIVER_ROUTE_STATE;

  return result;
}

/**
 * Return the name of the `struct` whose body contains `pos`, or null. Picks the
 * innermost enclosing struct by brace-matching each declaration's range.
 */
function findEnclosingStructName(content, pos) {
  if (pos < 0) return null;
  const declRe = /\bstruct\s+([A-Za-z_]\w*)/g;
  let name = null;
  let m;
  while ((m = declRe.exec(content)) !== null) {
    // Find this declaration's opening brace.
    let open = m.index + m[0].length;
    while (open < content.length && content[open] !== "{" && content[open] !== "}") open++;
    if (content[open] !== "{") continue;
    if (open >= pos) break; // declaration opens after pos — it can't enclose it
    // Brace-match to this struct's closing brace.
    let depth = 0;
    let end = open;
    while (end < content.length) {
      if (content[end] === "{") depth++;
      else if (content[end] === "}") {
        depth--;
        if (depth === 0) break;
      }
      end++;
    }
    if (open < pos && end > pos) name = m[1]; // encloses pos; keep the innermost
  }
  return name;
}

function insertAfterNavigationDestination(content, enumType, insertion) {
  // Find the start of .navigationDestination(for: EnumType.self)
  const startPattern = new RegExp(
    `\\.navigationDestination\\(for:\\s*${enumType}\\.self`,
  );
  const startMatch = startPattern.exec(content);
  if (!startMatch) return null;

  // Count braces from the opening { of the trailing closure
  let pos = startMatch.index + startMatch[0].length;
  // Skip to the first {
  while (pos < content.length && content[pos] !== "{") pos++;
  if (pos >= content.length) return null;

  // Count balanced braces to find the closing } of the closure
  let depth = 0;
  let end = pos;
  while (end < content.length) {
    if (content[end] === "{") depth++;
    else if (content[end] === "}") {
      depth--;
      if (depth === 0) { end++; break; }
    }
    end++;
  }

  // Check if String handler already injected
  if (content.slice(startMatch.index, end + 200).includes("for: String.self")) return null;

  return content.slice(0, end) + insertion + content.slice(end);
}

function insertTaskAfterNavigationStack(content, taskCode) {
  // Don't re-inject if already present (check for something specific to the task,
  // not the general SENTINEL which may already be written by the String handler)
  if (content.includes("navigationPath.append(level1)")) return content;

  // Find the NavigationStack's closing brace by brace-counting from "NavigationStack(path:"
  const nsStart = content.search(/NavigationStack\(path:/);
  if (nsStart === -1) return content;

  // Find the opening { of the NavigationStack content
  let pos = nsStart + "NavigationStack(path:".length;
  while (pos < content.length && content[pos] !== "{") pos++;
  if (pos >= content.length) return content;

  // Count braces to find closing }
  let depth = 0;
  let end = pos;
  while (end < content.length) {
    if (content[end] === "{") depth++;
    else if (content[end] === "}") {
      depth--;
      if (depth === 0) { end++; break; }
    }
    end++;
  }

  // Skip past .id(...) if present
  const afterNs = content.slice(end);
  const idMatch = afterNs.match(/^(\s*\.id\([^)]+\))/);
  if (idMatch) end += idMatch[1].length;

  return content.slice(0, end) + "\n" + taskCode + content.slice(end);
}

function insertHelperAtStructBottom(content, helperCode) {
  // We need to insert INSIDE the struct, before its closing }.
  // The struct closing } is the last \n} before the first \n#Preview (or end of file).
  const previewIdx = content.search(/\n#Preview/);
  const searchBefore = previewIdx !== -1 ? previewIdx : content.length;

  // Find the last \n} before searchBefore — this is the struct closing brace
  const structCloseIdx = content.lastIndexOf("\n}", searchBefore);
  if (structCloseIdx !== -1) {
    return (
      content.slice(0, structCloseIdx) +
      "\n\n" +
      helperCode +
      "\n" +
      content.slice(structCloseIdx)
    );
  }
  return content + "\n" + helperCode;
}

// ---------------------------------------------------------------------------
// Code generators
// ---------------------------------------------------------------------------

function generateTaskCode(level1Routes, pushableViews, enumType) {
  const cases = level1Routes
    .map(
      ({ routeKey, caseExpr }) =>
        `            case "${routeKey}": level1 = ${caseExpr}`,
    )
    .join("\n");

  const pushableArray = [...pushableViews]
    .map((v) => `                "${v}"`)
    .join(",\n");

  return `        .task {
            ${SENTINEL}
            // quiver: navigate to the route, or each route in turn (QuiverRoute).
            @MainActor func quiverNavigate(_ route: String) {
                let segments = route.split(separator: "/").map(String.init)
                let level1: ${enumType}?
                switch segments.first ?? "" {
${cases.replace(/^ {12}/gm, "                ")}
                default: level1 = nil
                }
                // Nothing to push (the home route): the screen is already showing.
                guard let level1 else { ${READY_SIGNAL}; return }
                let pushableViews: Set<String> = [
${pushableArray.replace(/^ {16}/gm, "                    ")}
                ]
                navigationPath = NavigationPath()
                navigationPath.append(level1)
                var pushed = 1
                for segment in segments.dropFirst() {
                    guard pushableViews.contains(segment) else { break }
                    navigationPath.append(segment)
                    pushed += 1
                }
                // Every segment pushed: this was the route's last step. Otherwise
                // a sheet trigger or sub-host further down signals instead.
                if pushed == segments.count { ${READY_SIGNAL} }
            }
            if QuiverRoute.isBatch {
                await QuiverRoute.runBatch(navigate: quiverNavigate)
            } else if let route = QuiverRoute.current {
                quiverNavigate(route)
            }
        }`;
}

function generateHelperFunction(pushRoutes, parsedViews, prototypePath) {
  const cases = pushRoutes
    .flatMap(({ viewName }) => {
      if (!hasRequiredInitParams(viewName, parsedViews, prototypePath)) {
        return [`        case "${viewName}": ${viewName}()`];
      }
      const initCall = synthesizeSwiftValue(viewName, prototypePath);
      return initCall ? [`        case "${viewName}": ${initCall}`] : [];
    })
    .join("\n");

  return `    // quiver: resolve String navigation path segments to views.
    ${SENTINEL}
    @ViewBuilder
    private func quiverSubDestination(_ viewName: String) -> some View {
        switch viewName {
${cases}
        default: EmptyView()
        }
    }`;
}

/**
 * Return true if the SwiftUI view struct has required stored properties
 * (i.e. cannot be instantiated with just `ViewName()`).
 * Heuristic: looks for `let name: Type` or `var name: Type` without a default
 * value and without a property wrapper, before `var body`.
 *
 * Checks parsedViews first (fast path), then falls back to scanning all Swift
 * files in the prototype directory (for views not picked up by the parser
 * because they have no navigation patterns).
 */
function hasRequiredInitParams(viewName, parsedViews, prototypePath) {
  if (!prototypePath) return false;

  // The memberwise init's parameters, read from the view's own struct, in
  // whichever file defines it. Null when that can't be told (an own init),
  // which falls back to the line scan below.
  const params = viewRequiredParams(viewName, parsedViews, prototypePath);
  if (params) return params.length > 0;

  // Resolve the file path: parsedViews fast path, then glob fallback
  let filePath = null;
  const view = parsedViews && parsedViews.find((v) => v.viewName === viewName);
  if (view && view.filePath) {
    filePath = view.filePath;
  } else {
    // Fall back: find the file that defines this struct
    const candidates = globSync(`**/${viewName}.swift`, {
      cwd: prototypePath,
      absolute: true,
      ignore: SWIFT_SOURCE_IGNORE,
    });
    if (candidates.length > 0) filePath = candidates[0];
  }

  if (!filePath) return false;

  try {
    const content = fs.readFileSync(filePath, "utf-8");
    // Isolate the struct's body up to `var body`
    const bodyStart = content.search(/\bvar\s+body\b/);
    if (bodyStart === -1) return false;
    const beforeBody = content.slice(0, bodyStart);

    const lines = beforeBody.split("\n");
    for (const line of lines) {
      const t = line.trim();
      if (/^(?:let|var)\s+\w+\s*:/.test(t) && !t.includes("=") && !t.startsWith("@")) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// App.swift splash-skip injection
// ---------------------------------------------------------------------------

/**
 * Find the @main App struct and inject a splash-skip when -quiverRoute is present.
 * Targets the common pattern of an @State showSplash / isLoading bool.
 *
 * Returns true if injected, false if no matching pattern found (non-fatal).
 */
function injectAppSplashSkip(prototypePath, backup) {
  const swiftFiles = globSync("**/*.swift", {
    cwd: prototypePath,
    absolute: true,
    ignore: SWIFT_SOURCE_IGNORE,
  });

  for (const filePath of swiftFiles) {
    const content = fs.readFileSync(filePath, "utf-8");
    if (!content.includes("@main")) continue;
    if (content.includes(SENTINEL)) continue; // already injected

    // Look for a common splash State pattern — with or without explicit `: Bool` annotation.
    // Matches: @State private var showSplash: Bool  or  @State private var showSplash = true
    const splashVarMatch = content.match(
      /@State\s+(?:private\s+)?var\s+(show(?:Splash|Loading|Launch)|isLoading|isSplashVisible)\s*(?::\s*Bool|=\s*true\b)/,
    );
    if (!splashVarMatch) continue;

    const varName = splashVarMatch[1];

    // The skip itself: when launched with -quiverRoute, start past the splash.
    const skipLine = `if ProcessInfo.processInfo.arguments.contains("-quiverRoute") || ProcessInfo.processInfo.arguments.contains("-quiverBatch") { self._${varName} = State(initialValue: false) }`;

    // Anchor on `var body` — both injection strategies place code before it.
    const bodyIdx = content.search(/\n\s{4}var body\s*:/);
    if (bodyIdx === -1) continue;

    // If the App struct already declares its own init(), inject the skip into
    // it. Adding a second init() would be an `invalid redeclaration of 'init()'`
    // build error. Match an init() in the struct body before `var body`.
    const existingInit = /\n(\s*)init\s*\(\s*\)\s*(?:async\s*)?(?:throws\s*)?\{/.exec(
      content.slice(0, bodyIdx),
    );

    let injected;
    if (existingInit) {
      const afterBrace = existingInit.index + existingInit[0].length;
      const indent = existingInit[1] + "    ";
      injected =
        content.slice(0, afterBrace) +
        `\n${indent}${SENTINEL}` +
        `\n${indent}// quiver: skip splash/animation when launched with -quiverRoute.` +
        `\n${indent}${skipLine}` +
        content.slice(afterBrace);
    } else {
      // No existing init() — add one before `var body`.
      const initInjection = `
    ${SENTINEL}
    init() {
        // quiver: skip splash/animation when launched with -quiverRoute.
        ${skipLine}
    }
`;
      injected = content.slice(0, bodyIdx) + "\n" + initInjection + content.slice(bodyIdx);
    }
    backup(filePath, content);
    fs.writeFileSync(filePath, injected, "utf-8");
    return { filePath, varName };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Sheet/cover trigger injection
// ---------------------------------------------------------------------------

/**
 * For each sheet/fullScreenCover route in the plan, find the parent view file
 * and inject a .task that reads the launch arg and sets the controlling @State var.
 */
function injectSheetTriggers(graph, viewMap, prototypePath, routePlan, backup) {
  // Group sheet routes by parentViewName
  const byParent = new Map();
  for (const sr of routePlan.sheetRoutes) {
    if (!byParent.has(sr.parentViewName)) byParent.set(sr.parentViewName, []);
    byParent.get(sr.parentViewName).push(sr);
  }

  // Sheet routes that got a working trigger. The rest are dropped at the end:
  // launched, they'd show the parent, saved under the sheet's name.
  const opened = new Set();

  for (const [parentViewName, sheetRoutes] of byParent) {
    const parsedView = viewMap.get(parentViewName);
    if (!parsedView || !parsedView.filePath) continue;

    const filePath = parsedView.filePath;
    if (!fs.existsSync(filePath)) continue;

    const content = fs.readFileSync(filePath, "utf-8");
    if (content.includes(SENTINEL)) continue;

    // For each sheet route, find the @State var that controls it
    const triggers = resolveSheetStateVars(content, sheetRoutes);
    if (triggers.length === 0) continue;

    // Synthesize default values for item:-bound triggers
    for (const trigger of triggers) {
      if (trigger.kind === "item") {
        trigger.synthesizedValue = synthesizeSwiftValue(trigger.itemType, prototypePath);
        if (trigger.synthesizedValue === null) {
          console.warn(`   ⚠️  Could not synthesize ${trigger.itemType} for ${trigger.stateVar} in ${parentViewName} — sheet screenshot skipped`);
        }
      }
    }

    const taskCode = generateSheetTriggerTask(parentViewName, triggers);
    if (!taskCode) continue;

    // Insert before the first .alert( or .sheet( or end-of-body
    const injected = insertSheetTriggerTask(content, taskCode, parentViewName);
    backup(filePath, content);
    fs.writeFileSync(filePath, injected, "utf-8");
    for (const t of triggers) {
      if (t.kind === "bool" || t.synthesizedValue !== null) opened.add(t.routeFull);
    }
  }

  dropUnopenedSheetRoutes(routePlan, opened);
}

// Remove sheet routes with no trigger, and every route under them, from the
// plan. Their screens are then reported as having no route.
function dropUnopenedSheetRoutes(routePlan, opened) {
  const dropped = routePlan.sheetRoutes.filter((r) => !opened.has(r.route)).map((r) => r.route);
  if (dropped.length === 0) return;
  const under = (route) => dropped.some((d) => route === d || route.startsWith(d + "/"));
  routePlan.allRoutes = routePlan.allRoutes.filter((r) => !under(r.route));
  routePlan.sheetRoutes = routePlan.sheetRoutes.filter((r) => opened.has(r.route));
  if (routePlan.deepFlowHosts) {
    for (const h of routePlan.deepFlowHosts) h.steps = h.steps.filter((st) => !under(st.route));
  }
  console.log(`   ${dropped.length} sheet route(s) left out: no way found to open them (${dropped.join(", ")})`);
}

/**
 * For each sheet route, find the @State var that controls it.
 * Handles both isPresented: (Bool) and item: (Optional<T>) bindings.
 * Returns triggers with kind: "bool" | "item". Item triggers also carry itemType.
 */
function resolveSheetStateVars(content, sheetRoutes) {
  const triggers = [];

  // The rest of the .sheet( call from matchEnd: its arguments and its
  // trailing closure. Not just the first closure, which may be onDismiss:
  //   .sheet(isPresented: $x, onDismiss: { save() }) { SettingsView() }
  function extractClosureBody(content, matchEnd) {
    const open = content.lastIndexOf("(", matchEnd);
    const close = open < 0 ? -1 : closingBracket(content, open);
    if (close < 0) return null;
    const rest = content.slice(close + 1);
    const skip = rest.search(/\S/);
    if (skip === -1 || rest[skip] !== "{") return content.slice(open, close + 1);
    const tStart = close + 1 + skip;
    const tEnd = closingBracket(content, tStart);
    if (tEnd < 0) return null;
    return content.slice(open, tEnd + 1);
  }

  // Pass 1: isPresented: $boolVar
  const isPresentedPattern =
    /\.(sheet|fullScreenCover)\(\s*isPresented\s*:\s*\$([A-Za-z_][A-Za-z0-9_]*)/g;
  let m;
  while ((m = isPresentedPattern.exec(content)) !== null) {
    const stateVar = m[2];
    const closureBody = extractClosureBody(content, m.index + m[0].length);
    if (!closureBody) continue;
    for (const sr of sheetRoutes) {
      if (closureBody.includes(sr.nodeId)) {
        const segments = sr.route.split("/");
        triggers.push({
          kind: "bool",
          stateVar,
          routeSegment: segments[segments.length - 1],
          routeFull: sr.route,
          parentViewName: sr.parentViewName,
        });
      }
    }
  }

  // Pass 2: item: $itemVar — extract the binding type from the @State declaration
  const itemPattern =
    /\.(sheet|fullScreenCover)\(\s*item\s*:\s*\$([A-Za-z_][A-Za-z0-9_]*)/g;
  while ((m = itemPattern.exec(content)) !== null) {
    const stateVar = m[2];
    const closureBody = extractClosureBody(content, m.index + m[0].length);
    if (!closureBody) continue;

    // Find @State var stateVar: ItemType? in the file
    const typeMatch = content.match(
      new RegExp(`@State\\s+(?:private\\s+)?var\\s+${stateVar}\\s*:\\s*([A-Z][A-Za-z0-9_]+)\\??`),
    );
    if (!typeMatch) continue;
    const itemType = typeMatch[1];

    for (const sr of sheetRoutes) {
      if (closureBody.includes(sr.nodeId)) {
        const segments = sr.route.split("/");
        triggers.push({
          kind: "item",
          stateVar,
          itemType,
          synthesizedValue: null, // filled in by injectSheetTriggers
          routeSegment: segments[segments.length - 1],
          routeFull: sr.route,
          parentViewName: sr.parentViewName,
        });
      }
    }
  }

  return triggers;
}

function generateSheetTriggerTask(parentViewName, triggers) {
  const parentSegment = triggers[0]?.routeFull.split("/")[0] ?? "";
  const parentSegmentGuess = parentViewName;

  // Use segments.contains(routeSegment) rather than switching on the last segment.
  // This lets the trigger fire correctly for deeper routes like
  // profile/ProfileSwitcherView/AddCareProfileView (where the leaf is not the sheet name).
  const usable = triggers.filter((t) => t.kind === "bool" || t.synthesizedValue !== null);
  const checks = usable
    .map(({ stateVar, routeSegment, kind, synthesizedValue }) => {
      const rhs = kind === "item" ? synthesizedValue : "true";
      // The sheet is the route's last step when it's the last segment.
      return `            if segments.contains("${routeSegment}") { ${stateVar} = ${rhs}; if segments.last == "${routeSegment}" { ${READY_SIGNAL} } }`;
    })
    .join("\n");

  if (!checks) return null;

  const open = `            guard let route = QuiverRoute.current else { return }
            let segments = route.split(separator: "/").map(String.init)
            guard segments.count > 1 else { return }
            guard segments.contains("${parentSegmentGuess}") || segments.first == "${parentSegment}" else { return }
${checks}`;
  // Closing every sheet this view opens: false for a Bool, nil for an item.
  const close = [...new Set(usable.map((t) => `${t.stateVar} = ${t.kind === "item" ? "nil" : "false"}`))].join("; ");

  // On appear, and in batch mode each time QuiverRoute.runBatch moves on:
  // close the sheets before the next route, and open them again (if the new
  // route wants them) once nothing is presented any more.
  return `        .task {
            ${SENTINEL}
            // quiver: open sheet/cover when route targets a modal child.
            await QuiverRoute.untilSettled()
${open}
        }
        .onReceive(NotificationCenter.default.publisher(for: Notification.Name("QuiverRouteWillChange"))) { _ in
            ${close}
        }
        .onReceive(NotificationCenter.default.publisher(for: Notification.Name("QuiverRouteDidChange"))) { _ in
${open}
        }`;
}

function insertSheetTriggerTask(content, taskCode, parentViewName) {
  // The task references the parent view's @State trigger vars, so it must land
  // inside that view's `body` — never a sibling struct or a #Preview block. Add
  // it as the last modifier before body's closing brace, scoped to the parent
  // struct. (The earlier "last `\n    }` in the file" heuristic could match a
  // 4-space-indented brace inside #Preview, yielding "cannot find '<var>' in
  // scope".)
  const structStart = parentViewName
    ? content.search(new RegExp(`\\bstruct\\s+${parentViewName}\\b`))
    : -1;
  if (structStart !== -1) {
    const bodyRel = content.slice(structStart).search(/\bvar\s+body\b[^{]*\{/);
    if (bodyRel !== -1) {
      const bodyClose = matchingBraceIndex(content, structStart + bodyRel);
      if (bodyClose !== -1) {
        return content.slice(0, bodyClose) + taskCode + "\n" + content.slice(bodyClose);
      }
    }
  }

  // Fallbacks (older heuristics): before the first .alert(, then .sheet(.
  const alertIdx = content.search(/\n\s+\.alert\(/);
  if (alertIdx !== -1) {
    return content.slice(0, alertIdx) + "\n" + taskCode + content.slice(alertIdx);
  }
  const sheetIdx = content.search(/\n\s+\.sheet\(/);
  if (sheetIdx !== -1) {
    return content.slice(0, sheetIdx) + "\n" + taskCode + content.slice(sheetIdx);
  }
  const lastBrace = content.lastIndexOf("\n    }");
  if (lastBrace !== -1) {
    return content.slice(0, lastBrace) + "\n" + taskCode + content.slice(lastBrace);
  }
  return content + "\n" + taskCode;
}

/**
 * Index of the `}` that matches the first `{` at/after fromIndex, or -1.
 */
function matchingBraceIndex(content, fromIndex) {
  let pos = fromIndex;
  while (pos < content.length && content[pos] !== "{") pos++;
  if (pos >= content.length) return -1;
  let depth = 0;
  for (let end = pos; end < content.length; end++) {
    if (content[end] === "{") depth++;
    else if (content[end] === "}") {
      depth--;
      if (depth === 0) return end;
    }
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Sub-NavigationStack injection
// ---------------------------------------------------------------------------

/**
 * Inject route-handler code into a sheet child that owns its own NavigationStack(path:).
 * Adds: .navigationDestination(for: String.self), .task, and quiverSubNavDestination helper.
 */
function injectIntoSubNavigationHost(content, subHost, parsedViews, prototypePath) {
  const { viewName, pushRoutes, pushableViews } = subHost;
  const pathVar = extractNavigationStackPathVar(content) || "path";

  // A: insert .navigationDestination(for: String.self) inside the NavigationStack content
  const ndStringHandler = `\n            .navigationDestination(for: String.self) { viewName in\n                ${SENTINEL}\n                quiverSubNavDestination(viewName)\n            }`;
  let result = insertStringHandlerIntoSubNavigationStack(content, ndStringHandler);

  // B: insert .task after the NavigationStack's closing brace
  const taskCode = generateSubHostTaskCode(viewName, pushableViews, pathVar);
  result = insertTaskAfterNavigationStack(result, taskCode);

  // C: insert quiverSubNavDestination helper into the named struct (not just "last struct in file")
  const helperCode = generateSubHostHelperFunction(pushRoutes, parsedViews, prototypePath);
  result = insertHelperIntoNamedStruct(result, viewName, helperCode);

  return result;
}

/**
 * Insert .navigationDestination(for: String.self) inside a NavigationStack content closure
 * that has no existing navigationDestination. Inserts just before the closing } of the
 * NavigationStack's content closure.
 */
function insertStringHandlerIntoSubNavigationStack(content, ndStringHandler) {
  if (content.includes("for: String.self")) return content;

  const nsStart = content.search(/NavigationStack\(path:/);
  if (nsStart === -1) return content;

  let pos = nsStart;
  while (pos < content.length && content[pos] !== "{") pos++;
  if (pos >= content.length) return content;

  // Brace-count to find the closing } of the NavigationStack content closure
  let depth = 0;
  let end = pos;
  while (end < content.length) {
    if (content[end] === "{") depth++;
    else if (content[end] === "}") {
      depth--;
      if (depth === 0) break;
    }
    end++;
  }

  // Insert the handler before the closing } (at position end)
  return content.slice(0, end) + ndStringHandler + "\n        " + content.slice(end);
}

/**
 * Generate the .task Swift code for a sub-NavigationStack host.
 * Finds the host's own view name in the route segments, then pushes the next segment.
 * Sleeps 300ms first to allow the parent sheet animation to complete.
 */
function generateSubHostTaskCode(viewName, pushableViews, pathVar) {
  const pushableArray = [...pushableViews]
    .map((v) => `                "${v}"`)
    .join(",\n");

  // Runs when the view appears and, in batch mode, each time the route
  // changes while it's on screen (a sheet that stays open between routes).
  // claim makes sure it runs once per route.
  const push = `                guard let route = QuiverRoute.current else { return }
                let segments = route.split(separator: "/").map(String.init)
                guard let myIdx = segments.firstIndex(of: "${viewName}"), myIdx + 1 < segments.count else { return }
                let subPushableViews: Set<String> = [
${pushableArray.replace(/^ {16}/gm, "                    ")}
                ]
                let targetSegments = Array(segments[(myIdx + 1)...])
                guard let firstTarget = targetSegments.first, subPushableViews.contains(firstTarget) else { return }
                guard QuiverRoute.claim("sub-${viewName}") else { return }
                ${pathVar}.removeLast(${pathVar}.count)
                try? await Task.sleep(nanoseconds: 300_000_000)
                await QuiverRoute.untilStill()
                for segment in targetSegments {
                    ${pathVar}.append(segment)
                }
                ${READY_SIGNAL}`;
  return `        .task {
            ${SENTINEL}
            // quiver: push route within sub-NavigationStack after sheet opens.
            await QuiverRoute.untilSettled()
${push.replace(/^    /gm, "")}
        }
        .onReceive(NotificationCenter.default.publisher(for: Notification.Name("QuiverRouteDidChange"))) { _ in
            Task { @MainActor in
${push}
            }
        }`;
}

/**
 * Generate the quiverSubNavDestination @ViewBuilder helper for a sub-NavigationStack host.
 */
function generateSubHostHelperFunction(pushRoutes, parsedViews, prototypePath) {
  const cases = pushRoutes
    .flatMap(({ viewName }) => {
      if (!hasRequiredInitParams(viewName, parsedViews, prototypePath)) {
        return [`        case "${viewName}": ${viewName}()`];
      }
      const initCall = synthesizeSwiftValue(viewName, prototypePath);
      return initCall ? [`        case "${viewName}": ${initCall}`] : [];
    })
    .join("\n");

  return `    // quiver: resolve sub-NavigationStack path segments to views.
    ${SENTINEL}
    @ViewBuilder
    private func quiverSubNavDestination(_ viewName: String) -> some View {
        switch viewName {
${cases}
        default: EmptyView()
        }
    }`;
}

/**
 * Insert helperCode just before the closing } of a named struct.
 * Used so that helpers land in the correct struct when a file defines multiple structs.
 */
function insertHelperIntoNamedStruct(content, structName, helperCode) {
  // Find the struct declaration
  const structStart = content.search(new RegExp(`\\bstruct\\s+${structName}\\b`));
  if (structStart === -1) return insertHelperAtStructBottom(content, helperCode); // fallback

  // Brace-count from the struct's opening { to find its closing }
  let pos = structStart;
  while (pos < content.length && content[pos] !== "{") pos++;
  if (pos >= content.length) return insertHelperAtStructBottom(content, helperCode);

  let depth = 0;
  let end = pos;
  while (end < content.length) {
    if (content[end] === "{") depth++;
    else if (content[end] === "}") {
      depth--;
      if (depth === 0) break;
    }
    end++;
  }

  // end is now the position of the struct's closing }
  return (
    content.slice(0, end) +
    "\n\n" +
    helperCode +
    "\n" +
    content.slice(end)
  );
}

/**
 * Extract the name of the @State path variable from NavigationStack(path: $varName).
 */
function extractNavigationStackPathVar(content) {
  const m = content.match(/NavigationStack\(path:\s*\$([A-Za-z_][A-Za-z0-9_]*)\)/);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// Deep flows: NavigationLink chains inside a sheet or cover (plan Phase 4.4)
// ---------------------------------------------------------------------------
//
// A sheet or cover whose content is a plain NavigationStack { Root(...) }
// (no path:) can't be driven by appending to a path, and the launch-args
// runner can't tap a NavigationLink. So the `NavigationStack {` token is
// replaced with a generated QuiverDeepFlowStack, which owns a path and, when
// the -quiverRoute launch argument names the root, pushes the segments after
// it. Each step is built by a helper in the parent view, so it can reuse the
// root's arguments (flowData:, isPresented: …) where the names match. Nothing
// else in the parent changes. Steps that can't be built are left out, so the
// root is still captured as before.

const DEEP_SENTINEL = "// [quiver-deep-flow]";

function viewFilePath(viewName, parsedViews, prototypePath) {
  const view = parsedViews && parsedViews.find((v) => v.viewName === viewName);
  if (view && view.filePath) return view.filePath;
  if (!prototypePath) return null;
  const direct = globSync(`**/${viewName}.swift`, {
    cwd: prototypePath, absolute: true, ignore: SWIFT_SOURCE_IGNORE,
  });
  if (direct.length > 0) return direct[0];
  const all = globSync("**/*.swift", {
    cwd: prototypePath, absolute: true, ignore: SWIFT_SOURCE_IGNORE,
  });
  const re = new RegExp(`\\bstruct\\s+${viewName}\\b`);
  return all.find((f) => re.test(fs.readFileSync(f, "utf-8"))) || null;
}

// Index of the bracket closing the one at openIndex ( ( [ or { ), skipping
// string literals and comments. -1 if it's never closed.
function closingBracket(text, openIndex) {
  const pairs = { "(": ")", "[": "]", "{": "}" };
  const stack = [];
  for (let i = openIndex; i < text.length; i++) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") { const nl = text.indexOf("\n", i); if (nl < 0) return -1; i = nl; continue; }
    if (c === "/" && text[i + 1] === "*") { const e = text.indexOf("*/", i + 2); if (e < 0) return -1; i = e + 1; continue; }
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      continue;
    }
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === ")" || c === "]" || c === "}") {
      if (stack.pop() !== c) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

// Split "a: x, b: f(1, 2)" at top-level commas into a Map of label → expr.
// Unlabelled arguments make the call unusable (null).
function parseCallArgs(argText) {
  const parts = [];
  let depth = 0, start = 0, inString = false;
  for (let i = 0; i < argText.length; i++) {
    const c = argText[i];
    if (inString) { if (c === "\\") i++; else if (c === '"') inString = false; continue; }
    if (c === '"') inString = true;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) { parts.push(argText.slice(start, i)); start = i + 1; }
  }
  if (argText.slice(start).trim()) parts.push(argText.slice(start));
  const args = new Map();
  for (const part of parts) {
    const m = /^\s*([A-Za-z_]\w*)\s*:\s*([\s\S]+?)\s*$/.exec(part);
    if (!m) return null;
    args.set(m[1], m[2]);
  }
  return args;
}

/**
 * Find a .sheet/.fullScreenCover in content whose closure (with no closure
 * parameters) starts with a plain `NavigationStack {` containing a call to
 * rootViewName. Returns { stackStart, stackEnd, rootArgs } where
 * content.slice(stackStart, stackEnd) is the `NavigationStack {` token, or
 * null when the pattern isn't there or isn't safe to change.
 */
function findCoverStack(content, rootViewName) {
  const modalRe = /\.(?:sheet|fullScreenCover)\s*\(/g;
  let m;
  while ((m = modalRe.exec(content)) !== null) {
    const callOpen = m.index + m[0].length - 1;
    const callClose = closingBracket(content, callOpen);
    if (callClose < 0) continue;
    const afterCall = content.slice(callClose + 1);
    const braceRel = afterCall.search(/\S/);
    if (braceRel < 0 || afterCall[braceRel] !== "{") continue;
    const closureOpen = callClose + 1 + braceRel;
    const closureClose = closingBracket(content, closureOpen);
    if (closureClose < 0) continue;
    const inner = content.slice(closureOpen + 1, closureClose);
    // Closure parameters (`{ item in`) would be out of scope in the helper.
    const stackMatch = /^\s*NavigationStack\s*\{/.exec(inner);
    if (!stackMatch) continue;
    const stackStart = closureOpen + 1 + inner.indexOf("NavigationStack");
    const stackEnd = closureOpen + 1 + stackMatch[0].length;
    const stackClose = closingBracket(content, stackEnd - 1);
    if (stackClose < 0) continue;
    const stackBody = content.slice(stackEnd, stackClose);
    if (stackBody.includes("for: String.self")) continue;
    const rootRe = new RegExp(`\\b${rootViewName}\\s*\\(`);
    const rootMatch = rootRe.exec(stackBody);
    if (!rootMatch) continue;
    const rootOpen = stackEnd + rootMatch.index + rootMatch[0].length - 1;
    const rootClose = closingBracket(content, rootOpen);
    if (rootClose < 0) continue;
    const rootArgs = parseCallArgs(content.slice(rootOpen + 1, rootClose));
    if (!rootArgs) continue;
    return { stackStart, stackEnd, rootArgs };
  }
  return null;
}

// Called by the injected code once it has run the route's last navigation
// step; see QUIVER_ROUTE_STATE.
const READY_SIGNAL = 'QuiverRoute.signalReady()';

const ROUTE_SENTINEL = "// [quiver-route-state]";

// Added once, to the host's file. The current route, read by every injected
// task instead of each parsing the launch arguments, and the batch loop.
//
// One route (-quiverRoute <route>): current is that route.
//
// Batch (-quiverBatch [-quiverStart n]): one launch for every route. The host
// writes the routes, one a line, to quiver-routes.txt in the app's tmp
// folder. For each, runBatch tells every sheet trigger to close its sheets
// (QuiverRouteWillChange), sets current and navigates, which replaces the
// navigation path in one go, waits until nothing is presented, then tells the
// sheet triggers to open the new route's sheets (QuiverRouteDidChange). A
// trigger that appears in between waits for that too (untilSettled). The
// last step calls signalReady, which
// waits for one-off animations to finish and prints QUIVER_READY|<index>.
// The host takes the screenshot and creates quiver-ack-<index> in the same
// folder, and the loop moves on. The host gives the home route (an empty
// path) a launch of its own.
const QUIVER_ROUTE_STATE = `

${ROUTE_SENTINEL} quiver: the route being captured; see src/swift-injector.js.
@MainActor
enum QuiverRoute {
    static var current: String? = {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-quiverRoute"), i + 1 < args.count else { return nil }
        return args[i + 1]
    }()
    static var index = -1
    // False while runBatch waits for the last route's sheets to close.
    static var settled = true
    static var isBatch: Bool { ProcessInfo.processInfo.arguments.contains("-quiverBatch") }
    private static var folder: URL { URL(fileURLWithPath: NSTemporaryDirectory()) }

    static func signalReady() {
        let i = index
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 100_000_000)
            await untilStill()
            print("QUIVER_READY|\\(i)")
            fflush(stdout)
        }
    }

    /// Returns once no push, pop or sheet is animating, or after 1.5 seconds.
    static func untilStill() async {
        // A push or a sheet sliding up; not a spinner, which never stops.
        func animating(_ layer: CALayer) -> Bool {
            (layer.animationKeys() ?? []).contains { key in
                guard let a = layer.animation(forKey: key) else { return false }
                return a.repeatCount <= 1 && a.repeatDuration == 0 && !a.autoreverses && a.duration < 2
            } || (layer.sublayers ?? []).contains(where: animating)
        }
        for _ in 0..<30 {
            if !windows().contains(where: { animating($0.layer) }) { break }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
    }

    static func runBatch(navigate: @escaping @MainActor (String) -> Void) async {
        let list = (try? String(contentsOf: folder.appendingPathComponent("quiver-routes.txt"), encoding: .utf8)) ?? ""
        let routes = list.split(separator: "\\n").map(String.init)
        let args = ProcessInfo.processInfo.arguments
        var start = 0
        if let i = args.firstIndex(of: "-quiverStart"), i + 1 < args.count { start = Int(args[i + 1]) ?? 0 }
        for n in start..<max(start, routes.count) {
            // navigate replaces the whole path in one go, so the app goes
            // straight from one route to the next. Going back to the root in
            // between can have side effects: a prototype may react to being
            // back on its home screen (moving a story on, resetting the path).
            settled = false
            NotificationCenter.default.post(name: Notification.Name("QuiverRouteWillChange"), object: nil)
            index = n
            current = routes[n]
            print("QUIVER_START|\\(n)")
            fflush(stdout)
            navigate(routes[n])
            // A sheet can't open while the last one is still closing.
            for _ in 0..<40 {
                if !windows().contains(where: { $0.rootViewController?.presentedViewController != nil }) { break }
                try? await Task.sleep(nanoseconds: 50_000_000)
            }
            settled = true
            NotificationCenter.default.post(name: Notification.Name("QuiverRouteDidChange"), object: nil)
            let ack = folder.appendingPathComponent("quiver-ack-\\(n)").path
            while !FileManager.default.fileExists(atPath: ack) {
                try? await Task.sleep(nanoseconds: 30_000_000)
            }
        }
        print("QUIVER_DONE")
        fflush(stdout)
    }

    private static var claimed = Set<String>()
    /// True the first time it's called with key for the current route, so a
    /// push that runs both on appear and on QuiverRouteDidChange runs once.
    static func claim(_ key: String) -> Bool {
        claimed.insert("\\(index)|\\(key)").inserted
    }

    /// Returns once runBatch has finished closing the last route's sheets.
    static func untilSettled() async {
        while !settled { try? await Task.sleep(nanoseconds: 30_000_000) }
    }

    private static func windows() -> [UIWindow] {
        UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap { $0.windows }
    }
}
`;

const NON_INIT_WRAPPERS = new Set([
  "Environment", "EnvironmentObject", "FocusState", "Namespace", "AppStorage",
  "SceneStorage", "GestureState", "ScaledMetric", "FocusedValue", "Query",
]);

/**
 * The memberwise-init parameters a SwiftUI view needs: [{ name, type }]
 * (Binding<T> for @Binding). Properties with a default are left out. Null
 * when the view has its own init or a private property with no default
 * (its memberwise init is then private), or can't be found.
 */
function viewRequiredParams(viewName, parsedViews, prototypePath) {
  const filePath = viewFilePath(viewName, parsedViews, prototypePath);
  if (!filePath) return null;
  const content = fs.readFileSync(filePath, "utf-8");
  const m = new RegExp(`\\bstruct\\s+${viewName}\\b[^{]*\\{`).exec(content);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const close = closingBracket(content, open);
  if (close < 0) return null;
  // The struct's own statements, with nested blocks emptied.
  let flat = "";
  let depth = 0;
  for (let i = open + 1; i < close; i++) {
    const c = content[i];
    if (c === "{") { if (depth === 0) flat += "{"; depth++; continue; }
    if (c === "}") { depth--; if (depth === 0) flat += "}"; continue; }
    if (depth === 0) flat += c;
  }
  if (/\binit\s*[?!]?\s*\(/.test(flat)) return null;

  // Statements, with an attribute on a line of its own joined to the
  // declaration it belongs to:  @Query(sort: ...)\n private var rows: [Row]
  const statements = [];
  let pending = "";
  for (const raw of flat.split(/\n|;/)) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (!line) continue;
    if (/^(?:@\w+(?:\([^)]*\))?\s*)+$/.test(line)) { pending += line + " "; continue; }
    statements.push(pending + line);
    pending = "";
  }

  const params = [];
  for (const line of statements) {
    const decl = /^((?:@\w+(?:\([^)]*\))?\s+)*)((?:(?:private|fileprivate|public|internal|nonisolated|lazy|weak|static)\s+)*)(let|var)\s+(\w+)\s*:\s*(.+)$/.exec(line);
    if (!decl) continue;
    const [, attrs, mods, kind, name, rest] = decl;
    if (/\{\s*\}\s*$/.test(rest)) continue; // computed
    if (/\bstatic\b/.test(mods)) continue;
    const wrapper = (/@(\w+)/.exec(attrs) || [])[1] || null;
    if (wrapper && NON_INIT_WRAPPERS.has(wrapper)) continue;
    const type = extractTopLevelType(rest);
    // A var of optional type defaults to nil, like an explicit default.
    const hasDefault = type !== rest.trim() || (kind === "var" && /[?!]$/.test(type));
    if (hasDefault) continue; // optional in the memberwise init (or not in it)
    if (/\b(private|fileprivate)\b/.test(mods)) return null;
    params.push({ name, type: wrapper === "Binding" ? `Binding<${type}>` : type });
  }
  return params;
}

// A call that builds viewName: the root's argument where a name matches,
// otherwise a synthesized value. Null if any parameter can't be filled.
function deepFlowInitCall(viewName, rootArgs, parsedViews, prototypePath) {
  const params = viewRequiredParams(viewName, parsedViews, prototypePath);
  if (!params) return null;
  const args = [];
  const isBindingExpr = (v) => /^(\$|\.constant\(|Binding\s*[<(])/.test(v.trim());
  for (const { name, type } of params) {
    const binding = /^Binding<(.+)>$/.exec(type);
    let value = rootArgs.has(name) ? rootArgs.get(name) : null;
    // Reuse the root's argument only if it's the same kind: a step that
    // takes @Binding var data can't be given the root's plain Data().
    if (value !== null && isBindingExpr(value) !== Boolean(binding)) {
      value = binding ? `.constant(${value})` : null;
    }
    if (value === null) {
      const inner = synthesizeSwiftValue(binding ? binding[1] : type, prototypePath);
      value = inner === null ? null : binding ? `.constant(${inner})` : inner;
    }
    if (value === null) return null;
    args.push(`${name}: ${value}`);
  }
  return `${viewName}(${args.join(", ")})`;
}

/**
 * Plan a deep flow from a sheet child: the parent must present it as a plain
 * NavigationStack { Root(...) }. Steps are the views reached from Root by
 * link edges (breadth first, so branches each get their own route), with the
 * call that builds each. Null when the pattern isn't there or no step can be
 * built.
 */
function planDeepFlow(parentViewName, rootViewName, rootRoute, adj, parsedViews, prototypePath) {
  const parentFile = viewFilePath(parentViewName, parsedViews, prototypePath);
  if (!parentFile || !fs.existsSync(parentFile)) return null;
  const cover = findCoverStack(fs.readFileSync(parentFile, "utf-8"), rootViewName);
  if (!cover) return null;

  const steps = [];
  const visited = new Set([rootViewName]);
  const queue = [{ nodeId: rootViewName, prefix: rootRoute }];
  while (queue.length > 0) {
    const { nodeId, prefix } = queue.shift();
    for (const { target, type } of adj.get(nodeId) || []) {
      if (type !== "link" || visited.has(target)) continue;
      visited.add(target);
      const initCall = deepFlowInitCall(target, cover.rootArgs, parsedViews, prototypePath);
      if (!initCall) continue;
      const route = `${prefix}/${target}`;
      steps.push({ viewName: target, route, initCall });
      queue.push({ nodeId: target, prefix: route });
    }
  }
  if (steps.length === 0) return null;
  return { parentViewName, parentFile, rootViewName, steps };
}

const DEEP_FLOW_STACK_STRUCT = `

${DEEP_SENTINEL} quiver: drives a NavigationLink chain inside a sheet or cover
// from the -quiverRoute launch argument, so each step can be captured.
fileprivate struct QuiverDeepFlowStack<Root: View>: View {
    private let rootName: String
    private let destination: (String) -> AnyView
    private let root: Root
    @State private var quiverPath = NavigationPath()

    init(rootName: String, destination: @escaping (String) -> AnyView, @ViewBuilder root: () -> Root) {
        self.rootName = rootName
        self.destination = destination
        self.root = root()
    }

    var body: some View {
        NavigationStack(path: $quiverPath) {
            root
                .navigationDestination(for: String.self) { name in destination(name) }
        }
        .task {
            await QuiverRoute.untilSettled()
            await push()
        }
        // In batch mode the cover can stay open from the last route.
        .onReceive(NotificationCenter.default.publisher(for: Notification.Name("QuiverRouteDidChange"))) { _ in
            Task { await push() }
        }
    }

    private func push() async {
        guard let route = QuiverRoute.current else { return }
        let segments = route.split(separator: "/").map(String.init)
        guard let index = segments.firstIndex(of: rootName), index + 1 < segments.count else { return }
        guard QuiverRoute.claim("deep-\\(rootName)") else { return }
        quiverPath = NavigationPath()
        try? await Task.sleep(nanoseconds: 400_000_000)
        await QuiverRoute.untilStill()
        for segment in segments[(index + 1)...] {
            quiverPath.append(segment)
        }
        ${READY_SIGNAL}
    }
}
`;

function generateDeepFlowHelper(steps) {
  const seen = new Set();
  const cases = steps
    .filter((s) => !seen.has(s.viewName) && seen.add(s.viewName))
    .map((s) => `        case "${s.viewName}": return AnyView(${s.initCall})`)
    .join("\n");
  return `    ${DEEP_SENTINEL} quiver: build each step of a deep flow by name.
    private func quiverDeepFlowDestination(_ name: String) -> AnyView {
        switch name {
${cases}
        default: return AnyView(EmptyView())
        }
    }`;
}

/**
 * Rewrite a parent view's file for its deep flows: wrap each cover's
 * NavigationStack, add the step helper to the parent struct, and add the
 * QuiverDeepFlowStack view at the end of the file. Pure: returns the new
 * content, or null when nothing could be changed.
 */
function applyDeepFlowsToContent(content, hosts) {
  if (content.includes(DEEP_SENTINEL)) return null;
  let result = content;
  const applied = [];
  for (const host of hosts) {
    const cover = findCoverStack(result, host.rootViewName);
    if (!cover) continue;
    result = result.slice(0, cover.stackStart) +
      `QuiverDeepFlowStack(rootName: "${host.rootViewName}", destination: { quiverDeepFlowDestination($0) }) {` +
      result.slice(cover.stackEnd);
    applied.push(host);
  }
  if (applied.length === 0) return null;
  const parentViewName = applied[0].parentViewName;
  result = insertHelperIntoNamedStruct(result, parentViewName, generateDeepFlowHelper(applied.flatMap((h) => h.steps)));
  return result.replace(/\s*$/, "\n") + DEEP_FLOW_STACK_STRUCT;
}

function injectDeepFlowHosts(routePlan, backup) {
  const byFile = new Map();
  for (const host of routePlan.deepFlowHosts || []) {
    if (!byFile.has(host.parentFile)) byFile.set(host.parentFile, []);
    byFile.get(host.parentFile).push(host);
  }
  for (const [filePath, hosts] of byFile) {
    if (!fs.existsSync(filePath)) continue;
    const content = fs.readFileSync(filePath, "utf-8");
    const injected = applyDeepFlowsToContent(content, hosts);
    if (injected === null) continue;
    backup(filePath, content);
    fs.writeFileSync(filePath, injected, "utf-8");
  }
}

// ---------------------------------------------------------------------------
// Swift value synthesizer (for item:-bound sheet triggers and required-param views)
// ---------------------------------------------------------------------------

/**
 * Extract the Swift type from a type+default string like `String = "foo"` or `() -> Void`.
 * Strips everything from the first top-level `=` onwards.
 * Tracks `()`, `[]`, `{}` depth only — intentionally ignores `<>` so that
 * `->` in closure types does not confuse the bracket counter.
 */
function extractTopLevelType(str) {
  let depth = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") depth--;
    else if (c === "=" && depth === 0) return str.slice(0, i).trim();
  }
  return str.trim();
}

const PRIMITIVE_DEFAULTS = {
  String: '""',
  Int: "0", Int8: "0", Int16: "0", Int32: "0", Int64: "0",
  UInt: "0", UInt8: "0", UInt16: "0", UInt32: "0", UInt64: "0",
  Double: "0.0", Float: "0.0", CGFloat: "0.0",
  Bool: "false",
  Date: "Date()",
  UUID: "UUID()",
  URL: 'URL(string: "https://example.com")!',
};

/**
 * Synthesize a Swift expression that produces a default value of the given type.
 * Returns a Swift expression string, or null if synthesis is not possible.
 */
function synthesizeSwiftValue(typeName, prototypePath, depth = 0) {
  if (depth > 3) return null;

  // Primitives
  if (PRIMITIVE_DEFAULTS[typeName]) return PRIMITIVE_DEFAULTS[typeName];

  // Optional: any T? → nil
  if (typeName.endsWith("?")) return "nil";

  // Closure: () -> Void → {}; other closures can't be safely synthesized
  if (typeName.includes("->")) return typeName.endsWith("-> Void") ? "{}" : null;

  // Binding<T> → .constant(default for T)
  if (typeName.startsWith("Binding<") && typeName.endsWith(">")) {
    const inner = typeName.slice(8, -1);
    const innerVal = synthesizeSwiftValue(inner, prototypePath, depth + 1);
    return innerVal !== null ? `.constant(${innerVal})` : null;
  }

  // Arrays: [T] → []
  if (typeName.startsWith("[") && typeName.endsWith("]")) return "[]";

  // Set<T> → [] (Swift accepts array literal for Set init)
  if (typeName.startsWith("Set<")) return "[]";

  // Dictionary: [K:V] → [:]
  if (typeName.startsWith("[") && typeName.includes(":")) return "[:]";

  // Custom struct: find its stored properties and build a memberwise call
  const props = findStoredProperties(typeName, prototypePath);
  if (!props) return null;

  const args = [];
  for (const { name, type, hasDefault, isOptional } of props) {
    if (hasDefault) continue; // memberwise init omits props that have a default value
    // Optional properties ARE included in the memberwise init (no automatic nil default)
    const val = isOptional ? "nil" : synthesizeSwiftValue(type, prototypePath, depth + 1);
    if (val === null) return null; // required field can't be synthesized → give up
    args.push(`${name}: ${val}`);
  }

  return `${typeName}(${args.join(", ")})`;
}

/**
 * Find and parse the stored (non-computed) properties of a Swift struct.
 * Returns an array of { name, type, hasDefault, isOptional }, or null if
 * the struct can't be found or is not a struct.
 */
function findStoredProperties(typeName, prototypePath) {
  // Try TypeName.swift first (common convention), then scan all files
  let content = null;
  const direct = globSync(`**/${typeName}.swift`, {
    cwd: prototypePath,
    absolute: true,
    ignore: SWIFT_SOURCE_IGNORE,
  });
  if (direct.length > 0) {
    content = fs.readFileSync(direct[0], "utf-8");
  } else {
    const allFiles = globSync("**/*.swift", {
      cwd: prototypePath,
      absolute: true,
      ignore: SWIFT_SOURCE_IGNORE,
    });
    for (const f of allFiles) {
      const c = fs.readFileSync(f, "utf-8");
      if (new RegExp(`\\bstruct\\s+${typeName}\\b`).test(c)) { content = c; break; }
    }
  }

  if (!content) return null;
  if (!new RegExp(`\\bstruct\\s+${typeName}\\b`).test(content)) return null;

  // Find the struct opening brace
  const structStart = content.search(new RegExp(`\\bstruct\\s+${typeName}\\b`));
  let pos = structStart;
  while (pos < content.length && content[pos] !== "{") pos++;
  if (pos >= content.length) return null;
  const close = closingBracket(content, pos);
  if (close < 0) return null;

  // Only the struct's own statements: nested types, methods and computed
  // properties are emptied to `{}`, so a nested `struct Stage { … }` at the
  // top doesn't hide the properties after it.
  let flat = "";
  let depth = 0;
  for (let i = pos + 1; i < close; i++) {
    const c = content[i];
    if (c === "{") { if (depth === 0) flat += "{"; depth++; continue; }
    if (c === "}") { depth--; if (depth === 0) flat += "}"; continue; }
    if (depth === 0) flat += c;
  }

  const props = [];
  const lines = flat.split("\n");

  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith("//") || t.startsWith("///")) continue;
    // Its own init replaces the memberwise one, so its shape is unknown.
    if (/^(?:(?:private|public|internal|fileprivate|convenience|required)\s+)*init\s*[?!]?\s*\(/.test(t)) return null;
    // Methods, nested types and the like aren't stored properties.
    if (/^(?:(?:private|public|internal|fileprivate|static|mutating|@\w+)\s+)*(?:func|struct|class|enum|extension|typealias|protocol|case)\b/.test(t)) continue;
    if (/^(?:(?:private|public|internal|fileprivate)\s+)*static\b/.test(t)) continue;

    // Computed properties end their declaration line with { (now {})
    if (t.match(/\{\s*\}?\s*$/)) continue;

    // @Binding: include with inner type wrapped in Binding<...>
    const bindingMatch = t.match(
      /^@Binding\s+(?:(?:private|public|internal|fileprivate)\s+)?var\s+(\w+)\s*:\s*(.+)$/,
    );
    if (bindingMatch) {
      const innerType = extractTopLevelType(bindingMatch[2]);
      props.push({ name: bindingMatch[1], type: `Binding<${innerType}>`, hasDefault: false, isOptional: false });
      continue;
    }

    // Skip all other property wrapper lines (@State, @Environment, etc.)
    if (t.startsWith("@")) continue;

    // Strip trailing inline comment (`\s+//...`) before property parsing.
    // The \s+ guard avoids false positives on `//` inside string literals like URLs.
    const tClean = t.replace(/\s+\/\/.*$/, "");

    // Match stored property name: [modifiers] let|var name:
    const nameMatch = tClean.match(
      /^(?:(?:private|public|internal|fileprivate|static|lazy|weak)\s+)*(?:let|var)\s+(\w+)\s*:/,
    );
    if (!nameMatch) continue;

    const name = nameMatch[1];
    const afterColon = tClean.slice(tClean.indexOf(":") + 1).trim();
    let type = extractTopLevelType(afterColon);
    const hasDefault = type !== afterColon; // extractTopLevelType strips '= ...' if present
    const isOptional = type.endsWith("?");
    if (isOptional) type = type.slice(0, -1).trim();

    props.push({ name, type, hasDefault, isOptional });
  }

  return props;
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  resolveSheetStateVars,
  dropUnopenedSheetRoutes,
  detectNavigationStackPattern,
  injectQuiverRouteHandler,
  buildRoutePlan, // exported for testing
  parseCaseMap,   // exported for testing
  findCoverStack, // exported for testing
  viewRequiredParams, // exported for testing
  applyDeepFlowsToContent, // exported for testing
  synthesizeSwiftValue, // exported for testing
};
