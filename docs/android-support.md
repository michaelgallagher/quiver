# Android / Jetpack Compose support

The tool supports native Android prototypes built with Jetpack Compose + Navigation Compose. It auto-detects Android projects (by looking for `build.gradle.kts` or `settings.gradle.kts` files with an `com.android.application` module) or you can force it with `--platform android`.

```bash
npx quiver /path/to/android-prototype --platform android
```

## How it works

1. Scans for all `.kt` files in the project
2. Parses each file for Jetpack Compose navigation patterns
3. Extracts seed IDs from ViewModel source so parameterized routes can be resolved to real data
4. Builds a directed graph of screens and navigation edges
5. Auto-injects `TestHooks.kt` + a `LaunchedEffect` hook into the app's NavHost file (idempotent, restored afterwards)
6. Generates a temporary `QuiverCapture.kt` instrumented test that navigates to each screen and captures a PNG via `composeTestRule.onRoot().captureToImage()`
7. Builds debug + androidTest APKs, installs them, runs `am instrument` directly on the device, `adb pull`s the PNGs, then uninstalls
8. Generates a static HTML viewer with the graph and screenshots embedded

See [how-it-works.md](how-it-works.md) for the full pipeline.

## Recording a real session (`--record`)

> **Status: experimental — first working version on the `native-recorder` branch.** Builds an end-to-end map, with known rough edges (see below and [`plans/native-recorder.md`](plans/native-recorder.md)).

The static path above maps *what the parser can reach with fabricated seed data*. The recorder instead maps *what you actually do* — you drive the app on a connected device/emulator and Quiver captures each screen you land on. Same output as the web recorder ([`recording.md`](recording.md)): a flow map viewer plus a replayable `.flow` script.

```bash
npx quiver --record --platform android --module demonhsapp2 --name my-journey /path/to/android-prototype
```

How it differs from the static path:

1. Instead of `TestHooks.kt` + `QuiverCapture.kt`, it injects (a) a single `DisposableEffect` into the NavHost file that registers a `NavController.OnDestinationChangedListener`, logging `QUIVER_NAV|<route>|<args>` to logcat (tag `QUIVER`) on each navigation, and (b) a logcat emit into every `WebViewClient.onPageFinished` in the app's source, logging `QUIVER_WEB|<url>|<webViewId>` on each in-app web page load. Both are idempotent and restored afterwards — same contract as the static injection.
2. It builds **only** `:app:assembleDebug` (no androidTest APK — the app runs for real, not under instrumentation), installs it (with `-g` for runtime permissions), and launches it. It temporarily disables Play Protect's adb-install verification (`verifier_verify_adb_installs`) so the "send this app for a security check" prompt doesn't fire, restoring it on exit.
3. The host streams `adb logcat -s QUIVER:I`. On each nav or web-page event it waits for the screen to settle, then captures the device screen via `adb exec-out screencap -p` and records a step plus an edge from the previously-observed screen, in the order you actually navigated.
4. **Single-phase:** every navigation from launch is captured (no Setup/Map split). Each unique screen is captured once. Press **Enter** in the terminal to finish — the graph, viewer, and `.flow` script are then built, and the injected hook is removed (restore runs even on Ctrl-C). **The app is left installed on the device** (the recorder never uninstalls — it's your prototype).

### Web views, overlays & dialogs

The NavController hook fires only on **navigations**. Screens shown another way — a state-driven web-view overlay (e.g. the NHS app's `NHSWebViewState.show(...)`), a Chrome **Custom Tab**, or a dialog — are *not* navigation events.

- **In-app web views:** the recorder also injects a **WebView page-load hook** into every `WebViewClient.onPageFinished` in the app's source. Each page load emits `QUIVER_WEB|<url>|<webViewId>` to logcat (the id is the WebView's instance hash), and the host captures it just like a navigation. The page's **real URL is its node identity**, and each page chains off the previously-observed screen, so a multi-screen web-view journey maps as a **vertical chain** (`launch → page1 → page2 → …`), exactly like native screens — no key press, no fan-out. Revisits to the same URL are captured once (fragment and trailing slash are ignored; the query string is kept so flow steps stay distinct).
- **Each web view anchors to the screen it opened from.** Closing an in-app web view returns to the underlying native screen without firing a navigation, so the `webViewId` is what tells a *new* web-view session from the *next page* of the current one. The first page of each session attaches to the last native screen (and a native navigation after a dismissed web view does too), so opening two web views from the same screen correctly draws both off that screen rather than chaining the second off the first.
- **Chrome Custom Tabs** (external browser) are out of scope for auto-capture — they open a separate browser app the hook can't instrument. Use **Space** to grab the first screen if you want it.
- **Space is now a fallback** for screens neither hook sees (Custom Tabs, dialogs, or a web view the page-load hook couldn't be injected into). Consecutive Space snapshots chain (`snapshot-1 → snapshot-2 → …`) rather than fanning out from one node.

### Options & device selection

- `--module <substring>` — for repos with **more than one** application module, selects which one to build/record (matched case-insensitively against the module path, e.g. `demonhsapp2`). Without it, the first module found is used and a warning tells you how to override.
- `--name <slug>` / `--title <title>` — same as the static path; names the map and the `.flow` file.
- **Which device:** the recorder targets the first ready device in `adb devices`, and says so when there's more than one. Set `ANDROID_SERIAL` to choose (e.g. `ANDROID_SERIAL=emulator-5554 npx quiver --record …`).

### Known rough edges & open bugs

- **First-screen "Android app compatibility" warning.** On Samsung/One UI devices, launching the debug build shows a one-time compatibility warning that has no reliable adb suppression, so it can land in the first screenshot. **Planned fix:** a one-keypress "ready?" gate after launch (dismiss the dialog, reach your start screen, press Enter to begin capturing). Not yet built.
- **Web-view fan-out bug — fixed.** In-app web pages are now auto-captured by an injected `onPageFinished` hook and chained linearly (real URL = identity). The old fan-out only applied to the manual Space path, which now also chains. Chrome Custom Tabs remain Space-only (out of scope for the hook).
- **Full-device screenshots.** `screencap` grabs the whole screen including the status/navigation bars, where the static path's `captureToImage()` captures the Compose tree only. Cropping is not yet applied.
- **Settle timing.** A fixed delay is used before each capture; very fast navigations or long transition animations may capture mid-transition.
- **Dynamic routes in the `.flow`.** Parameterised routes (e.g. `message_detail/{id}`) are written as `Snapshot` steps for replay robustness, mirroring the web recorder.
- **Verification status.** The post-first-run fixes (no-uninstall, Play Protect verifier, manual capture) pass syntax/load checks but have not all been re-run on-device yet.

## Navigation patterns detected

- `NavHost { composable("route") { ... } }` — registered screens become nodes
- `composable("route", arguments = listOf(navArgument("id") { type = NavType.StringType; defaultValue = ... }))` — parameterized routes, with nav-arg types and defaults preserved
- `navController.navigate("route")` — push edges
- `BottomNavItem(...)` / bottom nav bars — tab edges + lateral edges between sibling tabs
- `composable(..., enterTransition = { slideIntoContainer(Up, ...) })` — modal edges
- `openTab(url)` / external URL helpers — safari (external) edges

## Requirements

- Android SDK installed with `adb` on `PATH`
- A running emulator or attached device (`adb devices` shows one in `device` state). Set `ANDROID_SERIAL` to pick a specific one when multiple are attached; Quiver says if that device is attached but unauthorised or offline. If no device is ready, Quiver boots an emulator (the AVD in `ANDROID_AVD`, else `Pixel_9`, else the first) on a free console port, and uses that emulator even if other devices are attached or plugged in while it boots.
- The prototype must build via its own `./gradlew` wrapper
- The prototype must use Jetpack Compose + Navigation Compose (`androidx.navigation:navigation-compose`)
- Instrumented-test dependencies are added for the run if the app module doesn't have them (see below)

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

## What gets injected (and restored)

On each run the tool touches these files in the build copy (or the prototype, when building in place): two in the main source tree, one in its `androidTest` tree, and, if needed, the app module's build file:

| File | Action | Restore |
|---|---|---|
| `app/src/main/java/<pkg>/navigation/TestHooks.kt` | Created if missing — a `@VisibleForTesting` singleton holding the `NavHostController` | Deleted if created by us; left alone if already present |
| `app/src/main/java/<pkg>/navigation/AppNavigation.kt` (or whichever file hosts the `NavHost`) | One `LaunchedEffect(navController) { TestHooks.navController = navController }` line inserted after `val navController = rememberNavController()` | Original restored |
| `app/src/androidTest/java/<pkg>/QuiverCapture.kt` | Generated fresh each run | Deleted |
| `app/build.gradle.kts` (or `build.gradle`) | Only if the module lacks them: `androidTestImplementation` lines for Compose `ui-test-junit4` (through the module's Compose BOM), `androidx.test.ext:junit`, `androidx.test:runner`, Espresso 3.7 and `junit`, marked `[quiver-injected]` | Original restored |

Injections are idempotent — if the prototype already has the hooks (e.g. you kept them from a previous run), the tool detects them and leaves them in place. Animation settings (`window_animation_scale`, etc.) are also saved and restored.

Espresso 3.7 is added because older versions, which Compose's test library pulls in, call `InputManager.getInstance`. Android 16 (API 36) removed that, so on an Android 16 device or emulator every capture test fails. If your prototype declares its own older Espresso, update it to 3.7 or later.

The full test output is saved as `android-instrumentation.log` in the map's folder, and the first test error is printed in the run's log.

## Parameterized routes

Routes like `message_detail/{messageId}` need a concrete value before `navigate()` will render them. The tool resolves each `{placeholder}` in this order:

1. **Config override** — `overrides.<nodeId>.params.<name>` or a fully substituted `overrides.<nodeId>.route`
2. **Declared `defaultValue`** — from the matching `navArgument("name") { defaultValue = ... }` in the `composable(...)` registration (empty-string defaults are ignored because they'd create invalid empty path segments)
3. **Seed ID extracted from the ViewModel** — when the screen's lambda calls something like `vm.getTrustedPerson(id)`, the parser looks for `MutableStateFlow(listOf(TrustedPerson(id = "trusted-1", ...)))` in the ViewModel and uses that ID
4. **Type-aware fallback** — `StringType` → `"1"`, `BoolType` → `"false"`, `Int/LongType` → `"0"`, `FloatType` → `"0.0"`

In practice most routes resolve automatically. Only step 4 is a guess: the screen opens, but probably not on a real record, so it may show nothing or the wrong data. Screens captured with a guess are marked GUESSED ID in the map's panel, with the values used (`captureReason: "guessed-params"`). The coverage summary at the end of the run counts them as "with a problem". Add an override for those, or when you want a specific seed record.

## Config file (`quiver.config.yml`)

Android overrides are simpler than iOS — no tap steps needed, just a concrete route or param values.

```yaml
overrides:
  # Either provide the full route
  message_detail:
    route: "message_detail/demo-msg-1"

  # Or just the params (the tool does the substitution)
  familyCarer/trusted:
    params:
      id: "trusted-2"

  prescriptionPharmacyDetail:
    params:
      pharmacyId: "pharmacy-1"
```

The iOS `steps: [...]` form is ignored on Android; Android's `route` / `params` are ignored on iOS. One config file covers both platforms if a prototype has both.

## Web jump-offs

When an Android prototype hands off to a hosted web prototype (via `openTab`, `InAppBrowser`, `CustomTabsIntent.Builder`, or a `WebFlowConfig(url = ...)` binding), add `--web-jumpoffs` to crawl the linked web journey and splice it into the map. The crawler's screenshots match what the user sees inside the production native InAppBrowser (chrome-stripped, viewport-clipped to native portrait dimensions), and a per-page disk cache means a second run against your iOS prototype reuses anything this run already captured.

See [Web jump-offs](web-jumpoffs.md) for the full feature reference — detected handoff patterns, config block, allowlist, caching, CLI flags.

## Limitations

- **WebView screens**: Compose `onRoot().captureToImage()` captures the Compose tree only. Screens that embed an `AndroidView { WebView(...) }` may show a blank region where the WebView renders. Future work could fall back to UiAutomator for those specific nodes. (For externally-hosted web prototypes linked from the native app, use `--web-jumpoffs` — see above.)
- **Onboarding**: the generated test uses `@BeforeClass` to set the `onboarding/completed` shared-pref to `true` before the activity launches. If your prototype uses a different shared-pref name/key for its onboarding gate, you'll need to adjust — currently this is hardcoded.
- **NavHost anchor**: auto-injection looks for `val navController = rememberNavController()` to place its hook. If the prototype names the controller differently, the tool prints a clear error and leaves the file alone.
