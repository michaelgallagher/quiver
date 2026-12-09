# Deep-flow capture (NavigationLink chains inside sheets/covers)

> **Status: built and checked on a simulator (2026-12-09).** Implemented
> as Phase 4.4 of [`reliability-and-layout.md`](reliability-and-layout.md). See
> "What was built" at the end; it differs from the sketch below in one way
> that matters: the parent view gets no new stored state.

## The issue

In the static `--web-jumpoffs` / launch-args fast path (`src/swift-spike-runner.js`
+ `src/swift-injector.js`), **linear flows that advance via `NavigationLink`-style
pushes inside a plain `NavigationStack` presented by a sheet/cover are only
captured one screen deep.**

Concrete example — the prescription-order flow in `nhsapp-ios-demo-v2`:

```
PrescriptionsView --(fullScreenCover)--> Step2 --> Step3 --> Step4 --> Step5 --> Step6
```

- `Step2` **is** captured (the cover is opened by the injected `.task` that flips
  `showNativePrescriptionOrderFlow = true`).
- `Step3`–`Step6` are **not** captured.
- `Step1` is also not captured (it has no incoming edge — the cover opens directly
  at `Step2`, so `Step1` is effectively unreached/dead in this prototype).

After the companion fix, these screens are now flagged `captureStatus:
"unreachable"` and render as **NOT CAPTURED** placeholders rather than mysterious
blanks — but they still aren't screenshotted.

## Why it happens

The launch-args navigation strategy can only drive two things:

1. **Path-based** stacks — `NavigationStack(path: $navigationPath)` — by appending
   typed/`String` segments to the bound path (the injected `.task` route
   dispatcher + `.navigationDestination(for: String.self)` + `quiverSubDestination`
   helper).
2. **Sheet/cover `@State` triggers** — flip a `Bool`/`item` to present a modal
   (the injected sheet-trigger `.task`).

The prescription cover's content is a **plain** `NavigationStack { Step2View(...) }`
(no `path:`), and each step advances with:

```swift
NHSNavigationButton(title: "Continue") {
    PrescriptionOrderStep3View(flowData: flowData, isPresented: $isPresented)
}
```

i.e. a `NavigationLink`-style push. There is **no bound path to append to**, and
the launch-args path cannot programmatically activate a `NavigationLink`. So:

- The route plan (`buildRoutePlan`) produces exactly one route for this flow —
  `prescriptions/PrescriptionOrderStep2View` — and `subNavigationHosts` is empty
  (sub-host handling currently requires `NavigationStack(path:)`, which the cover
  doesn't use). Verified 2026-06-25.
- Steps 3–6 get no routes → no captures.

This is an architectural limit of the static fast path, not a one-line bug.

## Proposed fix (B): inject a path-based driver for these flows

Extend the existing **sub-navigation-host** machinery (`injectIntoSubNavigationHost`,
`generateSubHostHelperFunction`, etc.) to also handle a sheet/cover whose content
is a plain `NavigationStack` containing a `NavigationLink` chain. Sketch:

1. **Detect** the pattern during injection: a `.sheet`/`.fullScreenCover` whose
   closure contains `NavigationStack { … }` (no `path:`) and whose descendants are
   reached by `NavigationLink`/`NHSNavigationButton { DestView(...) }` pushes.
   These descendants are already edges in the graph (`type: "link"`), so the chain
   is known — walk it from the cover's root step.
2. **Convert** the plain `NavigationStack { Root }` into a path-driven one:
   inject `@State private var quiverPath = NavigationPath()` (or reuse a synthesized
   binding), rewrite `NavigationStack { Root }` → `NavigationStack(path: $quiverPath) { Root }`,
   and add `.navigationDestination(for: String.self) { quiverSubNavDestination($0) }`
   plus a generated `quiverSubNavDestination` helper that maps each step name →
   `StepNView(...)`.
3. **Synthesize step constructors.** Each step needs its params, e.g.
   `PrescriptionOrderStep3View(flowData: PrescriptionFlowData(), isPresented: .constant(true))`.
   The injector already has `synthesizeSwiftValue` and binding synthesis used for
   `item:`-bound sheets and required-param views — reuse it. `isPresented`-style
   `@Binding var` params resolve to `.constant(true)`; `flowData`-style value params
   resolve via `synthesizeSwiftValue`.
4. **Emit compound routes** `prescriptions/PrescriptionOrderStep2View/PrescriptionOrderStep3View/…`
   so the runner launches once per depth, appending the chain to `quiverPath`.

Most of this is "make plain-NavigationStack covers look like the sub-hosts we
already support." The driver, helper generation, and compound-route emission all
have direct analogues in the current sub-host path.

## Risks / open questions

- **Injection surface.** Every iOS bug in the 2026-06-25 session was an injection
  landing in the wrong scope or producing invalid Swift. Rewriting a
  `NavigationStack { … }` in place and adding a synthesized path var is more
  invasive than the current additive injections — higher chance of build breaks.
  Must be gated behind robust detection and fall back cleanly (capture Step2 only)
  when unsure.
- **Param synthesis fidelity.** Steps that read real `flowData` may render
  differently under a synthesized value (empty/default data). Acceptable for a map
  thumbnail, but worth noting the screenshots may not match a real session.
- **Binding identity.** Replacing `$isPresented` with `.constant(true)` inside the
  driver means "dismiss"/"back" buttons won't function — fine for one-shot capture,
  but the chain must be driven by path, not by the buttons.
- **Generality.** `NHSNavigationButton { … }` is a prototype-specific wrapper. The
  detection should key off the graph's `link` edges (already abstracted) rather
  than the component name, so it generalizes beyond this prototype.
- **Cycles / branches.** The plan assumes a mostly linear chain. Branching flows
  (a step with multiple `NavigationLink`s) need the same per-target compound-route
  expansion the main host BFS already does.

## Alternatives considered

- **XCUITest tap-driven fallback** for these flows — actually taps "Continue".
  Most faithful, but ~18× slower per the original fast-path rationale and abandons
  the launch-args approach. Rejected for the fast path; could be an opt-in
  `--deep-capture` mode later.
- **Do nothing beyond marking.** Already shipped (companion fix A). Keeps the map
  honest but leaves the screens blank.

## Acceptance criteria

- For `nhsapp-ios-demo-v2`, the prescription-order flow captures `Step2`–`Step6`
  (Step1 stays unreached/dead, which is correct for this prototype).
- No regression in build success or in flows already captured.
- Detection fails safe: prototypes without this pattern are untouched; covers where
  synthesis is uncertain fall back to capturing the root step only.

## Pointers

- `src/swift-injector.js` — `injectIntoSubNavigationHost`, `insertStringHandlerIntoSubNavigationStack`,
  `generateSubHostTaskCode`, `generateSubHostHelperFunction`, `insertHelperIntoNamedStruct`,
  `synthesizeSwiftValue`; `buildRoutePlan` (`subNavigationHosts`, `sheetRoutes`).
- `src/swift-spike-runner.js` — capture loop + `captureStatus` marking (companion fix A).
- Evidence: `PrescriptionOrderStep2View.swift` (`NHSNavigationButton { Step3View(...) }`),
  `PrescriptionsView.swift` (`.fullScreenCover { NavigationStack { Step2View } }`).

## What was built (Phase 4.4)

- **Parser.** `src/swift-parser.js` now reads `NavigationLink("Title") { Dest() }`,
  `NavigationLink(destination: Dest()) { … }` and
  `.navigationDestination(isPresented: $flag) { Dest() }` as push links. The
  prototype had moved to these forms, so without this the chain had no edges
  at all and there was nothing to drive.
- **Detection** (`findCoverStack`). A `.sheet`/`.fullScreenCover` whose closure
  has no parameters and starts with a plain `NavigationStack {` that calls the
  sheet child. Closures with parameters (`{ item in … }`) are skipped, because
  their values would be out of scope in the helper. So are stacks that already
  have a `String` destination.
- **Steps** (`planDeepFlow`). Breadth first along `link` edges from the root, so
  each branch gets its own compound route. Each step is built by
  `deepFlowInitCall`: the view's memberwise parameters (`viewRequiredParams`),
  filled from the root call's argument of the same name (`flowData:`,
  `isPresented:`), otherwise from `synthesizeSwiftValue`. A view with its own
  `init`, a private property with no default, or a parameter that can't be
  filled is left out, with its descendants, and the root is still captured.
- **Injection** (`applyDeepFlowsToContent`). Only the `NavigationStack {` token
  is replaced, with `QuiverDeepFlowStack(rootName:destination:) {`. That's a
  generated `fileprivate` view added at the end of the parent's file. It owns
  its own `NavigationPath` and, after 0.4 s, appends the route segments after
  the root. The parent struct gets one `private func quiverDeepFlowDestination`
  and no stored properties, so its memberwise init is unchanged. Guarded by
  `// [quiver-deep-flow]` and restored by the usual cleanup. The backup now
  keeps only the first copy of a file, so a file changed by both the sheet
  trigger and this injection is restored to its original.
- **Runner.** Deep-flow routes get 800 ms more settle time.

Checked without a simulator: on the prototype, the plan gives Steps 3–6 the
routes `prescriptions/PrescriptionOrderStep2View/…/StepNView`, and the
rewritten parent file was read by eye. `test/swift-deep-flow.test.js` covers
the parser forms, required params, detection (including the item-closure and
`#Preview` cases), the route plan, and the rewrite (one token, helper placement,
idempotence).

**On the simulator (2026-12-09).** The prototype built with the injected code,
all 28 routes captured, and Steps 2–6 of the prescription flow came out as
five different, correct screens: pharmacy, medicines, notes, check details,
confirmation. The prototype's source was restored afterwards. Getting there
fixed two older bugs that the new routes exposed:

- `findXcodeProject` picked an `.xcodeproj` folder with no project file in it
  (Xcode user state left behind after a project was removed). Both finders now
  skip those.
- `findStoredProperties` stopped at the first nested type, so a struct starting
  with `struct Stage { … }` looked like it had no properties and was
  synthesized as `Type()`, which didn't compile. It now reads only the struct's
  own statements, skips nested types, methods and statics, and gives up on a
  struct with its own `init`.
