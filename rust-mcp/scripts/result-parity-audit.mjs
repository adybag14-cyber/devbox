import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, "..", "..");
const serverPath = path.join(projectRoot, "src", "server.js");
const binaryPath = process.env.DEVBOX_MCP_TEST_BINARY || path.join(projectRoot, "rust-mcp", "target", "debug", process.platform === "win32" ? "devbox-mcp.exe" : "devbox-mcp");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fetchHealthBefore = async (url, deadline) => {
  const remainingMs = Math.max(1, deadline - Date.now());
  const signal = AbortSignal.timeout(Math.min(1_000, remainingMs));
  const response = await fetch(url, { signal });
  const body = await response.text();
  return { ok: response.ok, body };
};

const closeAuditSides = async (jsSide, rustSide) => {
  const results = await Promise.allSettled([
    jsSide?.close?.(),
    rustSide?.close?.(),
  ]);
  const failures = results
    .map((result, index) => ({ result, side: index === 0 ? "JavaScript" : "Rust" }))
    .filter(({ result }) => result.status === "rejected")
    .map(({ result, side }) => new Error(`${side} audit cleanup failed: ${result.reason?.stack || result.reason}`));
  if (failures.length > 0) {
    throw new AggregateError(failures, "One or more result-parity audit sides failed cleanup.");
  }
};

{
  let rustClosed = false;
  await assert.rejects(
    closeAuditSides(
      { close: async () => { throw new Error("synthetic JS cleanup failure"); } },
      { close: async () => { rustClosed = true; } },
    ),
    /result-parity audit sides failed cleanup/u,
  );
  assert.equal(rustClosed, true, "Rust cleanup must run even when JavaScript cleanup rejects");
}
const fixtureRoot = await mkdtemp(path.join(os.tmpdir(), "devbox-result-fixture-"));
const jsStateRoot = await mkdtemp(path.join(os.tmpdir(), "devbox-result-js-state-"));
const rustStateRoot = await mkdtemp(path.join(os.tmpdir(), "devbox-result-rust-state-"));
const ghConfigRoot = await mkdtemp(path.join(os.tmpdir(), "devbox-result-gh-config-"));
await mkdir(path.join(fixtureRoot, "nested"), { recursive: true });
await writeFile(path.join(fixtureRoot, "alpha.txt"), "alpha\nbeta\n", "utf8");
await writeFile(path.join(fixtureRoot, "nested", "bravo.txt"), "needle Alpha\nsecond line\n", "utf8");
await writeFile(path.join(fixtureRoot, "bytes.bin"), Buffer.from([0, 1, 2, 3, 250, 251, 252, 253]));
await writeFile(path.join(fixtureRoot, "large-write.bin"), Buffer.from("12345"));
await writeFile(path.join(fixtureRoot, "host-large-write.bin"), Buffer.from("12345"));

const commonEnv = {
  MCP_AUTH_MODE: "none",
  PUBLIC_BASE_URL: "",
  DEVBOX_RUNTIME_MODE: "host",
  ENABLE_HOST_EXEC: "true",
  HOST_SEARCH_BACKEND: "js",
  MAX_TEXT_OUTPUT_CHARS: "4000000",
  MAX_COMMAND_OUTPUT_CHARS: "65536",
  MAX_MCP_TRANSFER_CHARS: "4000000",
  HOST_WORKSPACE_PATH: fixtureRoot,
  HOST_DEFAULT_WORKDIR: fixtureRoot,
  DEVBOX_WORKSPACE_PATH: fixtureRoot,
  MCP_JOBS_ROOT: path.join(jsStateRoot, "jobs"),
  MCP_EXEC_SLOT_ROOT: path.join(jsStateRoot, "slots"),
  GH_CONFIG_DIR: ghConfigRoot,
  GH_TOKEN: "",
  GITHUB_TOKEN: "",
  GH_ENTERPRISE_TOKEN: "",
  GITHUB_ENTERPRISE_TOKEN: "",
  GIT_CONFIG_GLOBAL: path.join(ghConfigRoot, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "0",
  DEVBOX_AUTO_START: "false",
};
Object.assign(process.env, commonEnv);

const reservePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.unref();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    server.close((error) => error ? reject(error) : resolve(address.port));
  });
});

const startJs = async () => {
  const source = (await readFile(serverPath, "utf8"))
    .replace(/export \{ app \};/, "export { app, buildServer };")
    .replace(
      /const projectRoot = path\.resolve\(path\.dirname\(fileURLToPath\(import\.meta\.url\)\), "\.\."\);/,
      `const projectRoot = ${JSON.stringify(jsStateRoot)};`,
    );
  assert.match(source, /export \{ app, buildServer \};/);
  assert.ok(source.includes(`const projectRoot = ${JSON.stringify(jsStateRoot)};`));
  const instrumentedPath = path.join(path.dirname(serverPath), `.result-parity-server-${process.pid}-${Date.now()}.mjs`);
  await writeFile(instrumentedPath, source, "utf8");
  let server;
  let client;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (client) await client.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    await rm(instrumentedPath, { force: true });
  };
  try {
    const module = await import(`${pathToFileURL(instrumentedPath).href}?audit=${Date.now()}`);
    server = module.buildServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "js-result-parity", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return { client, close };
  } catch (error) {
    await close();
    throw error;
  }
};

const startRust = async () => {
  const port = await reservePort();
  let stderr = "";
  const server = spawn(binaryPath, [], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...commonEnv,
      DEVBOX_PROJECT_ROOT: rustStateRoot,
      MCP_JOBS_ROOT: path.join(rustStateRoot, "jobs"),
      MCP_EXEC_SLOT_ROOT: path.join(rustStateRoot, "slots"),
      HOST: "127.0.0.1",
      PORT: String(port),
    },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  server.stderr.setEncoding("utf8");
  server.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-12000); });
  const exited = new Promise((resolve, reject) => {
    server.once("error", reject);
    server.once("exit", (code, signal) => resolve({ code, signal }));
  });
  const baseUrl = new URL(`http://127.0.0.1:${port}/`);
  let client;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (client) await client.close().catch(() => {});
    if (server.exitCode === null && server.signalCode === null) {
      server.kill();
      await Promise.race([exited.catch(() => null), sleep(5000)]);
      if (server.exitCode === null && server.signalCode === null) {
        server.kill("SIGKILL");
        await Promise.race([exited.catch(() => null), sleep(1000)]);
      }
    }
  };
  try {
    const deadline = Date.now() + 30000;
    let ready = false;
    while (Date.now() < deadline) {
      const early = await Promise.race([exited.then((result) => ({ result })), sleep(100).then(() => null)]);
      if (early) throw new Error(`Rust server exited ${JSON.stringify(early.result)}\n${stderr}`);
      try {
        const health = await fetchHealthBefore(new URL("healthz", baseUrl), deadline);
        if (health.ok && health.body === "ok") {
          ready = true;
          break;
        }
      } catch {}
    }
    if (!ready) throw new Error(`Rust server failed readiness\n${stderr}`);
    client = new Client({ name: "rust-result-parity", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(baseUrl));
    return { client, close };
  } catch (error) {
    await close();
    throw error;
  }
};

const terminalStatuses = new Set(["succeeded", "failed", "cancelled", "timed_out", "interrupted"]);

const volatileTimingKeys = new Set([
  "waited_ms", "waitedMs", "queue_wait_ms", "elapsed_ms", "elapsedMs",
  "average_queue_wait_ms", "max_queue_wait_ms",
  "startedAtUtc", "completedAtUtc", "createdAtUtc", "updatedAtUtc", "UpdatedAtUtc", "sampledAtUtc",
  "queuedAtUtc", "mtimeUtc", "heartbeatAgeMs", "queueWaitMs", "capture_queue_wait_ms",
]);

const normalizeJobIds = (value) => typeof value === "string"
  ? value
      .replaceAll(jsStateRoot, "<state>")
      .replaceAll(rustStateRoot, "<state>")
      .replace(/job-[A-Za-z0-9_-]+/g, "<job>")
      .replace(/(?:[/\\][^/\\]+)*[/\\]devbox-macos-window-capture-[^/\\]+[/\\]devbox-window-query\.swift/g, "<capture>/devbox-window-query.swift")
  : value;

const stable = (value, pathParts = []) => {
  if (Array.isArray(value)) return value.map((item) => stable(item, pathParts));
  if (typeof value === "string") return normalizeJobIds(value);
  if (typeof value === "string") return normalizeJobIds(value);
  if (typeof value === "number" && pathParts.includes("performance")) return "<metric>";
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    if (["pid", "runnerPid", "childPid", "runnerProcessInstance", "childProcessInstance", "processInstance"].includes(key)) continue;
    if (volatileTimingKeys.has(key) && item !== null) {
      out[key] = "<timing>";
      continue;
    }
    out[key] = stable(item, [...pathParts, key]);
  }
  return out;
};

const normalizeTextValue = (value, pathParts = []) => {
  if (Array.isArray(value)) return value.map((item) => normalizeTextValue(item, pathParts));
  if (typeof value === "string") return normalizeJobIds(value);
  if (typeof value === "number" && pathParts.includes("performance")) return "<metric>";
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const item = value[key];
    if (["pid", "runnerPid", "childPid", "runnerProcessInstance", "childProcessInstance", "processInstance"].includes(key)) continue;
    if (volatileTimingKeys.has(key) && item !== null) {
      out[key] = "<timing>";
      continue;
    }
    out[key] = normalizeTextValue(item, [...pathParts, key]);
  }
  return out;
};


const calls = [
  ["devbox_read_file", { path: path.join(fixtureRoot, "alpha.txt"), max_bytes: 64 }],
  ["devbox_read_large_file", { path: path.join(fixtureRoot, "bytes.bin"), offset_bytes: 2, max_bytes: 4 }],
  ["devbox_list_files", { path: fixtureRoot, recursive: true, max_depth: 3, max_entries: 30, timeout_seconds: 10 }],
  ["devbox_search_files", { pattern: "needle", path: fixtureRoot, case_sensitive: false, max_matches: 20, max_depth: 4, timeout_seconds: 10 }],
  ["windows_host_inspect_file", { path: path.join(fixtureRoot, "alpha.txt"), working_dir: fixtureRoot, max_bytes: 64 }],
  ["devbox_wait", { seconds: 0.05, reason: "result-parity" }],
  ["host_status", {}],
  ["devbox_run_program", { program: "git", args: ["--version"], working_dir: fixtureRoot, output_mode: "head", max_output_chars: 2000 }],
  ["devbox_exec_readonly", { command: "Write-Output 'RESULT_PARITY_READONLY'", working_dir: fixtureRoot, output_mode: "head", max_output_chars: 2000 }],
  ["devbox_exec", { command: "Write-Output 'RESULT_PARITY_EXEC'", working_dir: fixtureRoot, output_mode: "head", max_output_chars: 2000 }],
  ["host_exec", { command: "Write-Output 'RESULT_PARITY_HOST'", working_dir: fixtureRoot, output_mode: "head", max_output_chars: 2000 }],
  ["windows_host_exec", { command: "Write-Output 'RESULT_PARITY_WINDOWS_ALIAS'", working_dir: fixtureRoot, output_mode: "head", max_output_chars: 2000 }],
  ["host_run_program", { program: "git", args: ["--version"], working_dir: fixtureRoot, output_mode: "head", max_output_chars: 2000 }],
  ["windows_host_run_program", { program: "git", args: ["--version"], working_dir: fixtureRoot, output_mode: "head", max_output_chars: 2000 }],
  ["windows_host_status", {}],
  ["devbox_wait_for_file", { path: path.join(fixtureRoot, "alpha.txt"), should_exist: true, min_bytes: 5, stable_ms: 0, timeout_seconds: 1, poll_ms: 50 }],
  ["devbox_write_file", { path: path.join(fixtureRoot, "written.txt"), content: "written\n", append: false, create_dirs: true }],
  ["devbox_write_large_file", { path: path.join(fixtureRoot, "large-write.bin"), content_base64: "SEVMTE8=", append: false, create_dirs: true }],
  ["windows_host_read_large_file", { path: path.join(fixtureRoot, "bytes.bin"), working_dir: fixtureRoot, offset_bytes: 1, max_bytes: 5 }],
  ["windows_host_write_large_file", { path: path.join(fixtureRoot, "host-large-write.bin"), working_dir: fixtureRoot, content_base64: "V09STEQ=", append: false, create_dirs: true }],
  ["devbox_read_file", { path: path.join(fixtureRoot, "missing.txt"), max_bytes: 64 }],
  ["devbox_run_program", { program: "definitely-not-allowlisted", args: [], working_dir: fixtureRoot, output_mode: "tail", max_output_chars: 2000 }],
  ["devbox_run_program", { program: "git", args: ["definitely-not-a-git-command"], working_dir: fixtureRoot, output_mode: "tail", max_output_chars: 4000 }],
  ["devbox_github_auth_status", {}],
  ["devbox_sync_github_auth_from_host", {}],
  ["host_capture_window", { pid: Number.MAX_SAFE_INTEGER, quality: 80, include_process_tree: false }],
  ["host_capture_program", { pid: Number.MAX_SAFE_INTEGER, quality: 80, include_process_tree: false }],
  ["windows_host_capture_program", { pid: Number.MAX_SAFE_INTEGER, quality: 80, include_process_tree: false }],
  ["devbox_status", {}],
  ["devbox_stop", {}],
  ["devbox_start", {}],
  ["devbox_restart", {}],
  ["devbox_recreate", {}],
];

const normalizeImplementationDiagnostics = (name, value) => {
  if (!value || typeof value !== "object") return value;
  const cloned = structuredClone(value);
  const data = cloned?.data;
  if (!data || typeof data !== "object") return cloned;
  for (const key of ["runnerProcessInstance", "childProcessInstance", "processInstance"]) delete data[key];
  if (name === "devbox_job_status" && terminalStatuses.has(data.status)) {
    // Independent maintenance passes can decorate either terminal journal first.
    // Their timestamp and JS disk-accounting cache do not change the job result.
    // Keep malformed values visible and preserve an actual compaction (true).
    if (typeof data.maintenanceReconciledAtUtc === "string"
      && Number.isFinite(Date.parse(data.maintenanceReconciledAtUtc))) {
      delete data.maintenanceReconciledAtUtc;
    }
    if (typeof data.maintenanceBytes === "number"
      && Number.isSafeInteger(data.maintenanceBytes) && data.maintenanceBytes >= 0) {
      delete data.maintenanceBytes;
    }
    if (!Object.hasOwn(data, "legacyLogsCompacted")) data.legacyLogsCompacted = false;
  }
  if (name !== "devbox_status") return cloned;
  for (const key of [
    "capabilities",
    "activeRequests",
    "activeRequestsIncludingCurrent",
    "backgroundTasks",
    "usageTelemetry",
    "jobMaintenance",
    "processProbe",
    "executionStore",
    "jobQuota",
    "degradedSubsystems",
    "operationalWarnings",
    "versions",
    "versionsCached",
  ]) delete data[key];
  if (data.execution && typeof data.execution === "object") {
    delete data.execution.global_queued;
    delete data.execution.global_queued_by_class;
  }
  if (data.performance && typeof data.performance === "object") {
    delete data.performance.cachedAgeMs;
    delete data.performance.stale;
  }
  if (data.performance?.eventLoop) {
    delete data.performance.eventLoop.sampleCount;
    delete data.performance.eventLoop.oneMinute;
    delete data.performance.eventLoop.fiveMinute;
  }
  if (data.performance?.process?.memory) {
    delete data.performance.process.memory.private;
    delete data.performance.process.memory.allocator;
  }
  if (data.performance?.process) {
    delete data.performance.process.platform;
    delete data.performance.process.cpuTotalMs;
  }
  return cloned;
};

const normalizeText = (name, result) => (result.content || []).map((entry) => {
  if (entry.type !== "text") return { type: entry.type };
  let text = normalizeJobIds(entry.text);
  const split = text.indexOf("\n\n");
  if (split >= 0) {
    const summary = text.slice(0, split);
    const raw = text.slice(split + 2);
    try {
      const parsed = JSON.parse(raw);
      const normalized = normalizeImplementationDiagnostics(name, { data: parsed }).data;
      return { type: "text", text: `${summary}\n\n${JSON.stringify(normalizeTextValue(normalized), null, 2)}` };
    } catch {}
  }
  text = text
    .replace(/"waited_ms": \d+/g, '"waited_ms": <timing>')
    .replace(/"waitedMs": \d+/g, '"waitedMs": <timing>')
    .replace(/"queue_wait_ms": \d+/g, '"queue_wait_ms": <timing>')
    .replace(/"queueWaitMs": \d+(?:\.\d+)?/g, '"queueWaitMs": <timing>')
    .replace(/"heartbeatAgeMs": \d+(?:\.\d+)?/g, '"heartbeatAgeMs": <timing>')
    .replace(/"elapsed_ms": \d+/g, '"elapsed_ms": <timing>');
  return { type: "text", text };
});

const normalizedResult = (name, result) => ({
  isError: result.isError ?? false,
  structuredContent: stable(normalizeImplementationDiagnostics(name, result.structuredContent)),
  content: normalizeText(name, result),
});

// Exercise both structured and rendered JSON through the real audit comparator.
// This reproduces maintenance landing between the two terminal-status reads.
{
  const data = {
    status: "cancelled", runnerAlive: false, exitCode: null,
    error: "Job cancelled by request.",
    logs: { stdout: { totalBytes: 0 }, stderr: { totalBytes: 0 } },
  };
  const result = (job) => ({
    structuredContent: { ok: true, data: job },
    content: [{ type: "text", text: `Job status.\n\n${JSON.stringify(job)}` }],
  });
  const normalized = (job, name = "devbox_job_status") => normalizedResult(name, result(job));
  const maintained = {
    ...data, legacyLogsCompacted: false,
    maintenanceReconciledAtUtc: "2026-12-05T16:00:00.000Z",
  };
  for (const status of terminalStatuses) {
    assert.deepEqual(normalized({ ...data, status }), normalized({ ...maintained, status }),
      `Maintenance timing must not change a ${status} result`);
  }
  assert.deepEqual(normalized(data), normalized({ ...maintained, maintenanceBytes: 2048 }));
  assert.deepEqual(normalized(maintained), normalized({
    ...maintained, maintenanceReconciledAtUtc: "2026-12-05T16:01:00.000Z",
  }));
  for (const change of [
    { legacyLogsCompacted: true }, { legacyLogsCompacted: null },
    { maintenanceReconciledAtUtc: "invalid" }, { maintenanceBytes: -1 }, { maintenanceBytes: 0.5 },
    { status: "failed" }, { runnerAlive: true }, { childAlive: true },
    { terminationPending: true }, { exitCode: 1 }, { error: "Different failure." },
    { logs: { stdout: { totalBytes: 1 }, stderr: { totalBytes: 0 } } },
  ]) {
    assert.notDeepEqual(normalized(data), normalized({ ...maintained, ...change }),
      `Observable job difference must survive: ${JSON.stringify(change)}`);
  }
  assert.notDeepEqual(normalized({ ...data, status: "running" }),
    normalized({ ...maintained, status: "running" }));
  assert.notDeepEqual(normalized(data, "unrelated_tool"),
    normalized(maintained, "unrelated_tool"));
  assert.equal(Object.hasOwn(data, "legacyLogsCompacted"), false,
    "Normalization must not mutate the source result");
  assert.equal(maintained.maintenanceReconciledAtUtc, "2026-12-05T16:00:00.000Z");
}

const normalizedCaptureResult = (result) => {
  const structured = structuredClone(result.structuredContent || {});
  if (structured.data && typeof structured.data === "object") {
    delete structured.data.bytes;
    delete structured.data.sha256;
    for (const key of [
      "print_window_mean_luma",
      "print_window_luma_range",
      "print_window_near_black_ratio",
      "print_window_interior_mean_luma",
      "print_window_interior_near_black_ratio",
      "candidate_pid_count",
    ]) {
      if (Object.hasOwn(structured.data, key)) structured.data[key] = "<capture-metric>";
    }
  }
  return {
    isError: result.isError ?? false,
    structuredContent: stable(structured),
    content: (result.content || []).map((entry) => entry.type === "image"
      ? { type: "image", mimeType: entry.mimeType }
      : { type: entry.type, summary: structured.summary }),
  };
};

let js;
let rust;
let primaryError;
let sideCleanupError;
let directoryFailures = [];
const ownedJobs = [];
const startOwnedJob = async (side, name, args) => {
  const result = await side.client.callTool({ name, arguments: args });
  const id = result.structuredContent?.data?.id;
  if (id) ownedJobs.push({ client: side.client, id });
  return result;
};
const reconcileOwnedJobs = async () => {
  const outcomes = await Promise.allSettled(ownedJobs.map(async ({ client, id }) => {
    let result = await client.callTool({
      name: "devbox_job_status", arguments: { job_id: id, wait_seconds: 0, terminal_only: false },
    });
    if (!terminalStatuses.has(result.structuredContent?.data?.status) || result.structuredContent?.data?.runnerAlive) {
      await client.callTool({ name: "devbox_job_cancel", arguments: { job_id: id } });
      const deadline = Date.now() + 20000;
      do {
        result = await client.callTool({
          name: "devbox_job_status", arguments: { job_id: id, wait_seconds: 1, terminal_only: true },
        });
        if (terminalStatuses.has(result.structuredContent?.data?.status)
          && !result.structuredContent?.data?.runnerAlive) break;
        await sleep(100);
      } while (Date.now() < deadline);
    }
    assert(terminalStatuses.has(result.structuredContent?.data?.status) && !result.structuredContent?.data?.runnerAlive,
      `Owned parity fixture job did not terminate: ${JSON.stringify(result)}`);
  }));
  const failures = outcomes.filter(result => result.status === "rejected").map(result => result.reason);
  if (failures.length) throw new AggregateError(failures, "Owned parity fixture job cleanup failed");
};
const differences = [];
let comparedCalls = 0;
const compareResults = (name, jsResult, rustResult) => {
  comparedCalls += 1;
  if (name === "devbox_sync_github_auth_from_host" && jsResult.isError === true && rustResult.isError === true) {
    return;
  }
  const a = normalizedResult(name, jsResult);
  const b = normalizedResult(name, rustResult);
  if (JSON.stringify(a) !== JSON.stringify(b)) differences.push({ name, js: a, rust: b });
};

const compareCaptureResults = (name, jsResult, rustResult) => {
  comparedCalls += 1;
  const a = normalizedCaptureResult(jsResult);
  const b = normalizedCaptureResult(rustResult);
  if (JSON.stringify(a) !== JSON.stringify(b)) differences.push({ name, js: a, rust: b });
};

try {
  js = await startJs();
  rust = await startRust();
  for (const [name, args] of calls) {
    const hostWrite = name === "windows_host_write_large_file";
    if (hostWrite) await writeFile(args.path, "12345");
    let jsResult = await js.client.callTool({ name, arguments: args });
    if (hostWrite) {
      assert.equal((await readFile(args.path)).toString("base64"), args.content_base64,
        "JavaScript host alias must write to the requested native path");
      await writeFile(args.path, "12345");
    }
    let rustResult = await rust.client.callTool({ name, arguments: args });
    if (hostWrite) {
      assert.equal((await readFile(args.path)).toString("base64"), args.content_base64,
        "native host alias must write to the requested native path");
    }
    if (name === "devbox_status") {
      // Both services sample scheduler counters asynchronously. Compare their
      // eventual observable state after prior calls, retaining every counter in
      // the oracle instead of treating an old cache sample as a regression.
      const deadline = Date.now() + 5_000;
      while (JSON.stringify(normalizedResult(name, jsResult)) !== JSON.stringify(normalizedResult(name, rustResult))
        && Date.now() < deadline) {
        await sleep(100);
        [jsResult, rustResult] = await Promise.all([
          js.client.callTool({ name, arguments: args }),
          rust.client.callTool({ name, arguments: args }),
        ]);
      }
    }
    compareResults(name, jsResult, rustResult);
  }

  if (process.env.RUST_MCP_RESULT_SKIP_DISPLAY !== "1") {
    for (const name of ["host_capture_display", "windows_host_capture_display"]) {
      const jsResult = await js.client.callTool({ name, arguments: { quality: 80 } });
      const rustResult = await rust.client.callTool({ name, arguments: { quality: 80 } });
      compareCaptureResults(name, jsResult, rustResult);
    }
  }

  if (process.env.RUST_MCP_RESULT_CAPTURE_PID) {
    const capturePid = Number.parseInt(process.env.RUST_MCP_RESULT_CAPTURE_PID, 10);
    assert.ok(Number.isInteger(capturePid) && capturePid > 0);
    for (const name of ["host_capture_window", "host_capture_program", "windows_host_capture_program"]) {
      const args = { pid: capturePid, quality: 80, include_process_tree: true };
      const jsResult = await js.client.callTool({ name, arguments: args });
      const rustResult = await rust.client.callTool({ name, arguments: args });
      compareCaptureResults(name, jsResult, rustResult);
    }
  }

  const shellArgs = {
    command: "node -e \"console.log('RESULT_PARITY_JOB')\"",
    working_dir: fixtureRoot,
    timeout_seconds: 30,
    read_only: true,
    resource_class: "light",
  };
  const jsShellStart = await startOwnedJob(js, "devbox_exec_start", shellArgs);
  const rustShellStart = await startOwnedJob(rust, "devbox_exec_start", shellArgs);
  compareResults("devbox_exec_start", jsShellStart, rustShellStart);
  const jsShellId = jsShellStart.structuredContent?.data?.id;
  const rustShellId = rustShellStart.structuredContent?.data?.id;
  assert.ok(jsShellId && rustShellId);
  const jsShellDone = await js.client.callTool({ name: "devbox_job_status", arguments: { job_id: jsShellId, wait_seconds: 10, terminal_only: true } });
  const rustShellDone = await rust.client.callTool({ name: "devbox_job_status", arguments: { job_id: rustShellId, wait_seconds: 10, terminal_only: true } });
  compareResults("devbox_job_status", jsShellDone, rustShellDone);
  const jsShellLogs = await js.client.callTool({ name: "devbox_job_logs", arguments: { job_id: jsShellId, max_chars: 5000 } });
  const rustShellLogs = await rust.client.callTool({ name: "devbox_job_logs", arguments: { job_id: rustShellId, max_chars: 5000 } });
  compareResults("devbox_job_logs", jsShellLogs, rustShellLogs);

  const programArgs = {
    program: "node",
    args: ["-e", "setTimeout(()=>{},60000)"],
    working_dir: fixtureRoot,
    timeout_seconds: 60,
    resource_class: "light",
  };
  const jsProgramStart = await startOwnedJob(js, "devbox_run_program_start", programArgs);
  const rustProgramStart = await startOwnedJob(rust, "devbox_run_program_start", programArgs);
  compareResults("devbox_run_program_start", jsProgramStart, rustProgramStart);
  const jsProgramId = jsProgramStart.structuredContent?.data?.id;
  const rustProgramId = rustProgramStart.structuredContent?.data?.id;
  assert.ok(jsProgramId && rustProgramId);
  const waitUntilRunning = async (client, jobId) => {
    // This waits for fixture setup, not the one-second wait measured below.
    // Windows CI can spend more than five seconds launching a detached worker.
    const deadline = Date.now() + 30000;
    let result;
    while (Date.now() < deadline) {
      result = await client.callTool({ name: "devbox_job_status", arguments: { job_id: jobId, wait_seconds: 0, terminal_only: false } });
      if (result.structuredContent?.data?.status === "running") return result;
      if (result.isError || terminalStatuses.has(result.structuredContent?.data?.status)) break;
      await sleep(100);
    }
    const logs = await client.callTool({ name: "devbox_job_logs", arguments: { job_id: jobId, max_chars: 4000 } });
    throw new Error(`Job ${jobId} did not reach running state: ${JSON.stringify({ result, logs })}`);
  };
  const [jsRunning, rustRunning] = await Promise.all([
    waitUntilRunning(js.client, jsProgramId),
    waitUntilRunning(rust.client, rustProgramId),
  ]);
  compareResults("devbox_job_status", jsRunning, rustRunning);
  if (process.argv.includes("--verify-failure-cleanup")) throw new Error("SYNTHETIC_PARITY_FIXTURE_FAILURE");
  const [jsWaitTimeout, rustWaitTimeout] = await Promise.all([
    js.client.callTool({ name: "devbox_job_status", arguments: { job_id: jsProgramId, wait_seconds: 1, terminal_only: false } }),
    rust.client.callTool({ name: "devbox_job_status", arguments: { job_id: rustProgramId, wait_seconds: 1, terminal_only: false } }),
  ]);
  compareResults("devbox_job_status", jsWaitTimeout, rustWaitTimeout);
  const [jsCancel, rustCancel] = await Promise.all([
    js.client.callTool({ name: "devbox_job_cancel", arguments: { job_id: jsProgramId } }),
    rust.client.callTool({ name: "devbox_job_cancel", arguments: { job_id: rustProgramId } }),
  ]);
  compareResults("devbox_job_cancel", jsCancel, rustCancel);
  const jsCancelled = await js.client.callTool({ name: "devbox_job_status", arguments: { job_id: jsProgramId, wait_seconds: 10, terminal_only: true } });
  const rustCancelled = await rust.client.callTool({ name: "devbox_job_status", arguments: { job_id: rustProgramId, wait_seconds: 10, terminal_only: true } });
  compareResults("devbox_job_status", jsCancelled, rustCancelled);
} catch (error) {
  primaryError = error;
} finally {
  try {
    await reconcileOwnedJobs();
  } catch (error) {
    sideCleanupError = error;
  }
  try {
    await closeAuditSides(js, rust);
  } catch (error) {
    sideCleanupError = sideCleanupError
      ? new AggregateError([sideCleanupError, error], "Parity fixture cleanup failed")
      : error;
  }
  const directoryCleanup = await Promise.allSettled([
    rm(fixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    rm(jsStateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    rm(rustStateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    rm(ghConfigRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
  ]);
  directoryFailures = directoryCleanup
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
}
const cleanupFailures = [sideCleanupError, ...directoryFailures].filter(Boolean);
if (process.argv.includes("--verify-failure-cleanup")
  && primaryError?.message === "SYNTHETIC_PARITY_FIXTURE_FAILURE"
  && cleanupFailures.length === 0) {
  console.log(JSON.stringify({ ok: true, failureCleanupVerified: true, ownedJobs: ownedJobs.length }));
  process.exit(0);
}
if (primaryError && cleanupFailures.length === 0) throw primaryError;
if (primaryError || cleanupFailures.length > 0) {
  throw new AggregateError(
    [primaryError, ...cleanupFailures].filter(Boolean),
    primaryError ? "Result-parity audit failed and cleanup also failed." : "Result-parity audit cleanup failed.",
  );
}
console.log(JSON.stringify({ ok: differences.length === 0, callCount: comparedCalls, differingCallCount: differences.length, differingCalls: differences.map((entry) => entry.name), differences }, null, 2));
process.exitCode = differences.length === 0 ? 0 : 2;
