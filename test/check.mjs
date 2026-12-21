// 启动两个本地服务器（一个不设白名单，一个只允许一条同步链），然后运行全部测试。
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = mkdtempSync(join(tmpdir(), "brave-sync-"));
const keys = generateKeyPairSync("ed25519");
const id = keys.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex").toUpperCase();
const servers = [];

function start(port, allowed) {
  const args = ["wrangler", "dev", "--port", port, "--inspector-port", port + 1000,
    "--persist-to", join(state, String(port)), "--var", `ALLOWED_CLIENT_IDS:${allowed}`];
  const server = spawn("npx", args.map(String), { stdio: ["ignore", "pipe", "pipe"], detached: true });
  server.log = "";
  server.stdout.on("data", (data) => (server.log += data));
  server.stderr.on("data", (data) => (server.log += data));
  servers.push(server);
  return `http://127.0.0.1:${port}`;
}

async function ready(url) {
  for (let i = 0; i < 300; i++) {
    if (await fetch(url).then((response) => response.ok, () => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${url} did not start:\n${servers.map((server) => server.log).join("\n")}`);
}

let code = 1;
try {
  const open = start(8295, "");
  const closed = start(8296, id);
  await Promise.all([ready(open), ready(closed)]);
  const test = spawn(process.execPath, ["--test", "test/sync.test.mjs"], {
    stdio: "inherit",
    env: {
      ...process.env,
      SYNC_URL: open,
      ALLOWLIST_URL: closed,
      ALLOWLIST_KEY: keys.privateKey.export({ format: "pem", type: "pkcs8" }),
    },
  });
  code = await new Promise((resolve) => test.on("exit", resolve));
} catch (error) {
  console.error(error);
} finally {
  // 负号表示连同子进程一起结束。
  for (const server of servers) try { process.kill(-server.pid); } catch {}
  rmSync(state, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(code ?? 1);
