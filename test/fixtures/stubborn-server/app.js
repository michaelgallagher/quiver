// A prototype server that ignores SIGTERM and starts a child process that
// shares its output, the way a prototype kit's esbuild service does. Used by
// test/stop-server.test.js.
const http = require("http");
const { spawn } = require("child_process");

process.on("SIGTERM", () => {}); // a request it's still serving keeps it up
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
if (process.env.HELPER_PID_FILE) require("fs").writeFileSync(process.env.HELPER_PID_FILE, String(helper.pid));
http.createServer((req, res) => res.end("ok")).listen(process.env.PORT, () => {
  console.log(`Running at http://localhost:${process.env.PORT}`);
});
