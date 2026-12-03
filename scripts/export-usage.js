const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { parseArgs } = require("node:util");
const { createUsageReader } = require("../src/main/ccusage");
const {
  DATA_DIR, buildDeviceSnapshot, canonicalTimeZone, isDeviceId, readDeviceSnapshot, writeDeviceSnapshot,
} = require("../src/main/device-usage");

async function main() {
  const { values } = parseArgs({ options: {
    device: { type: "string" }, timezone: { type: "string" }, output: { type: "string" },
    watch: { type: "boolean" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("Usage: node scripts/export-usage.js --device <id> --timezone <IANA timezone> [--output <file>] [--watch]");
    return;
  }
  if (!isDeviceId(values.device) || !values.timezone) {
    throw new Error("Supply a valid --device ID and the desktop's --timezone. See --help.");
  }

  const device = values.device;
  const timeZone = canonicalTimeZone(values.timezone);
  process.env.TZ = timeZone;
  const archive = path.join(DATA_DIR, "export", `${device}.json`);
  let previous;
  try {
    previous = await readDeviceSnapshot(archive, device, timeZone);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const fetchUsageData = createUsageReader({ timeZone });
  do {
    try {
      const usage = await fetchUsageData();
      const snapshot = buildDeviceSnapshot({ device, timeZone, usage, previous });
      await writeDeviceSnapshot(archive, snapshot);
      previous = snapshot;
      if (values.output) await writeDeviceSnapshot(path.resolve(values.output), snapshot);
      if (!values.watch) console.log(`Saved usage for ${device} at ${snapshot.collectedAt}.`);
    } catch (error) {
      if (!values.watch) throw error;
      console.error(`Usage export failed for ${device}. ${error.message}`);
    }
    if (values.watch) await delay(5 * 60 * 1000);
  } while (values.watch);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
