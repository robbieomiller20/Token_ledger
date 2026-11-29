// Publishes today's API-priced cost for the AI Usage Widget, so the widget can
// show it without running its own ccusage scan. The widget treats the file as
// fresh for ten minutes and for the same local date only; otherwise it falls
// back to a small today-only scan of its own. Keep the shape in step with
// readSharedCost in the widget's src/main/cost.js.
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const SHARED_COST_PATH = path.join(os.homedir(), ".ai-usage", "ledger-cost.json");
const SHARED_COST_VERSION = 1;

function localDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function buildSharedCost(usageData, now = new Date()) {
  const date = localDateKey(now);
  const rows = usageData?.aggregate?.rows || [];
  const todayRow = rows.find((row) => row.date === date);
  return {
    version: SHARED_COST_VERSION,
    writtenAt: now.toISOString(),
    date,
    todayCostUSD: todayRow ? todayRow.costUSD : 0,
    totalCostUSD: usageData?.aggregate?.totals?.costUSD ?? 0,
    source: usageData?.sourceCommand || "Token Ledger",
  };
}

// Written to a temporary file and renamed, so a reader never sees half a file.
async function writeSharedCost(usageData, { now = new Date(), filePath = SHARED_COST_PATH } = {}) {
  const payload = buildSharedCost(usageData, now);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(payload, null, 2));
  try {
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    throw error;
  }
  return payload;
}

module.exports = {
  SHARED_COST_PATH,
  buildSharedCost,
  writeSharedCost,
};
