const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { sumRows } = require("./ccusage");

const DATA_DIR = path.join(os.homedir(), ".ai-usage", "token-ledger");
const STALE_MS = 20 * 60 * 1000;
const MAX_REPORT_BYTES = 20 * 1024 * 1024;
const runFile = promisify(execFile);
const USAGE_FIELDS = [
  "inputTokens", "outputTokens", "cacheCreationTokens", "cacheReadTokens", "totalTokens", "costUSD",
];

function isDeviceId(id) {
  return typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,47}$/.test(id) &&
    !/^(desktop|con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(id);
}

function canonicalTimeZone(timeZone) {
  return new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone;
}

function usageFields(value) {
  return Object.fromEntries(USAGE_FIELDS.map((field) => {
    const amount = value[field];
    if (!Number.isFinite(amount) || amount < 0 || (field !== "costUSD" && !Number.isSafeInteger(amount))) {
      throw new Error(`Invalid ${field}`);
    }
    return [field, amount];
  }));
}

function readRows(rows, agent) {
  const dates = new Set();
  return rows.map((row) => {
    if (typeof row.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(row.date) ||
        !Number.isFinite(Date.parse(row.date)) || new Date(row.date).toISOString().slice(0, 10) !== row.date ||
        dates.has(row.date) || !row.models.every((model) => typeof model === "string")) {
      throw new Error("Invalid or duplicate usage row");
    }
    dates.add(row.date);
    return {
      agent,
      date: row.date,
      ...usageFields(row),
      models: row.models,
      modelBreakdowns: row.modelBreakdowns.map((model) => {
        if (typeof model.modelName !== "string") throw new Error("Invalid model name");
        return { modelName: model.modelName, ...usageFields(model) };
      }),
    };
  });
}

async function readDeviceSnapshot(file, id, timeZone) {
  if ((await fs.stat(file)).size > MAX_REPORT_BYTES) throw new Error("Usage report is too large");
  return parseDeviceSnapshot(await fs.readFile(file, "utf8"), id, timeZone);
}

function parseDeviceSnapshot(contents, id, timeZone) {
  const data = JSON.parse(contents);
  if (data.version !== 1 || data.device !== id || !Number.isFinite(Date.parse(data.collectedAt)) ||
      typeof data.timeZone !== "string" || !data.warnings.every((warning) => typeof warning === "string")) {
    throw new Error("Invalid device report");
  }
  if (canonicalTimeZone(data.timeZone) !== timeZone) {
    throw new Error(`Report uses ${data.timeZone}, expected ${timeZone}`);
  }
  const agents = Object.fromEntries(Object.entries(data.agents).map(([agent, rows]) => {
    if (!/^[a-z0-9-]+$/.test(agent) || agent === "all") throw new Error("Invalid agent name");
    return [agent, readRows(rows, agent)];
  }));
  return { version: 1, device: id, timeZone, collectedAt: data.collectedAt, warnings: data.warnings, agents };
}

function retainDays(previousRows, currentRows) {
  const days = new Map([...previousRows, ...currentRows].map((row) => [row.date, row]));
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

function buildDeviceSnapshot({ device, timeZone, usage, previous, now = new Date() }) {
  const agents = { ...previous?.agents };
  for (const [agent, report] of Object.entries(usage.agents)) {
    agents[agent] = retainDays(agents[agent] || [], readRows(report.rows, agent));
  }
  return {
    version: 1,
    device,
    timeZone,
    collectedAt: now.toISOString(),
    agents,
    warnings: usage.warnings,
  };
}

async function writeDeviceSnapshot(file, snapshot) {
  const contents = JSON.stringify(snapshot);
  if (Buffer.byteLength(contents) > MAX_REPORT_BYTES) throw new Error("Usage report is too large");
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, contents, { flag: "wx" });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

function addUsage(totals, row) {
  for (const field of USAGE_FIELDS) totals[field] += row[field];
}

function combineRows(agent, reports) {
  const days = new Map();
  for (const report of reports) {
    for (const row of report) {
      const day = days.get(row.date) || {
        agent, date: row.date, ...sumRows([]), models: new Set(), modelBreakdowns: new Map(),
      };
      addUsage(day, row);
      for (const model of row.models) day.models.add(model);
      for (const model of row.modelBreakdowns) {
        const breakdown = day.modelBreakdowns.get(model.modelName) || { modelName: model.modelName, ...sumRows([]) };
        addUsage(breakdown, model);
        day.modelBreakdowns.set(model.modelName, breakdown);
      }
      days.set(row.date, day);
    }
  }
  const rows = [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map((day) => ({
    ...day, models: [...day.models], modelBreakdowns: [...day.modelBreakdowns.values()],
  }));
  return { rows, totals: sumRows(rows) };
}

async function readSshSnapshot(host, id, timeZone, executeSsh) {
  const args = [
    "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ConnectTimeout=5",
    "--", host, `cat "$HOME/.ai-usage/token-ledger/export/${id}.json"`,
  ];
  const options = { maxBuffer: MAX_REPORT_BYTES, timeout: 10000, windowsHide: true };
  let result;
  try {
    result = await executeSsh("ssh", args, options).catch((error) => {
      if (error.killed && error.signal === "SIGTERM") {
        return executeSsh("ssh", args, options);
      }
      throw error;
    });
  } catch (error) {
    const detail = error.stderr?.trim().split(/\r?\n/)[0];
    const timedOut = error.killed && error.signal === "SIGTERM";
    throw new Error(timedOut ? "SSH read timed out after a retry" : `SSH read failed${detail ? ` (${detail})` : ""}`);
  }
  return parseDeviceSnapshot(result.stdout, id, timeZone);
}

function parseDeviceList(config) {
  const devices = config.devices.map((entry) => typeof entry === "string" ? { id: entry } : entry);
  if (devices.some((entry) => !isDeviceId(entry?.id) || (entry.ssh !== undefined &&
    (typeof entry.ssh !== "string" || !/^(?:[\w.-]+@)?[a-z0-9][a-z0-9_.-]*$/i.test(entry.ssh)))) ||
    new Set(devices.map((device) => device.id)).size !== devices.length) {
    throw new Error("Expected unique device IDs and valid SSH host names");
  }
  return devices;
}

function createDeviceUsageReader({ directory = DATA_DIR, timeZone = canonicalTimeZone(), executeSsh = runFile } = {}) {
  const lastGood = new Map();
  return async function includeDeviceUsage(local, now = new Date()) {
    const warnings = [...local.warnings];
    let devices;
    try {
      const config = JSON.parse((await fs.readFile(path.join(directory, "devices.json"), "utf8")).replace(/^\uFEFF/, ""));
      devices = parseDeviceList(config);
    } catch (error) {
      if (error.code === "ENOENT") return local;
      warnings.push(`Could not read device list (${error.message}). Showing desktop totals only.`);
      return { ...local, warnings };
    }
    if (!devices.length) return local;

    const reports = [];
    const sources = await Promise.all(devices.map(async ({ id, ssh }) => {
      const cacheFile = path.join(directory, "cache", `${id}.json`);
      const source = `${id}:${ssh || ""}`;
      let report = lastGood.get(source);
      if (ssh && !report) report = await readDeviceSnapshot(cacheFile, id, timeZone).catch(() => null);
      try {
        const incoming = ssh
          ? await readSshSnapshot(ssh, id, timeZone, executeSsh)
          : await readDeviceSnapshot(path.join(directory, "incoming", id, "usage.json"), id, timeZone);
        const time = Date.parse(incoming.collectedAt);
        if (time - now > 5 * 60 * 1000) throw new Error("Report timestamp is in the future. Check the device clock");
        if (report && time < Date.parse(report.collectedAt)) throw new Error("Report is older than the last import");
        const changed = incoming.collectedAt !== report?.collectedAt;
        report = incoming;
        lastGood.set(source, report);
        if (ssh && changed) await writeDeviceSnapshot(cacheFile, report);
      } catch (error) {
        const detail = error.code === "ENOENT" ? "usage report is missing" : `could not read usage report (${error.message})`;
        return { id, report, warning: `${id} ${detail}${report ? ". Using its last readable report" : ""}.` };
      }
      return { id, report };
    }));

    const deviceUsage = sources.map(({ id, report, warning }) => {
      if (warning) warnings.push(warning);
      if (!report) return { id, status: "missing" };
      reports.push(report);
      const stale = now - Date.parse(report.collectedAt) > STALE_MS;
      if (stale && !warning) warnings.push(`${id} last reported at ${report.collectedAt}. Its saved usage is included.`);
      warnings.push(...report.warnings.map((message) => `${id} · ${message}`));
      return { id, collectedAt: report.collectedAt, status: stale || warning ? "stale" : "current" };
    });
    const agents = new Set(Object.keys(local.agents));
    for (const report of reports) for (const agent of Object.keys(report.agents)) agents.add(agent);
    return {
      ...local,
      aggregate: combineRows("all", [local.aggregate.rows, ...reports.flatMap((report) => Object.values(report.agents))]),
      agents: Object.fromEntries([...agents].map((agent) => [agent, combineRows(agent, [
        local.agents[agent]?.rows || [], ...reports.map((report) => report.agents[agent] || []),
      ])])),
      warnings,
      deviceUsage,
    };
  };
}

module.exports = { DATA_DIR, buildDeviceSnapshot, canonicalTimeZone, createDeviceUsageReader, isDeviceId, readDeviceSnapshot, writeDeviceSnapshot };
