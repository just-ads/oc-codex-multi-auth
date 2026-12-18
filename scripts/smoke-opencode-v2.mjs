// Run after building the plugin packages. Package overrides are directories
// (including unpacked npm packs with dependencies already installed), not npm specs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("..", import.meta.url));
const ids = {
  core: "oc-codex-multi-auth-core",
  server: "oc-codex-multi-auth-server",
  desktop: "oc-codex-multi-auth-desktop",
};
const probeId = "oc-codex-smoke-probe";
const variants = {
  "core-only": ["core"],
  "server-only": ["server"],
  "desktop-only": ["desktop"],
  combined: ["server", "desktop"],
  "combined-explicit-core": ["server", "desktop", "core"],
};
const { values } = parseArgs({ options: {
  cli: { type: "string", default: "/Applications/OpenCode.app/Contents/Resources/opencode-cli" },
  core: { type: "string", default: join(root, "packages/core") },
  server: { type: "string", default: join(root, "packages/server") },
  desktop: { type: "string", default: join(root, "packages/desktop") },
  case: { type: "string" },
  help: { type: "boolean" },
} });

if (values.help) {
  console.log(`Usage: node scripts/smoke-opencode-v2.mjs [--cli /path/to/opencode] [--core DIR] [--server DIR] [--desktop DIR] [--case NAME]
Cases: ${Object.keys(variants).join(", ")}. All run by default.
Requires built package directories with dependencies installed and macOS sandbox-exec.
Checks the real V2 server; does not launch or visually check the Desktop GUI.`);
  process.exit(0);
}

assert.equal(process.platform, "darwin", "This harness uses macOS sandbox-exec to deny non-loopback network access");
assert(isAbsolute(values.cli), "--cli must be an absolute path");
assert(!values.case || Object.hasOwn(variants, values.case), `Unknown case: ${values.case}`);

function sandbox(home) {
  return `(version 1)
  (allow default)
  (deny file-write*)
  (allow file-write* (subpath ${JSON.stringify(home)}) (literal "/dev/null"))
  (deny network*)
  (allow network-bind network-inbound (local ip "localhost:*"))
  (allow network-outbound (remote ip "localhost:*"))`;
}

async function run(name, parts) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "oc-codex-v2-smoke-")));
  let child;
  let exited;
  let logs = "";
  let origin;
  const password = randomUUID();
  try {
    const cwd = join(home, "work");
    const config = join(home, "config");
    const probe = join(home, "probe");
    await Promise.all([cwd, probe, join(config, "opencode")].map((path) => mkdir(path, { recursive: true })));
    // There is no public tool-list HTTP route in V2. Expose only the registry
    // check via a throwaway RPC; never invoke a tool or submit a model request.
    await writeFile(join(probe, "package.json"), JSON.stringify({ name: probeId, type: "module", exports: { ".": "./index.js" } }));
    await writeFile(join(probe, "index.js"), `
import { Rpc } from "@opencode/plugin/rpc";
const probe = Rpc.define({
  id: ${JSON.stringify(probeId)},
  methods: {
    tools: {
      input: { type: "object", additionalProperties: false },
      output: { type: "object", properties: { codexList: { type: "boolean" } }, required: ["codexList"] },
    },
  },
  events: {},
});
export default {
  id: ${JSON.stringify(probeId)},
  async setup(ctx) {
    const rpc = await ctx.rpc.register(probe, {
      tools: async () => ({ codexList: (await ctx.tool.list()).some((tool) => tool.id === "codex-list") }),
    });
    return () => rpc.dispose();
  },
};
`);
    const plugins = [...await Promise.all(parts.map((part) => realpath(resolve(values[part])))), probe];
    await writeFile(join(config, "opencode", "opencode.json"), JSON.stringify({ plugins }));

    child = spawn("/usr/bin/sandbox-exec", ["-p", sandbox(home), values.cli, "--print-logs", "serve", "--hostname", "127.0.0.1", "--port", "0"], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      // Deliberately do not inherit API keys, OpenCode overrides, or proxy settings.
      env: {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: home,
        TMPDIR: `${home}/`,
        XDG_CONFIG_HOME: config,
        XDG_DATA_HOME: join(home, "data"),
        XDG_STATE_HOME: join(home, "state"),
        XDG_CACHE_HOME: join(home, "cache"),
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        OPENCODE_SERVER_PASSWORD: password,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    let spawnError;
    child.on("error", (error) => { spawnError = error; });
    exited = new Promise((done) => child.once("close", done));
    for (const output of [child.stdout, child.stderr]) {
      output.setEncoding("utf8");
      output.on("data", (chunk) => {
        logs = (logs + chunk).slice(-8000);
        origin ??= logs.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
      });
    }
    const until = Date.now() + 30_000;
    while (!origin && Date.now() < until) {
      if (spawnError) throw spawnError;
      if (child.exitCode !== null || child.signalCode !== null) break;
      await delay(50);
    }
    assert(origin, "OpenCode did not announce its loopback address");
    const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
    async function request(path, body) {
      const response = await fetch(`${origin}${path}`, {
        headers: { authorization, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        method: body === undefined ? "GET" : "POST",
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      assert.match(response.headers.get("content-type") ?? "", /^application\/json\b/, `${path}: expected JSON (HTTP ${response.status})`);
      return { status: response.status, value: await response.json() };
    }
    async function ok(path, body) {
      const { status, value } = await request(path, body);
      assert.equal(status, 200, `${path}: ${value.type ?? value._tag ?? "unexpected HTTP status"}`);
      return value;
    }

    const info = await ok("/api/info");
    assert.match(info.version, /^2\./, "Expected OpenCode V2");
    assert.equal(info.pid, child.pid, "Connected to the wrong server process");
    const expected = parts.map((part) => ids[part]).sort();
    const known = new Set(Object.values(ids));
    const activationDeadline = Date.now() + 30_000;
    let entries;
    do {
      const list = await ok("/api/plugin");
      assert.equal(list.location.directory, cwd, "Connected to the wrong workspace");
      entries = list.data.filter((plugin) => known.has(plugin.id) || plugin.id === probeId);
      if ([...expected, probeId].every((id) => entries.some((plugin) => plugin.id === id && plugin.state.status === "active"))) break;
      await delay(100);
    } while (Date.now() < activationDeadline);
    assert.deepEqual(entries.map(({ id, state }) => `${id}:${state.status}`).sort(),
      [...expected, probeId].map((id) => `${id}:active`).sort(), "Unexpected plugin IDs or activation states");
    assert.deepEqual(entries.filter(({ features }) => features.gui).map(({ id }) => id),
      parts.includes("desktop") ? [ids.desktop] : [], "Only Desktop should export a GUI entry");

    const { data: openai } = await ok("/api/integration/openai");
    assert.deepEqual(openai.connections, [], "OpenAI must have no connections in the isolated workspace");
    const primary = openai.methods.filter((method) => method.id === "codex-multi-0");
    assert.equal(primary.length, 1, "Expected one Core OAuth method");
    assert.equal(primary[0].type, "oauth");
    assert.equal(primary[0].label, "Codex OAuth (Add account — ChatGPT Plus/Pro)");
    assert.deepEqual((await ok("/api/credential")).data, [], "Expected an empty credential store");
    const tools = await ok(`/api/rpc/${probeId}/tools`, { input: {} });
    assert.equal(tools.output.codexList, parts.includes("server"), "Only Server should register codex-list");

    const quotaPath = `/api/rpc/${ids.desktop}/quota`;
    if (parts.includes("desktop")) {
      const quota = await ok(quotaPath, { input: { refresh: false } });
      assert.deepEqual(quota.output, { accounts: [], stale: false }, "Expected a read-only, empty Desktop quota result");
      const gui = await ok(`/api/plugin/gui?id=${ids.desktop}`);
      if (Number(info.version.split(".")[1]) >= 6) {
        const directory = await realpath(join(values.desktop, "gui"));
        assert.equal(gui.data.directory, directory, "Expected the Rune GUI directory");
        assert.equal(gui.data.manifest, join(directory, "plugin.toml"), "Expected the Rune GUI manifest");
        assert.match(await readFile(join(directory, "init.js"), "utf8"), /\bdefineWindow\(/);
      } else {
        assert.equal(typeof gui.data.code, "string", "Expected the built Electron GUI bundle");
        assert(gui.data.code.length > 0, "Desktop GUI bundle is empty");
      }
    } else {
      const quota = await request(quotaPath, { input: { refresh: false } });
      assert.equal(quota.status, 400);
      assert.equal(quota.value.type, "rpc.unavailable", "Only Desktop should expose quota RPC");
    }

    console.log(`PASS ${name} (OpenCode ${info.version})`);
  } catch (error) {
    console.error(`FAIL ${name}: ${error.message}`);
    if (logs) console.error(logs.trim().replaceAll(password, "[redacted]"));
    process.exitCode = 1;
  } finally {
    if (child) {
      child.kill();
      const force = setTimeout(() => child.kill("SIGKILL"), 2000);
      try { await exited; } finally { clearTimeout(force); }
    }
    await rm(home, { recursive: true, force: true });
  }
}

for (const [name, parts] of Object.entries(variants)) {
  if (!values.case || values.case === name) await run(name, parts);
}
