import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { ROOT } from "./helpers.js";

const cwd = fileURLToPath(ROOT);
const script = fileURLToPath(new URL("scripts/serve.mjs", ROOT));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a ? a.port : 0;
      s.close((e) => (e ? reject(e) : resolve(port)));
    });
  });
}

test("dev server returns 400 for malformed URL encoding instead of crashing", async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [script], { cwd, env: { ...process.env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server did not start")), 5000);
      child.stdout?.once("data", () => {
        clearTimeout(timer);
        resolve();
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`server exited with ${code}`));
      });
    });
    const res = await fetch(`http://127.0.0.1:${port}/fpm-capacity-planner/%ZZ`);
    assert.equal(res.status, 400);
    await res.arrayBuffer();
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit");
    }
  }
});
