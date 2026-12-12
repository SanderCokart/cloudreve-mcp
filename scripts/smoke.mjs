#!/usr/bin/env node
/**
 * Smoke test: spawn the MCP server over stdio, send `initialize` +
 * `tools/list`, and assert `serverInfo` / the tool list.
 *
 * Modes:
 *   node scripts/smoke.mjs                       local dist/index.js (after `npm run build`)
 *   node scripts/smoke.mjs --tarball <path.tgz>  via `npx --package <path.tgz> cloudreve-mcp`
 *   node scripts/smoke.mjs --spec <npm-spec>     via `npx -y <npm-spec>` (e.g. cloudreve-mcp@latest)
 *
 * For a clean-cache proof of the published name, point npm at an empty cache:
 *   npm_config_cache="$(mktemp -d)" node scripts/smoke.mjs --spec cloudreve-mcp@latest
 * (PowerShell: $env:npm_config_cache = Join-Path $env:TEMP ("npx-" + [guid]::NewGuid()))
 *
 * Dummy CLOUDREVE_* env is sufficient: `loadConfig()` only requires
 * CLOUDREVE_BASE_URL to start and answer initialize/tools/list.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXPECTED_SERVER_NAME = "cloudreve-mcp";
const EXPECTED_TOOLS = ["authorize", "list_files", "cloudreve_execute", "cloudreve_search", "search_files"];

function parseArgs(argv) {
  const out = { mode: "local", spec: null, tarball: null, timeoutMs: 120_000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--local") out.mode = "local";
    else if (a === "--spec") out.mode = "spec", (out.spec = argv[++i]);
    else if (a === "--tarball") out.mode = "tarball", (out.tarball = argv[++i]);
    else if (a === "--timeout-ms") out.timeoutMs = Number(argv[++i]);
    else if (a === "-h" || a === "--help") {
      console.log("Usage: node scripts/smoke.mjs [--local | --spec <npm-spec> | --tarball <path.tgz>] [--timeout-ms <n>]");
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (out.mode === "spec" && !out.spec) throw new Error("--spec requires a value");
  if (out.mode === "tarball" && !out.tarball) throw new Error("--tarball requires a value");
  return out;
}

function quoteWin(arg) {
  return `"${String(arg).replace(/"/g, '\\"')}"`;
}

function buildCommand(opts) {
  if (opts.mode === "local") {
    const entry = path.join(root, "dist", "index.js");
    if (!fs.existsSync(entry)) {
      throw new Error(`${entry} not found — run \`npm run build\` first`);
    }
    return { command: process.execPath, args: [entry], label: `node ${entry}` };
  }
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  if (opts.mode === "tarball") {
    const tarball = path.resolve(opts.tarball);
    if (!fs.existsSync(tarball)) throw new Error(`tarball not found: ${tarball}`);
    return {
      command: npx,
      args: ["-y", `--package=${tarball}`, EXPECTED_SERVER_NAME],
      label: `npx -y --package=${tarball} ${EXPECTED_SERVER_NAME}`,
    };
  }
  return {
    command: npx,
    args: ["-y", opts.spec],
    label: `npx -y ${opts.spec}`,
  };
}

function killTree(child) {
  try { child.stdin?.destroy(); } catch {}
  if (process.platform === "win32" && child.pid) {
    // npx.cmd spawns a child node process; kill the whole tree.
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try { child.kill("SIGTERM"); } catch {}
    setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 2000).unref?.();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { command, args, label } = buildCommand(opts);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cloudreve-smoke-"));
  const env = {
    ...process.env,
    CLOUDREVE_BASE_URL: process.env.CLOUDREVE_BASE_URL || "https://cloud.example.com",
    CLOUDREVE_CLIENT_ID: process.env.CLOUDREVE_CLIENT_ID || "dummy",
    CLOUDREVE_CLIENT_SECRET: process.env.CLOUDREVE_CLIENT_SECRET || "dummy",
    CLOUDREVE_DOWNLOAD_ROOT: process.env.CLOUDREVE_DOWNLOAD_ROOT || path.join(tmpDir, "download"),
    CLOUDREVE_CACHE_ROOT: process.env.CLOUDREVE_CACHE_ROOT || path.join(tmpDir, "cache"),
    CLOUDREVE_TOKEN_STORE: process.env.CLOUDREVE_TOKEN_STORE || path.join(tmpDir, "tokens.json"),
  };

  console.log(`smoke: spawning ${label}`);
  let child;
  if (process.platform === "win32" && opts.mode !== "local") {
    // Spawning .cmd shims directly is rejected on modern Node; go through a shell.
    const line = [command, ...args].map(quoteWin).join(" ");
    child = spawn(line, { shell: true, env });
  } else {
    child = spawn(command, args, { env });
  }

  child.stdin.on("error", () => {}); // EPIPE when the child exits early; handled via exit below
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr = (stderr + d.toString()).slice(-8192);
  });
  child.on("error", (err) => {
    fail(new Error(`failed to spawn ${label}: ${err.message}`));
  });

  const pending = new Map(); // id -> { resolve, reject }
  let exited = null;
  child.on("exit", (code, signal) => {
    exited = { code, signal };
    // Fail fast: if the spawned process (e.g. npx) exits before answering,
    // reject pending requests now instead of hanging until the timeout.
    const err = new Error(
      `server process exited before responding (code=${code}, signal=${signal}): ${stderr.trim() || "(no stderr)"}`,
    );
    for (const [id, { reject }] of pending) {
      pending.delete(id);
      reject(err);
    }
  });

  let buffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(`JSON-RPC error for id ${msg.id}: ${JSON.stringify(msg.error)}`));
        else resolve(msg.result);
      }
    }
  });

  function request(id, method, params) {
    return new Promise((resolve, reject) => {
      if (exited) return reject(new Error(`server exited early (code=${exited.code}): ${stderr.trim()}`));
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  function fail(err) {
    console.error(`smoke: FAIL: ${err.message}`);
    if (stderr.trim()) console.error(`smoke: stderr (tail):\n${stderr.trim()}`);
    if (/EALLOWGIT/.test(stderr)) {
      console.error("smoke: hint: npm refused a git-sourced package (allow-git=none). Use the registry name (cloudreve-mcp) or `npx --allow-git=all -y github:SanderCokart/cloudreve-mcp`.");
    }
    if (/E404|Not Found/.test(stderr)) {
      console.error("smoke: hint: package/version not found on the registry yet. If `npm view cloudreve-mcp versions` shows only 0.0.0-stage, the publish was staged (npm creates that stub placeholder for staged publishing) and has not been approved/completed yet — check `npm stage list` and approve, or publish with an Automation token / --otp.");
    }
    if (/could not determine executable|stub/i.test(stderr)) {
      console.error("smoke: hint: npx could not find the cloudreve-mcp bin — the resolved registry version may be the 0.0.0-stage stub placeholder rather than a real release.");
    }
    killTree(child);
    process.exit(1);
  }

  const timer = setTimeout(() => {
    fail(new Error(`timed out after ${opts.timeoutMs}ms waiting for initialize/tools/list`));
  }, opts.timeoutMs);

  try {
    const init = await request(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "cloudreve-smoke", version: "0.0.0" },
    });
    const serverInfo = init?.serverInfo ?? {};
    if (serverInfo.name !== EXPECTED_SERVER_NAME) {
      throw new Error(`unexpected serverInfo.name: ${JSON.stringify(serverInfo)} (expected "${EXPECTED_SERVER_NAME}")`);
    }
    console.log(`smoke: initialize ok serverInfo=${JSON.stringify(serverInfo)}`);

    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const list = await request(2, "tools/list", {});
    const toolNames = (list?.tools ?? []).map((t) => t.name);
    if (!Array.isArray(list?.tools) || toolNames.length === 0) {
      throw new Error(`tools/list returned no tools: ${JSON.stringify(list)}`);
    }
    for (const expected of EXPECTED_TOOLS) {
      if (!toolNames.includes(expected)) {
        throw new Error(`tools/list missing "${expected}": got ${toolNames.join(", ")}`);
      }
    }
    console.log(`smoke: tools/list ok (${toolNames.length} tools: ${toolNames.join(", ")})`);
    console.log("smoke: PASS");
  } catch (err) {
    clearTimeout(timer);
    fail(err);
  }
  clearTimeout(timer);
  killTree(child);
  // Give the tree a moment to die on Windows before exiting.
  setTimeout(() => process.exit(0), 250);
}

main().catch((err) => {
  console.error(`smoke: FAIL: ${err.message}`);
  process.exit(1);
});
