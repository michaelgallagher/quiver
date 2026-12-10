# iOS / SwiftUI support

The tool supports native iOS prototypes built with SwiftUI. It auto-detects iOS projects (by looking for `.xcodeproj` / `.xcworkspace` files) or you can force it with `--platform ios`.

```bash
npx quiver /path/to/ios-prototype --platform ios
```

## How it works

1. Scans for all `.swift` files in the project
2. Parses each file for SwiftUI navigation patterns
3. Builds a directed graph of screens and navigation edges
4. Injects a little code into a copy of the prototype (see below) that opens any screen by setting the path of the app's `NavigationStack(path:)`, and opens sheets and covers on the way
5. Builds the app, installs it in the iOS Simulator, and launches it once. The app works through every route, and Quiver takes a screenshot of each when the app says it's ready
6. Generates a static HTML viewer with the graph and screenshots embedded

Screenshots need a `NavigationStack(path:)` somewhere in the app, because that's how Quiver opens screens. Without one, Quiver still builds the map, and marks each screen "not captured" with that reason. To capture screens in an app that navigates another way, record them by using the app: see `--record` below.

## Your prototype isn't changed

Quiver doesn't inject its hooks into your prototype's folder. Each run first syncs the prototype into a copy at `~/.cache/quiver/build/<folder name>-<hash>/` (under `$XDG_CACHE_HOME` if that's set), then injects and builds there. The copy keeps its own build output between runs, so builds stay incremental. Only the first run in a new copy is a full build. Delete the folder to reclaim the space; the next run recreates it.

Quiver builds in your prototype's own folder instead, as it used to, and says so, when:

- the project refers to files outside its folder (a relative Swift package or Gradle `includeBuild`, or an Xcode file reference starting `../`), which a copy can't follow;
- the Gradle root, where `gradlew` is, is above the folder you pointed Quiver at;
- the sync fails;
- `QUIVER_BUILD_IN_PLACE=1` is set.

In those cases the injected code is removed again at the end of the run, including on Ctrl-C.

## Screenshots of unchanged screens are reused

Each captured screenshot is cached in `~/.cache/quiver/native-screens/` (under `$XDG_CACHE_HOME` if that's set) for 24 hours. The next run reuses it if nothing that could change the screen has changed:

- the screen's own source file;
- the files of the screens it uses, and on iOS those of the screens above it on its route;
- any other file in the project, such as models, sample data, shared components, assets and build files. Editing one of these recaptures every screen, because Quiver can't tell which screens use it. Markdown files, `scenarios/` and Quiver's own output don't count;
- the device or simulator, its OS version, screen size, text size and light or dark mode;
- the route, including any override in the config;
- Quiver's own capture code, so a new version of Quiver recaptures everything.

If every screen is cached, Quiver doesn't build or launch the app at all. Otherwise it builds as usual and captures only the screens that changed.

Screenshots expire after 24 hours because prototypes often show dates worked out from today. Use `--no-screen-cache` to recapture everything once, or `--clear-screen-cache` to delete the cache. Recapture too if the prototype loads content from outside its own files, such as a server, since Quiver can't see that change.

## Recording a real session (`--record`)

> **Status: experimental — first working version on the `native-recorder` branch.** The iOS sibling of the [Android recorder](android-support.md#recording-a-real-session---record); same host↔device design, same output. Has known rough edges (below and [`plans/native-recorder.md`](plans/native-recorder.md)).

The static path above maps *what the parser can reach with synthesised data*. The recorder instead maps *what you actually do* — you drive the app in the Simulator and Quiver captures each screen you land on. Same output as the web/Android recorders: a flow map viewer plus a replayable `.flow` script.

```bash
npx quiver --record --platform ios --name my-journey /path/to/ios-prototype
```

How it works:

1. It injects a **`UIViewController.viewDidAppear` swizzle** into the prototype's `@main` App file: a `QuiverRecorder` enum + a `UIViewController` extension appended to that file, plus a one-line `QuiverRecorder.install()` trigger inside the `App` struct. On each screen appearance the hook logs `QUIVER_NAV|<screen>|` to the unified log under subsystem `quiver.recorder`. Idempotent, restored afterwards — the code is appended to an **existing** file (never a new one) so it compiles without touching Xcode target membership, the same way the static injector works.
2. **Screen identity** is the SwiftUI view type. A pushed `NavigationStack` destination is hosted in a `UIHostingController` whose root view *is* that destination view, so the hook reads the hosting controller's `rootView` type (via `Mirror`) and reduces it to a leaf name (`ModifiedContent<HomeView, …>` → `HomeView`). This works whether or not the prototype uses the typed `NavigationStack(path:)` pattern the static fast-path needs. Container controllers (`UINavigationController`, `UITabBarController`, …) are skipped.
3. It builds the app (`xcodebuild build`, no test target), installs it on a booted Simulator, starts streaming `simctl spawn <udid> log stream` (begun **before** launch — the unified log has no backlog), then launches it.
4. On each appearance event it waits for the screen to settle, captures via `simctl io <udid> screenshot`, and records a `Visit` step plus an edge from the previously-observed screen — in the order you actually navigated.
5. **Single-phase:** every appearance from launch is captured; each unique screen once. Press **Enter** to finish — the graph, viewer, and `.flow` are built and the injected hook is removed (restore runs even on Ctrl-C). The app is **left installed**. Press **SPACE** to capture the current screen as a fallback (in-app `WKWebView` pages, UIKit alerts).

### Options & device selection

- `--module <substring>` — for repos with **more than one** Xcode project/workspace, selects which one to build/record (matched against the project filename). Without it, the first found is used.
- `--name <slug>` / `--title <title>` — names the map and the `.flow` file (same as the static path).
- **Which Simulator:** the recorder uses the first booted iPhone Simulator, or boots the newest available one.

### Known rough edges & open bugs

- **Screen-name fidelity.** Identity is the SwiftUI view type, so well-named screens (`HomeView`) map cleanly, but views wrapped heavily or named generically can produce rough labels. A future `.quiverScreen("Name")` opt-in modifier would give clean names where wanted.
- **Reflection dependency.** Reading a `UIHostingController`'s `rootView` via `Mirror` is best-effort and can change across iOS versions; it falls back to the controller class name.
- **Full-screen screenshots** include the status bar (no cropping yet), like the Android recorder.
- **In-app web views** aren't auto-captured yet (the Android `WebViewClient` hook has no direct UIKit/`WKWebView` analogue here) — use **Space**. External handoffs are still handled by [`--web-jumpoffs`](#web-jump-offs).
- **Verification status (in progress, 2026-06-22).** The on-Simulator pipeline (build → inject → install → launch → swizzle → log-stream → screenshot) is confirmed working. The open problem is **screen identity**: iOS 26 type-erases NavigationStack/sheet destinations to `AnyView`, so the SwiftUI view type can't name the screen. Identity was reworked to **navigation-title-first** (then a deep-reflection fallback that peels `AnyView` storage) — unverified, needs a re-run. Build the package-bearing project with **`--module demo-v2`** for this prototype. Full session log and resume steps: [`plans/native-recorder.md`](plans/native-recorder.md#on-simulator-verification-session-2026-06-22--in-progress-uncommitted-changes-in-srcios-recorderjs).

## Navigation patterns detected

- `NavigationLink`, `NavigationStack` — push navigation
- `TabView` with `.tabItem` — tab navigation
- `.sheet(isPresented:)` / `.sheet(item:)` — modal sheets
- `.fullScreenCover(isPresented:)` / `.fullScreenCover(item:)` — full-screen modals
- `.navigationDestination(for:)` — type-based navigation
- `RowLink`, `HubRowLink` — custom push navigation components
- `WebView(url:)` — web view edges
- `WebLink(url:)` — external Safari links
- `UIApplication.shared.open(URL(string:))` — full handoff to native Safari
- `.webView(URL(string:), ...)` and `.webView(Self.startURL, ...)` — enum-based full-screen covers, with file-local `private static let startURL = URL(...)!` indirection resolved
- `#Preview { … }` blocks and `PreviewProvider` types are ignored: links inside them aren't navigation. A View struct with "Preview" in its name that the app never uses outside preview code (a preview host, such as `ToolbarPreviewHost`) is left off the map. A screen nothing navigates to is still drawn, on the "Not reachable from a start screen" shelf.
- `enum X: ..., WebFlowConfig` — cross-file resolution of `var url: URL { switch self { case .a: URL(...)! } }` bodies, looked up from `activeCover = .caseName` assignments at call sites. Optional `var title: String { ... }` provides labels. The `struct X: WebFlowConfig` form (constructor-bound URL) is skipped because the URL is only known at runtime.

## Requirements

- Xcode installed (with iOS Simulator)
- For screenshots: a `NavigationStack(path:)` in the app (see "How it works")

## Config file (`.quiver.json`)

For screens that auto-detection can't handle — data-dependent UI, custom button components, item-based sheets — you can place a `.quiver.json` file in the prototype root.

```json
{
  "exclude": [
    "SomeEmbeddedComponent",
    "AnotherNonScreen"
  ],
  "overrides": {
    "AppointmentDetailView": {
      "steps": [
        "tap:Appointments",
        "tap:Manage GP appointments",
        "tapContaining:Appointment on"
      ]
    }
  }
}
```

### `exclude`

An array of view names to remove from the graph entirely. Use this for embedded components that the parser picks up as screens but aren't actually navigable destinations.

### `overrides`

A map of view name to custom test steps. Each step is a string in the format `command:arguments`.

| Step | Example | Description |
|---|---|---|
| `tap:Label` | `tap:Appointments` | Tap a button or element matching this label |
| `tapTab:Label:index` | `tapTab:Messages:1` | Tap a tab bar button by label and index (zero-based) |
| `tapContaining:text` | `tapContaining:Appointment on` | Tap the first element whose label contains this text |
| `tapCell:index` | `tapCell:0` | Tap a list cell by index (zero-based) |
| `tapSwitch:index` | `tapSwitch:0` | Tap a toggle/switch by index |
| `swipeLeft:firstCell` | `swipeLeft:firstCell` | Swipe left on the first cell |
| `swipeLeft:index` | `swipeLeft:2` | Swipe left on a cell at a specific index |
| `wait:seconds` | `wait:1.5` | Wait for a number of seconds |

## Web jump-offs

When an iOS prototype hands off to a hosted web prototype (via `WebView`, `UIApplication.shared.open`, a `.webView(...)` cover, or an `enum X: ..., WebFlowConfig` binding), add `--web-jumpoffs` to crawl the linked web journey and splice it into the map. The crawler's screenshots match what the user sees inside the production WKWebView (chrome-stripped via the same CSS the production app injects, viewport-clipped to native portrait dimensions), and a per-page disk cache means a second run against your Android prototype reuses anything this run already captured.

See [Web jump-offs](web-jumpoffs.md) for the full feature reference — detected handoff patterns, config block, allowlist, caching, CLI flags.
