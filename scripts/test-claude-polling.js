const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {
  createClaudeLoader,
  createGeminiLoader,
  fetchGeminiLimits,
  parseGeminiQuotaSummary,
  retryDelay,
} = require("../src/main/rate-limits");

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ledger-polling-"));
  try {
    let time = Date.now(), calls = 0, status = 200, retry = "0";
    let oauth = { accessToken: "test-secret" };
    const options = { cachePath: path.join(dir, "cache.json"), now: () => time,
      credentials: async () => ({ claudeAiOauth: oauth }) };
    const request = async () => {
      calls++;
      return { status, ok: status === 200, headers: { get: () => retry },
        json: async () => ({ five_hour: { utilization: 30 }, seven_day: { utilization: 45 } }) };
    };
    const load = createClaudeLoader(options);
    const [first] = await Promise.all([load(request), load(request)]);
    assert.equal(calls, 1);
    assert.equal(first.cached, false);
    assert.equal((await load(request)).cached, true);
    assert.equal(calls, 1);
    time += 300000; status = 429;
    const stale = await load(request);
    assert.equal(stale.cached, true);
    assert.equal(stale.receivedAt, first.receivedAt);
    assert.equal(Date.parse(stale.retryAt) - time, 300000);
    const restarted = createClaudeLoader(options);
    await restarted(request);
    assert.equal(calls, 2);
    time += 300000;
    assert.equal(Date.parse((await restarted(request)).retryAt) - time, 600000);
    time += 600000; retry = "7200";
    assert.equal(Date.parse((await restarted(request)).retryAt) - time, 7200000);
    oauth = { accessToken: "changed-during-throttle" };
    const throttledCalls = calls;
    await restarted(request);
    assert.equal(calls, throttledCalls, "A new token must not bypass service throttling");
    time += 7200000; status = 200;
    assert.equal((await restarted(request)).cached, false);
    time += 300000; status = 401;
    assert.equal((await restarted(request)).error.code, "auth");
    const authCalls = calls;
    await restarted(request);
    await createClaudeLoader(options)(request);
    assert.equal(calls, authCalls, "Unchanged credentials must respect auth cooldown across restarts");
    oauth = { accessToken: "new-login-secret" }; status = 200;
    assert.equal((await restarted(request)).cached, false);
    assert.equal(calls, authCalls + 1, "A new login must recover before the auth cooldown expires");

    // The previous version's persisted auth errors have no fingerprint.
    await fs.writeFile(options.cachePath, JSON.stringify({ nextAttemptAt: time + 300000,
      failures: 1, snapshot: null, code: "auth", message: "Claude Code sign-in has expired" }));
    assert.equal((await createClaudeLoader(options)(request)).cached, false);

    time += 300000;
    oauth = { accessToken: "expired-secret", expiresAt: time - 1 };
    const expiredLoad = createClaudeLoader(options);
    const expiredCalls = calls;
    assert.equal((await expiredLoad(request)).error.code, "auth");
    await expiredLoad(request);
    assert.equal(calls, expiredCalls, "Expired credentials must never reach the usage endpoint");
    oauth = { accessToken: "renewed-secret", expiresAt: time + 3600000 };
    assert.equal((await createClaudeLoader(options)(request)).cached, false,
      "A new login must recover from a persisted local expiry error");

    time += 300000;
    oauth = null;
    const missingLoad = createClaudeLoader(options);
    assert.equal((await missingLoad(request)).error.code, "missing-credentials");
    const missingCalls = calls;
    await missingLoad(request);
    assert.equal(calls, missingCalls);
    oauth = { accessToken: "first-login-secret" };
    assert.equal((await missingLoad(request)).cached, false);

    time += 300000; status = 401;
    await missingLoad(request);
    assert.equal(retryDelay(new Date(time + 60000).toUTCString(), time - time % 1000), 60000);
    const cache = await fs.readFile(options.cachePath, "utf8");
    for (const secret of ["test-secret", "new-login-secret", "expired-secret", "renewed-secret", "first-login-secret"]) {
      assert.ok(!cache.includes(secret), "The polling cache must not contain credentials");
    }

    // Token Ledger and the AI Usage Widget poll through the same file.
    const sharedPath = path.join(dir, "shared", "cache.json");
    const sharedOptions = { ...options, cachePath: sharedPath };
    oauth = { accessToken: "shared-secret" }; status = 200; calls = 0;
    const ledger = createClaudeLoader(sharedOptions);
    const widget = createClaudeLoader(sharedOptions);
    assert.equal((await ledger(request)).cached, false);
    assert.equal(calls, 1);
    assert.equal((await widget(request)).cached, true, "A reading already on disk at startup is not new");
    assert.equal(calls, 1, "The second app must reuse the first app's reading");
    time += 300000;
    const fetchedByWidget = await widget(request);
    assert.equal(calls, 2);
    const seenByLedger = await ledger(request);
    assert.equal(calls, 2, "A fresh reading from the other app must not trigger a request");
    assert.equal(seenByLedger.cached, false, "The session tracker must accept the other app's new reading");
    assert.equal(seenByLedger.receivedAt, fetchedByWidget.receivedAt);
    assert.equal((await ledger(request)).cached, true, "A reading is only new once");
    time += 295000;
    await ledger(request);
    assert.equal(calls, 3, "A timer firing moments early must not skip a whole interval");
    time += 300000; status = 429; retry = "0";
    const throttled = await widget(request);
    assert.equal(calls, 4);
    assert.equal(throttled.failed, true);
    const backingOff = await ledger(request);
    assert.equal(calls, 4, "The other app must honour a cooldown it did not trigger");
    assert.equal(backingOff.cached, true);
    assert.equal(backingOff.failed, true);
    assert.equal(backingOff.windows.session.label, "5h");
    assert.deepEqual(await fs.readdir(path.dirname(sharedPath)), ["cache.json"], "Writes must not leave temp files");

    const { SessionTracker } = require("../src/main/session-tracker");
    const tracker = new SessionTracker({ statePath: path.join(dir, "tracker.json"), csvPath: path.join(dir, "sessions.csv") });
    await tracker.init();
    tracker.processFiveHourWindow = () => { throw new Error("Cached readings must not become checkpoints"); };
    tracker.processProvider("claude", stale, {}, new Date().toISOString(), "app-close");

    // Gemini quota parsing & endpoint fallback.
    const parsedGemini = parseGeminiQuotaSummary({
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [
            { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.85, resetTime: "2026-11-21T04:56:20Z" },
            { bucketId: "gemini-weekly", window: "weekly", resetTime: "2026-11-27T23:56:20Z" },
          ],
        },
        {
          displayName: "Gemini 4 Argon",
          buckets: [
            { bucketId: "gemini-argon-wtu-weekly", window: "weekly", remainingFraction: 1, resetTime: "2026-11-28T00:00:00Z" },
          ],
        },
      ],
    });
    assert.equal(Math.round(parsedGemini.session.usedPercent), 15);
    assert.equal(parsedGemini.weekly.usedPercent, 100, "Omitted proto3 0.0 remainingFraction must map to 100% used");
    assert.equal(parsedGemini.session.label, "5h");
    assert.equal(parsedGemini.weekly.label, "7d");

    const geminiUrls = [];
    const geminiResult = await fetchGeminiLimits(
      async (url) => {
        geminiUrls.push(url);
        if (geminiUrls.length === 1) {
          return { status: 500, ok: false, headers: { get: () => null } };
        }
        return {
          status: 200,
          ok: true,
          headers: { get: () => null },
          json: async () => ({
            groups: [
              {
                displayName: "Gemini Models",
                buckets: [
                  { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.8, resetTime: "2026-11-21T05:00:00Z" },
                  { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.95, resetTime: "2026-11-28T00:00:00Z" },
                ],
              },
            ],
          }),
        };
      },
      {
        credentials: async () => ({ token: { access_token: "test-gemini", expiry: new Date(time + 3600_000).toISOString() } }),
        now: () => time,
      },
    );
    assert.equal(geminiUrls.length, 2, "Gemini loader must fall back to production endpoint on transient errors");
    assert.equal(Math.round(geminiResult.windows.session.usedPercent), 20);
    assert.equal(Math.round(geminiResult.windows.weekly.usedPercent), 5);
    const expired = { token: { access_token: "expired", expiry: time - 1000 } };
    let renewals = 0;
    let quotaRequests = 0;
    const geminiCachePath = path.join(dir, "gemini.json");
    const fetchLimits = (fetchImpl) => fetchGeminiLimits(fetchImpl, {
      credentials: async () => expired,
      renew: async () => {
        renewals++;
        return { token: { access_token: "renewed-secret", expiry: time + 3600_000 } };
      },
      now: () => time,
    });
    const geminiQuotaRequest = async (_url, { headers }) => {
      quotaRequests++;
      assert.equal(headers.Authorization, "Bearer renewed-secret");
      return {
        ok: true,
        json: async () => ({
          groups: [{ buckets: [
            { bucketId: "gemini-5h", remainingFraction: 0.8 },
            { bucketId: "gemini-weekly", remainingFraction: 0.95 },
          ] }],
        }),
      };
    };
    const geminiLoader = createGeminiLoader({ cachePath: geminiCachePath, fetchLimits, now: () => time });
    const [renewed] = await Promise.all([geminiLoader(geminiQuotaRequest), geminiLoader(geminiQuotaRequest)]);
    assert.equal(Math.round(renewed.windows.session.usedPercent), 20);
    assert.equal(renewals, 1);
    assert.equal(quotaRequests, 1);
    const persisted = JSON.parse(await fs.readFile(geminiCachePath, "utf8"));
    assert.deepEqual(Object.keys(persisted).sort(), ["receivedAt", "windows"]);

    const failedRenewal = (fetchImpl) => fetchGeminiLimits(fetchImpl, {
      credentials: async () => expired,
      renew: async () => expired,
      now: () => time,
    });
    const restartedGemini = createGeminiLoader({ cachePath: geminiCachePath, fetchLimits: failedRenewal });
    const staleGemini = await restartedGemini(geminiQuotaRequest);
    assert.equal(staleGemini.cached, true);
    assert.equal(staleGemini.failed, true);
    assert.equal(staleGemini.failureCode, "auth");
    assert.equal(staleGemini.notice, "Re-sign in to Antigravity");
    assert.deepEqual(staleGemini.windows, renewed.windows);
    assert.equal(staleGemini.receivedAt, renewed.receivedAt);
    assert.equal(quotaRequests, 1, "An unsuccessful renewal must not call the quota endpoint");
    tracker.processProvider("gemini", staleGemini, {}, new Date().toISOString(), "app-close");

    console.log("Claude polling and Gemini limit tests passed.");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
