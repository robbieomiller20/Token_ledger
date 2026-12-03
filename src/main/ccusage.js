const { spawn } = require("node:child_process");
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  collectRecoveredRows,
  mergeRecoveredRows,
  probeCcusageDropsNullModel,
} = require("./recovered-usage");

const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 2 * 60 * 1000;

// Pinned deliberately, so a bad upstream release cannot break the dashboard
// overnight; bump it by hand after checking. 20.0.21 aborted the whole run with
// `no such table: gen_metadata` when any .db in
// ~/.gemini/antigravity/conversations/ had no tables. 20.0.35 fixed that and
// added Codex .jsonl.zst history; 20.0.51 also maps and prices Gemini 4 Neon
// (`model_placeholder_m532`) in Antigravity conversations.
const CCUSAGE_SPEC = "ccusage@20.0.51";

async function discoverAntigravityDataDirs() {
  const home = os.homedir();
  const candidates = [
    path.join(home, ".gemini", "antigravity"),
    path.join(home, ".gemini", "antigravity-cli"),
    path.join(home, ".gemini", "antigravity-ide"),
    path.join(home, ".gemini", "antigravity-backup"),
    path.join(home, ".gemini", "antigravity-acp"),
    path.join(home, ".config", "antigravity"),
  ];

  // T3 Code stores Antigravity ACP conversation DBs under
  // ~/.t3/userdata/providers/antigravity/<hash>/antigravity-acp.
  const t3ProvidersRoot = path.join(home, ".t3", "userdata", "providers", "antigravity");
  try {
    const entries = await fs.readdir(t3ProvidersRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        candidates.push(path.join(t3ProvidersRoot, entry.name, "antigravity-acp"));
      }
    }
  } catch {}

  if (process.env.ANTIGRAVITY_DATA_DIR) {
    candidates.unshift(
      ...process.env.ANTIGRAVITY_DATA_DIR.split(",")
        .map((value) => value.trim())
        .filter(Boolean),
    );
  }

  const existing = [];
  const seen = new Set();
  for (const dir of candidates) {
    const key = path.resolve(dir).toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    try {
      const stat = await fs.stat(dir);
      if (stat.isDirectory()) {
        seen.add(key);
        existing.push(dir);
      }
    } catch {}
  }

  return existing;
}

function stripAnsi(value) {
  return value.replace(
    // eslint-disable-next-line no-control-regex
    /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g,
    "",
  );
}

function parseJsonOutput(stdout) {
  const cleaned = stripAnsi(stdout).trim();
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");

  if (firstBrace === -1 || lastBrace === -1) {
    throw new Error("ccusage did not return JSON output.");
  }

  return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
}

// The native binary ships in a per-platform package that `ccusage` (pinned in
// package.json) installs. Running it directly skips npx, which cost ~2.5
// CPU-seconds, ~2.5 s and seven extra processes on every call. If it is missing
// or its version drifted from CCUSAGE_SPEC, fall back to npx so the pin holds.
let nativeBinary;

function findNativeBinary() {
  if (nativeBinary !== undefined) {
    return nativeBinary;
  }
  nativeBinary = null;
  const packageName = `@ccusage/ccusage-${process.platform}-${process.arch}`;
  try {
    const manifestPath = require.resolve(`${packageName}/package.json`);
    const { version } = require(manifestPath);
    const binary = path.join(
      path.dirname(manifestPath),
      "bin",
      process.platform === "win32" ? "ccusage.exe" : "ccusage",
    );
    if (`ccusage@${version}` === CCUSAGE_SPEC && fsSync.existsSync(binary)) {
      nativeBinary = binary;
    } else {
      console.warn(`Installed ${packageName}@${version} does not match ${CCUSAGE_SPEC}; using npx.`);
    }
  } catch {
    console.warn(`${packageName} is not installed; using npx. Run npm install.`);
  }
  return nativeBinary;
}

function ccusageCommand(args) {
  const fullArgs = [...args, "--json", "--no-color"];
  const binary = findNativeBinary();
  if (binary) {
    return { executable: binary, commandArgs: fullArgs };
  }
  const npxArgs = ["--yes", CCUSAGE_SPEC, ...fullArgs];
  if (process.platform === "win32") {
    return { executable: "cmd.exe", commandArgs: ["/d", "/s", "/c", `npx.cmd ${npxArgs.join(" ")}`] };
  }
  return { executable: "npx", commandArgs: npxArgs };
}

function runCcusage(args, { env: extraEnv } = {}) {
  return new Promise((resolve, reject) => {
    const { executable, commandArgs } = ccusageCommand(args);
    const child = spawn(
      executable,
      commandArgs,
      {
        windowsHide: true,
        shell: false,
        env: {
          ...process.env,
          NO_COLOR: "1",
          ...extraEnv,
        },
      },
    );

    // Scans read gigabytes of logs; let games and foreground apps win the CPU.
    if (child.pid) {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {}
    }

    let stdout = "";
    let stderr = "";
    let outputBytes = 0;

    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`ccusage timed out while running: ${args.join(" ")}`));
    }, COMMAND_TIMEOUT_MS);

    child.stdout.on("data", (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        child.kill();
        reject(new Error("ccusage returned more data than the dashboard can safely load."));
        return;
      }
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(
        new Error(
          `Could not start ccusage (${executable}). Run npm install, or make sure Node.js is on PATH. ${error.message}`,
        ),
      );
    });

    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(
          new Error(
            stripAnsi(stderr).trim() ||
              `ccusage exited with code ${code} while running: ${args.join(" ")}`,
          ),
        );
        return;
      }

      try {
        resolve(parseJsonOutput(stdout));
      } catch (error) {
        reject(
          new Error(
            `Could not read ccusage JSON for "${args.join(" ")}": ${error.message}`,
          ),
        );
      }
    });
  });
}

function number(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getModels(row) {
  if (Array.isArray(row.modelsUsed)) {
    return row.modelsUsed;
  }
  if (Array.isArray(row.modelBreakdowns)) {
    return row.modelBreakdowns.map((model) => model.modelName).filter(Boolean);
  }
  if (row.models && typeof row.models === "object") {
    return Object.keys(row.models);
  }
  return [];
}

function normalizeModelBreakdown(model) {
  const inputTokens = number(model.inputTokens);
  const outputTokens = number(model.outputTokens);
  const cacheCreationTokens = number(model.cacheCreationTokens);
  const cacheReadTokens = number(model.cacheReadTokens);

  return {
    modelName: model.modelName || model.model || "Unknown",
    inputTokens,
    outputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    totalTokens: number(
      model.totalTokens ||
        inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens,
    ),
    costUSD: number(model.costUSD ?? model.totalCost ?? model.cost),
  };
}

function normalizeRow(row, agent) {
  const inputTokens = number(row.inputTokens);
  const outputTokens = number(row.outputTokens);
  const cacheCreationTokens = number(row.cacheCreationTokens);
  const cacheReadTokens = number(row.cacheReadTokens);
  const modelBreakdowns = Array.isArray(row.modelBreakdowns)
    ? row.modelBreakdowns.map(normalizeModelBreakdown)
    : [];

  return {
    agent,
    date: row.date || row.period || "",
    inputTokens,
    outputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    totalTokens: number(
      row.totalTokens ||
        inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens,
    ),
    costUSD: number(row.costUSD ?? row.totalCost ?? row.cost),
    models: getModels(row),
    modelBreakdowns,
  };
}

function sumRows(rows) {
  return rows.reduce(
    (totals, row) => {
      totals.inputTokens += row.inputTokens;
      totals.outputTokens += row.outputTokens;
      totals.cacheCreationTokens += row.cacheCreationTokens;
      totals.cacheReadTokens += row.cacheReadTokens;
      totals.totalTokens += row.totalTokens;
      totals.costUSD += row.costUSD;
      return totals;
    },
    {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      costUSD: 0,
    },
  );
}

function normalizeReport(report, agent) {
  const rawRows = Array.isArray(report.daily) ? report.daily : [];
  const rows = rawRows
    .map((row) => normalizeRow(row, agent))
    .filter((row) => row.date)
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    rows,
    totals: sumRows(rows),
  };
}

// ccusage 20.0.20 could not deserialize records whose usage.iterations[]
// carries "model": null, and dropped them silently - which hid essentially all
// claude-fable-5-1 usage. 20.0.35 counts them, but the probe stays: it runs
// once per launch and turns recovery on only if the pinned ccusage drops them,
// so a pin change can never double-count or lose Fable usage.
const recoveredFileCache = new Map();
let dropsNullModelProbe = null;

function ccusageDropsNullModel() {
  if (!dropsNullModelProbe) {
    dropsNullModelProbe = probeCcusageDropsNullModel({
      // Scope the probe to the claude agent so other agents' reports cannot
      // leak into it, and ask for the model breakdown it reads.
      runReport: (configDir) =>
        runCcusage(["claude", "daily", "--breakdown", "--offline"], { env: { CLAUDE_CONFIG_DIR: configDir } }),
    }).catch(() => null);
  }
  return dropsNullModelProbe;
}

async function recoverSkippedUsage(aggregate, agents, warnings) {
  const dropsNullModel = await ccusageDropsNullModel();

  if (dropsNullModel === null) {
    warnings.push(
      "Could not check whether ccusage still drops null-model records, so recovery was skipped; Fable usage may be understated.",
    );
    return aggregate;
  }
  if (dropsNullModel === false) {
    return aggregate;
  }

  const { rows, warnings: recoveryWarnings } = await collectRecoveredRows({ cache: recoveredFileCache });
  warnings.push(...recoveryWarnings);
  if (rows.length === 0) {
    return aggregate;
  }

  if (agents.claude) {
    agents.claude = mergeRecoveredRows(agents.claude, rows, "claude");
  }
  return mergeRecoveredRows(aggregate, rows, "all");
}

// One `daily --by-agent` load replaces the old aggregate run plus one run per
// agent, which read every log twice. A full history scan cost ~41 CPU-seconds,
// so after the first one only yesterday and today are rescanned (--since skips
// files untouched since then: ~4.5 CPU-seconds single-threaded) and merged over
// the cached older days. All-time totals stay exact, which the session tracker
// relies on. A periodic full rescan picks up anything that changed in old logs.
const FULL_RESCAN_MS = 6 * 60 * 60 * 1000;

function rowDate(row) {
  return row.date || row.period || "";
}

function localDay(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return { dashed: `${year}-${month}-${day}`, compact: `${year}${month}${day}` };
}

async function loadDailyRows(cache, runOptions, flags, now = new Date()) {
  const dailyCache = cache.daily;
  if (!dailyCache || now.getTime() - dailyCache.fullScanAt >= FULL_RESCAN_MS) {
    // The first scan runs on every core so the dashboard fills quickly; later
    // full rescans happen while the PC is in use, so they stay on one thread.
    // --single-thread is documented for `claude daily` only; recheck on bumps.
    const args = dailyCache || flags.length ? ["daily", "--by-agent", "--single-thread"] : ["daily", "--by-agent"];
    const report = await runCcusage([...args, ...flags], runOptions);
    const rows = Array.isArray(report.daily) ? report.daily : [];
    cache.daily = {
      rowsByPeriod: new Map(rows.filter(rowDate).map((row) => [rowDate(row), row])),
      fullScanAt: now.getTime(),
    };
    return [...cache.daily.rowsByPeriod.values()];
  }

  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const since = localDay(yesterday);
  const report = await runCcusage(
    ["daily", "--by-agent", "--single-thread", "--since", since.compact, ...flags],
    runOptions,
  );
  for (const period of [...dailyCache.rowsByPeriod.keys()]) {
    if (period >= since.dashed) {
      dailyCache.rowsByPeriod.delete(period);
    }
  }
  for (const row of Array.isArray(report.daily) ? report.daily : []) {
    if (rowDate(row) >= since.dashed) {
      dailyCache.rowsByPeriod.set(rowDate(row), row);
    }
  }
  return [...dailyCache.rowsByPeriod.values()];
}

function splitRowsByAgent(rows) {
  const byAgent = new Map();
  for (const row of rows) {
    for (const agentRow of row.agents || []) {
      const name = String(agentRow.agent || "").toLowerCase();
      if (!/^[a-z0-9-]+$/.test(name) || name === "all") {
        continue;
      }
      if (!byAgent.has(name)) {
        byAgent.set(name, []);
      }
      byAgent.get(name).push({ ...agentRow, period: rowDate(row) });
    }
  }
  return byAgent;
}

async function collectUsageData(cache, flags) {
  const startedAt = Date.now();
  const antigravityDirs = await discoverAntigravityDataDirs();
  const runOptions = antigravityDirs.length
    ? { env: { ANTIGRAVITY_DATA_DIR: antigravityDirs.join(",") } }
    : {};
  const rows = await loadDailyRows(cache, runOptions, flags);
  let aggregate = normalizeReport({ daily: rows }, "all");
  const warnings = [];
  const agents = {};

  const byAgent = splitRowsByAgent(rows);
  for (const name of [...byAgent.keys()].sort()) {
    agents[name] = normalizeReport({ daily: byAgent.get(name) }, name);
  }

  aggregate = await recoverSkippedUsage(aggregate, agents, warnings);

  return {
    aggregate,
    agents,
    warnings,
    durationMs: Date.now() - startedAt,
    sourceCommand: `${CCUSAGE_SPEC} daily --by-agent --json`,
  };
}

// A refresh and the app-close checkpoint can ask at the same time; share one
// scan rather than run two and race on the cache.
function createUsageReader({ timeZone } = {}) {
  const cache = { daily: null };
  const flags = timeZone ? ["--offline", "--timezone", timeZone] : [];
  let inflightFetch = null;
  return function fetchUsageData() {
    if (!inflightFetch) {
      inflightFetch = collectUsageData(cache, flags).finally(() => {
        inflightFetch = null;
      });
    }
    return inflightFetch;
  };
}

module.exports = {
  createUsageReader,
  discoverAntigravityDataDirs,
  fetchUsageData: createUsageReader(),
  normalizeReport,
  parseJsonOutput,
  sumRows,
};
