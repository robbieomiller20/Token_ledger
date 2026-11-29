// Tests for the cost file Token Ledger shares with the AI Usage Widget.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildSharedCost, writeSharedCost } = require("../src/main/shared-cost");

const usageData = {
  aggregate: {
    rows: [
      { date: "2026-11-27", costUSD: 334.7 },
      { date: "2026-11-28", costUSD: 148.92 },
    ],
    totals: { costUSD: 18111.25 },
  },
  sourceCommand: "ccusage@20.0.51 daily --by-agent --json",
};

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test("picks today's row by local date", () => {
  const shared = buildSharedCost(usageData, new Date(2026, 10, 28, 19, 30));
  assert.equal(shared.version, 1);
  assert.equal(shared.date, "2026-11-28");
  assert.equal(shared.todayCostUSD, 148.92);
  assert.equal(shared.totalCostUSD, 18111.25);
});

test("reports zero for a day with no usage yet", () => {
  const shared = buildSharedCost(usageData, new Date(2026, 10, 29, 0, 5));
  assert.equal(shared.date, "2026-11-29");
  assert.equal(shared.todayCostUSD, 0);
});

test("writes the file in one piece and leaves no temporary file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-cost-"));
  try {
    const filePath = path.join(dir, "nested", "ledger-cost.json");
    await writeSharedCost(usageData, { now: new Date(2026, 10, 28, 12), filePath });
    await writeSharedCost(usageData, { now: new Date(2026, 10, 28, 12, 5), filePath });
    const saved = JSON.parse(fs.readFileSync(filePath, "utf8"));
    assert.equal(saved.todayCostUSD, 148.92);
    assert.equal(saved.writtenAt, new Date(2026, 10, 28, 12, 5).toISOString());
    assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ["ledger-cost.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

(async () => {
  for (const [name, fn] of tests) {
    await fn();
    console.log(`  ok  ${name}`);
  }
  console.log("Shared cost tests passed.");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
