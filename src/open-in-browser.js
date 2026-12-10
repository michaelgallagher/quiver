/**
 * Open a file or URL in the user's default browser.
 *
 * Runs the platform's opener directly, not through a shell string, so paths
 * with spaces, quotes or `$` are passed through as they are.
 */
const { spawn } = require("child_process");

/**
 * The command and arguments that open target on the given platform.
 * Windows: `start` is a cmd built-in, and treats its first quoted argument as
 * the window title, so an empty title goes first. The target is quoted for
 * cmd, and passed verbatim so Node doesn't quote it again.
 */
function browserCommand(target, platform = process.platform) {
  if (platform === "darwin") return { cmd: "open", args: [target], options: {} };
  if (platform === "win32") {
    // cmd can't take a literal " inside quotes; a URL can carry it encoded.
    const quoted = `"${String(target).replace(/"/g, "%22")}"`;
    return {
      cmd: "cmd.exe",
      args: ["/d", "/c", `start "" ${quoted}`],
      options: { windowsVerbatimArguments: true },
    };
  }
  return { cmd: "xdg-open", args: [target], options: {} };
}

/** Open target without waiting for the browser. Failures are ignored: the path is printed anyway. */
function openInBrowser(target) {
  const { cmd, args, options } = browserCommand(target);
  try {
    const child = spawn(cmd, args, { ...options, stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // ignore
  }
}

module.exports = { openInBrowser, browserCommand };
