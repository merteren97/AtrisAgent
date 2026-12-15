#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

function parsePositiveInt(value, flagName) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error(`Invalid positive integer for ${flagName}: ${value}`);
  }
  return parsed;
}

function defaultConcurrency() {
  const envValue = process.env.ATRIS_TEST_CONCURRENCY;
  if (envValue && envValue.trim() !== "") {
    return parsePositiveInt(envValue, "ATRIS_TEST_CONCURRENCY");
  }
  const cpuCount = os.cpus()?.length || 1;
  return Math.min(cpuCount, 4);
}

function parseArgs(argv) {
  let workspacesMode = false;
  let serial = false;
  let concurrency = defaultConcurrency();
  let hasExplicitConcurrency = false;
  const tsxArgs = [];
  const files = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--workspaces") {
      workspacesMode = true;
    } else if (arg === "--serial") {
      serial = true;
    } else if (arg.startsWith("--concurrency=")) {
      concurrency = parsePositiveInt(arg.slice("--concurrency=".length), "--concurrency");
      hasExplicitConcurrency = true;
    } else if (arg === "--concurrency") {
      const next = argv[++i];
      if (!next) throw new Error("--concurrency requires a value");
      concurrency = parsePositiveInt(next, "--concurrency");
      hasExplicitConcurrency = true;
    } else if (arg.startsWith("--tsconfig=")) {
      tsxArgs.push("--tsconfig", arg.slice("--tsconfig=".length));
    } else if (arg === "--tsconfig") {
      const next = argv[++i];
      if (!next) throw new Error("--tsconfig requires a value");
      tsxArgs.push("--tsconfig", next);
    } else if (arg === "--test" || arg.startsWith("--test-concurrency=")) {
      tsxArgs.push(arg);
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      files.push(arg);
    }
  }

  if (serial) {
    concurrency = 1;
  } else if (!hasExplicitConcurrency) {
    concurrency = defaultConcurrency();
  }

  return { workspacesMode, serial, concurrency, tsxArgs, files };
}

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/run-tests.mjs --workspaces [--concurrency=N]",
      "  node scripts/run-tests.mjs [--concurrency=N] [--serial] [--tsconfig=PATH] <test-file>...",
    ].join("\n"),
  );
}

function resolveTsxInvocation() {
  const cliCandidates = [
    path.join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs"),
    path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs"),
  ];
  for (const candidate of cliCandidates) {
    if (fs.existsSync(candidate)) {
      return { command: process.execPath, prefixArgs: [candidate], shell: false };
    }
  }

  const binName = process.platform === "win32" ? "tsx.cmd" : "tsx";
  const binCandidates = [
    path.join(process.cwd(), "node_modules", ".bin", binName),
    path.join(REPO_ROOT, "node_modules", ".bin", binName),
  ];
  for (const binPath of binCandidates) {
    if (fs.existsSync(binPath)) {
      return { command: binPath, prefixArgs: [], shell: process.platform === "win32" };
    }
  }

  throw new Error("Could not locate tsx CLI in node_modules");
}

function resolveNpmInvocation() {
  const execDir = path.dirname(process.execPath);
  const npmCliCandidates = [
    path.join(execDir, "node_modules", "npm", "bin", "npm-cli.js"),
    path.resolve(execDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of npmCliCandidates) {
    if (fs.existsSync(candidate)) {
      return { command: process.execPath, prefixArgs: [candidate], shell: false };
    }
  }

  return {
    command: process.platform === "win32" ? "npm.cmd" : "npm",
    prefixArgs: [],
    shell: process.platform === "win32",
  };
}

function discoverTestWorkspaces() {
  const rootPkgPath = path.join(REPO_ROOT, "package.json");
  const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, "utf8"));
  const patterns = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
  const workspaces = [];
  const seen = new Set();

  const tryAddWorkspace = (pkgDir) => {
    const pkgJsonPath = path.join(pkgDir, "package.json");
    if (!fs.existsSync(pkgJsonPath)) return;
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
    if (pkg?.name && pkg?.scripts?.test && !seen.has(pkg.name)) {
      seen.add(pkg.name);
      const weight =
        (typeof pkg.scripts.pretest === "string" ? pkg.scripts.pretest.length : 0) +
        pkg.scripts.test.length;
      workspaces.push({ name: pkg.name, dir: pkgDir, weight });
    }
  };

  for (const pattern of patterns) {
    const normalized = String(pattern).replace(/\\/g, "/").replace(/\/+$/, "");
    if (normalized.endsWith("/*")) {
      const parentDir = path.join(REPO_ROOT, normalized.slice(0, -2));
      if (!fs.existsSync(parentDir)) continue;
      const entries = fs
        .readdirSync(parentDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        tryAddWorkspace(path.join(parentDir, entry.name));
      }
    } else {
      tryAddWorkspace(path.join(REPO_ROOT, normalized));
    }
  }

  // Schedule largest suites first so long workspaces start immediately.
  workspaces.sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));
  return workspaces;
}

function runProcess(command, args, options) {
  return new Promise((resolve) => {
    const start = performance.now();
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: process.env,
      shell: options.shell ?? false,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => chunks.push(chunk));

    child.on("error", (err) => {
      const durationMs = performance.now() - start;
      const output = Buffer.concat(chunks).toString("utf8") + `\n${err.stack || err.message}\n`;
      resolve({ code: 1, signal: null, output, durationMs });
    });

    child.on("close", (code, signal) => {
      const durationMs = performance.now() - start;
      const output = Buffer.concat(chunks).toString("utf8");
      resolve({ code, signal, output, durationMs });
    });
  });
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runNext() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runNext()));
  return results;
}

async function runWorkspaces(concurrency) {
  const workspaces = discoverTestWorkspaces();
  if (workspaces.length === 0) {
    console.log("No workspaces with a test script found.");
    return;
  }

  const npm = resolveNpmInvocation();
  const totalStart = performance.now();
  console.log(`Running ${workspaces.length} workspace test suites (concurrency=${concurrency})...`);

  const results = await runPool(workspaces, concurrency, async (ws) => {
    const res = await runProcess(
      npm.command,
      [...npm.prefixArgs, "run", "test", "-w", ws.name],
      { cwd: REPO_ROOT, shell: npm.shell },
    );

    const passed = res.code === 0;
    const secs = (res.durationMs / 1000).toFixed(2);
    const trimmed = res.output.trimEnd();

    if (passed) {
      console.log(`\n=== [PASS] ${ws.name} (${secs}s) ===`);
      if (trimmed.length > 0) {
        console.log(trimmed);
      }
    } else {
      const reason = res.code !== null ? `exit ${res.code}` : `signal ${res.signal}`;
      console.error(`\n=== [FAIL] ${ws.name} (${reason}, ${secs}s) ===`);
      if (trimmed.length > 0) {
        console.error(trimmed);
      }
    }

    return { name: ws.name, passed, code: res.code, signal: res.signal, durationMs: res.durationMs };
  });

  const totalSecs = ((performance.now() - totalStart) / 1000).toFixed(2);
  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;

  console.log(`\nWorkspace Summary (${passedCount}/${results.length} passed, ${totalSecs}s total):`);
  for (const r of [...results].sort((a, b) => b.durationMs - a.durationMs)) {
    const status = r.passed ? "PASS" : "FAIL";
    console.log(`  [${status}] ${r.name} (${(r.durationMs / 1000).toFixed(2)}s)`);
  }

  if (failedCount > 0) {
    process.exitCode = 1;
  }
}

async function runFiles(files, tsxArgs, concurrency) {
  const tsx = resolveTsxInvocation();
  const totalStart = performance.now();

  const results = await runPool(files, concurrency, async (file) => {
    const res = await runProcess(
      tsx.command,
      [...tsx.prefixArgs, ...tsxArgs, file],
      { cwd: process.cwd(), shell: tsx.shell },
    );

    const passed = res.code === 0;
    const ms = Math.round(res.durationMs);

    if (passed) {
      console.log(`[PASS] ${file} (${ms}ms)`);
      if (process.env.ATRIS_TEST_VERBOSE === "1" && res.output.trim().length > 0) {
        console.log(res.output.trimEnd());
      }
    } else {
      const reason = res.code !== null ? `exit ${res.code}` : `signal ${res.signal}`;
      console.error(`\n[FAIL] ${file} (${reason}, ${ms}ms)`);
      if (res.output.trim().length > 0) {
        console.error(res.output.trimEnd());
      }
    }

    return { file, passed, durationMs: res.durationMs };
  });

  const totalSecs = ((performance.now() - totalStart) / 1000).toFixed(2);
  const passedCount = results.filter((r) => r.passed).length;
  const failedCount = results.length - passedCount;
  console.log(
    `Ran ${results.length} test file(s) in ${totalSecs}s (${passedCount} passed, ${failedCount} failed, concurrency=${concurrency})`,
  );

  if (failedCount > 0) {
    process.exitCode = 1;
  }
}

async function main() {
  const { workspacesMode, concurrency, tsxArgs, files } = parseArgs(process.argv.slice(2));

  if (workspacesMode) {
    if (files.length > 0) {
      throw new Error("--workspaces cannot be combined with explicit test file arguments");
    }
    await runWorkspaces(concurrency);
    return;
  }

  if (files.length === 0) {
    printUsage();
    process.exitCode = 1;
    return;
  }

  await runFiles(files, tsxArgs, concurrency);
}

main().catch((err) => {
  console.error(err?.stack || err?.message || String(err));
  process.exit(1);
});
