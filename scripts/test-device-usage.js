const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { normalizeReport } = require("../src/main/ccusage");
const {
  buildDeviceSnapshot, createDeviceUsageReader, readDeviceSnapshot, writeDeviceSnapshot,
} = require("../src/main/device-usage");

const timeZone = "America/Indianapolis";
const now = new Date("2026-11-28T19:00:00Z");
const yesterday = "2026-11-27";
const today = "2026-11-28";

function usage(entries) {
  const daily = entries.map(([date, outputTokens]) => ({
    date, outputTokens, modelBreakdowns: [{ modelName: "test-model", outputTokens }],
  }));
  return { aggregate: normalizeReport({ daily }, "all"), agents: { codex: normalizeReport({ daily }, "codex") }, warnings: [] };
}

async function main() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "token-ledger-devices-"));
  try {
    const config = path.join(directory, "devices.json");
    const reportFile = path.join(directory, "incoming", "laptop", "usage.json");
    const includeDevices = createDeviceUsageReader({ directory, timeZone });
    const local = usage([[today, 30]]);
    assert.equal(await includeDevices(local, now), local);

    await fs.writeFile(config, JSON.stringify({ devices: ["laptop", "pi"] }));
    const snapshot = buildDeviceSnapshot({ device: "laptop", timeZone, usage: usage([[yesterday, 5], [today, 10]]), now });
    await writeDeviceSnapshot(reportFile, snapshot);
    const first = await includeDevices(local, now);
    assert.equal(first.aggregate.totals.outputTokens, 45);
    assert.equal(first.agents.codex.rows[1].modelBreakdowns[0].outputTokens, 40);
    assert.deepEqual(first.deviceUsage.map(({ status }) => status), ["current", "missing"]);
    assert.equal(local.aggregate.totals.outputTokens, 30);
    assert.deepEqual((await includeDevices(local, now)).aggregate, first.aggregate);

    const later = new Date(now.getTime() + 60 * 1000);
    const previous = await readDeviceSnapshot(reportFile, "laptop", timeZone);
    await writeDeviceSnapshot(reportFile, buildDeviceSnapshot({
      device: "laptop", timeZone, usage: usage([[today, 12]]), previous, now: later,
    }));
    assert.equal((await includeDevices(local, later)).aggregate.totals.outputTokens, 47);

    const stale = await createDeviceUsageReader({ directory, timeZone })(local, new Date(later.getTime() + 21 * 60 * 1000));
    assert.equal(stale.aggregate.totals.outputTokens, 47);
    assert.equal(stale.deviceUsage[0].status, "stale");

    await fs.writeFile(reportFile, "{invalid json");
    const unreadable = await includeDevices(local, later);
    assert.equal(unreadable.deviceUsage[0].status, "stale");
    assert.equal(unreadable.aggregate.totals.outputTokens, 47);

    await fs.writeFile(config, JSON.stringify({ devices: [{ id: "pi", ssh: "rob@raspberrypi.local" }] }));
    const piSnapshot = buildDeviceSnapshot({ device: "pi", timeZone, usage: usage([[today, 14]]), now: later });
    const timeout = Object.assign(new Error("SSH subprocess timed out"), { killed: true, signal: "SIGTERM" });
    let attempts = 0;
    const includePi = createDeviceUsageReader({
      directory, timeZone,
      executeSsh: async () => {
        attempts++;
        if (attempts !== 2) throw timeout;
        return { stdout: JSON.stringify(piSnapshot) };
      },
    });
    const livePi = await includePi(local, later);
    assert.equal(attempts, 2);
    assert.equal(livePi.deviceUsage[0].status, "current");
    assert.equal(livePi.aggregate.totals.outputTokens, 44);
    assert.deepEqual(livePi.warnings, []);

    const savedPi = await includePi(local, later);
    assert.equal(attempts, 4);
    assert.equal(savedPi.deviceUsage[0].status, "stale");
    assert.equal(savedPi.aggregate.totals.outputTokens, 44);
    assert.match(savedPi.warnings[0], /SSH read timed out after a retry/);
    console.log("Device usage merges, retains snapshots, and retries one SSH timeout as expected.");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
