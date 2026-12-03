const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const GEMINI_USAGE_URLS = [
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
  "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
];
const GEMINI_CREDENTIAL_TARGET = "gemini:antigravity";
const GEMINI_USER_AGENT = "antigravity/acp/1.5.13";
const GEMINI_READING_PATH = path.join(os.homedir(), ".ai-usage", "gemini-quota.json");
const GEMINI_RENEWAL_LOCK = path.join(path.dirname(GEMINI_READING_PATH), "gemini-renewal.lock");
const GEMINI_RENEWAL_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 20 * 1000;
const CREDENTIAL_TIMEOUT_MS = 10 * 1000;

// Shared with the AI Usage Widget so the two apps make one Claude request per
// interval between them. Keep createClaudeLoader in step with the widget's copy.
const CLAUDE_POLLING_PATH = path.join(os.homedir(), ".ai-usage", "claude-polling.json");
const CLAUDE_POLL_INTERVAL_MS = 5 * 60 * 1000;
// A timer firing just before the interval is up must not skip a whole cycle.
const CLAUDE_POLL_SLACK_MS = 15 * 1000;

class UsageLimitError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "UsageLimitError";
    this.code = code;
  }
}

function clampPercentage(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return 0;
  }
  return Math.min(100, Math.max(0, parsed));
}

function isoFromUnixSeconds(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return null;
  }
  return new Date(parsed * 1000).toISOString();
}

function normalizeIso(value) {
  if (!value) {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function readJson(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new UsageLimitError("missing-credentials", `Credentials not found at ${filePath}`);
    }
    throw new UsageLimitError("credentials", `Could not read credentials at ${filePath}`);
  }
}

async function requestJson(url, options, fetchImpl = fetch) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetchImpl(url, {
      ...options,
      signal: controller.signal,
    });

    if (response.status === 401 || response.status === 403) {
      throw new UsageLimitError("auth", "Sign-in has expired");
    }
    if (response.status === 429) {
      const service = url === CLAUDE_USAGE_URL ? "Claude usage service" : "Usage service";
      const error = new UsageLimitError("rate-limit", `${service} is throttling requests`);
      error.retryAfter = response.headers?.get("retry-after");
      throw error;
    }
    if (!response.ok) {
      throw new UsageLimitError("request", `Usage service returned ${response.status}`);
    }

    return await response.json();
  } catch (error) {
    if (error instanceof UsageLimitError) {
      throw error;
    }
    if (error.name === "AbortError") {
      throw new UsageLimitError("timeout", "Usage service timed out");
    }
    throw new UsageLimitError("network", "Usage service could not be reached");
  } finally {
    clearTimeout(timeout);
  }
}

function retryDelay(value, now) {
  if (value == null || value === "") return 0;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : Math.max(0, Date.parse(value) - now) || 0;
}

// The other app can have the file open at the moment of the rename on Windows.
async function replaceFile(tempPath, targetPath) {
  try {
    await fs.rename(tempPath, targetPath);
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 100));
    await fs.rename(tempPath, targetPath);
  }
}

function createClaudeLoader({
  cachePath = CLAUDE_POLLING_PATH,
  credentials = () => readJson(path.join(os.homedir(), ".claude", ".credentials.json")),
  now = Date.now,
} = {}) {
  let state = { nextAttemptAt: 0, failures: 0, snapshot: null };
  let loaded = false;
  let seenReceivedAt = null;
  let pending = null;
  async function load(fetchImpl) {
    // Re-read every time: the other app may have fetched or hit a cooldown. An
    // unreadable file keeps the state in memory, so it cannot bypass a backoff.
    try {
      const saved = JSON.parse(await fs.readFile(cachePath, "utf8"));
      if (Number.isFinite(saved.nextAttemptAt) && Number.isFinite(saved.failures)) state = saved;
    } catch {}
    if (!loaded) {
      seenReceivedAt = state.snapshot?.receivedAt ?? null;
      loaded = true;
    }
    const cached = () => {
      // A clean reading is live the first time this app sees it, whichever app
      // fetched it, so the session tracker keeps getting fresh samples.
      if (!state.message && state.snapshot && state.snapshot.receivedAt !== seenReceivedAt) {
        seenReceivedAt = state.snapshot.receivedAt;
        return { ...state.snapshot, cached: false };
      }
      const retryAt = new Date(state.nextAttemptAt).toISOString();
      const notice = state.message || "Waiting for the next usage refresh";
      if (state.snapshot) return { ...state.snapshot, cached: true, failed: Boolean(state.message), notice, retryAt };
      return { id: "claude", label: "Claude", detail: "Claude Code plan",
        error: { code: state.code || "rate-limit", message: `${notice}. Next attempt: ${new Date(state.nextAttemptAt).toLocaleString()}` } };
    };
    const slack = state.message ? 0 : CLAUDE_POLL_SLACK_MS;
    const waiting = now() < state.nextAttemptAt - slack;
    const authFailure = state.code === "auth" || state.code === "missing-credentials";
    if (waiting && !authFailure) return cached();

    // A new CLI login can recover an auth failure immediately. Only persist a
    // fingerprint; credentials must never be copied into the polling cache.
    let oauth, credentialError, credentialFingerprint = null;
    try {
      oauth = (await credentials()).claudeAiOauth;
      if (oauth?.accessToken) {
        credentialFingerprint = createHash("sha256")
          .update(JSON.stringify([oauth.accessToken, oauth.expiresAt ?? null]))
          .digest("hex");
      }
    } catch (error) {
      credentialError = error;
    }
    if (waiting && (!credentialFingerprint || credentialFingerprint === state.credentialFingerprint)) return cached();
    try {
      if (credentialError) throw credentialError;
      if (!oauth?.accessToken) throw new UsageLimitError("missing-credentials", "Claude Code is not signed in");
      if (Number(oauth.expiresAt) > 0 && Number(oauth.expiresAt) <= now()) throw new UsageLimitError("auth", "Claude Code sign-in has expired");
      const response = await requestJson(CLAUDE_USAGE_URL, {
        method: "GET",
        headers: { Authorization: `Bearer ${oauth.accessToken}`, "anthropic-beta": "oauth-2025-04-20" },
      }, fetchImpl);
      const windows = {};
      for (const [key, field, label] of [["session", "five_hour", "5h"], ["weekly", "seven_day", "7d"]]) {
        const value = response[field];
        if (typeof value?.utilization === "number" && Number.isFinite(value.utilization)) {
          windows[key] = { label, usedPercent: clampPercentage(value.utilization), resetsAt: normalizeIso(value.resets_at) };
        }
      }
      if (!windows.session || !windows.weekly) throw new UsageLimitError("unavailable", "Claude usage windows were not returned");
      state = { nextAttemptAt: now() + CLAUDE_POLL_INTERVAL_MS, failures: 0, snapshot: {
        id: "claude", label: "Claude", detail: "Claude Code plan", windows,
        receivedAt: new Date(now()).toISOString(),
      } };
    } catch (error) {
      state.failures = Math.min((state.failures || 0) + 1, 10);
      const delay = error.code === "rate-limit"
        ? Math.max(retryDelay(error.retryAfter, now()), Math.min(60 * 60 * 1000, CLAUDE_POLL_INTERVAL_MS * 2 ** (state.failures - 1)))
        : CLAUDE_POLL_INTERVAL_MS;
      state.nextAttemptAt = now() + delay;
      state.message = error.message;
      state.code = error.code;
      state.credentialFingerprint = credentialFingerprint;
      if (error.code === "auth" || error.code === "missing-credentials") state.snapshot = null;
    }
    // Persist cooldown and last reading so restarting cannot accidentally bypass backoff.
    // Written through a temp file so the other app never reads half a file.
    const tempPath = `${cachePath}.${process.pid}.tmp`;
    try {
      await fs.mkdir(path.dirname(cachePath), { recursive: true });
      await fs.writeFile(tempPath, JSON.stringify(state));
      await replaceFile(tempPath, cachePath);
    } catch { // A read-only cache must not break a successful live reading.
      await fs.rm(tempPath, { force: true }).catch(() => {});
    }
    return cached();
  }
  return (fetchImpl = fetch) => {
    if (!pending) pending = load(fetchImpl).finally(() => { pending = null; });
    return pending;
  };
}

const fetchClaudeLimits = createClaudeLoader();

async function fetchCodexLimits(fetchImpl = fetch) {
  const credentialPath = path.join(os.homedir(), ".codex", "auth.json");
  const credentials = await readJson(credentialPath);
  const tokens = credentials.tokens;

  if (!tokens?.access_token) {
    throw new UsageLimitError("missing-credentials", "Codex is not signed in");
  }

  const headers = {
    Authorization: `Bearer ${tokens.access_token}`,
    "User-Agent": "codex-cli",
  };
  if (tokens.account_id) {
    headers["ChatGPT-Account-Id"] = tokens.account_id;
  }

  const response = await requestJson(
    CODEX_USAGE_URL,
    {
      method: "GET",
      headers,
    },
    fetchImpl,
  );
  const limits = response.rate_limit;

  if (!limits) {
    throw new UsageLimitError("unavailable", "Codex rate limits were not returned");
  }

  return {
    id: "codex",
    label: "GPT / Codex",
    detail: "ChatGPT plan",
    windows: {
      session: {
        label: "5h",
        usedPercent: clampPercentage(limits.primary_window?.used_percent),
        resetsAt: isoFromUnixSeconds(limits.primary_window?.reset_at),
      },
      weekly: {
        label: "7d",
        usedPercent: clampPercentage(limits.secondary_window?.used_percent),
        resetsAt: isoFromUnixSeconds(limits.secondary_window?.reset_at),
      },
    },
  };
}

function createKoffiCredentialReader() {
  if (process.platform !== "win32") {
    return null;
  }
  try {
    const koffi = require("koffi");
    const FILETIME = koffi.struct("CRED_FILETIME", {
      dwLowDateTime: "uint32",
      dwHighDateTime: "uint32",
    });
    const CREDENTIALW = koffi.struct("CREDENTIALW", {
      Flags: "uint32",
      Type: "uint32",
      TargetName: "str16",
      Comment: "str16",
      LastWritten: FILETIME,
      CredentialBlobSize: "uint32",
      CredentialBlob: "uint8*",
      Persist: "uint32",
      AttributeCount: "uint32",
      Attributes: "void*",
      TargetAlias: "str16",
      UserName: "str16",
    });
    const advapi32 = koffi.load("advapi32.dll");
    const CredReadW = advapi32.func(
      "bool __stdcall CredReadW(str16 TargetName, uint32 Type, uint32 Flags, _Out_ CREDENTIALW **Credential)",
    );
    const CredFree = advapi32.func("void __stdcall CredFree(void *Buffer)");

    return (target) => {
      const out = [null];
      if (!CredReadW(target, 1, 0, out) || !out[0]) {
        return null;
      }
      try {
        const cred = koffi.decode(out[0], CREDENTIALW);
        if (!cred.CredentialBlob || !cred.CredentialBlobSize) {
          return null;
        }
        const bytes = koffi.decode(cred.CredentialBlob, "uint8", cred.CredentialBlobSize);
        const buf = Buffer.from(bytes);
        const looksUtf16 = buf.length >= 4 && buf[1] === 0 && buf[3] === 0;
        return buf.toString(looksUtf16 ? "utf16le" : "utf8");
      } finally {
        CredFree(out[0]);
      }
    };
  } catch {
    return null;
  }
}

let koffiCredentialReader = undefined;

function readWindowsCredentialPowerShell(target) {
  return new Promise((resolve, reject) => {
    const escapedTarget = String(target).replaceAll("'", "''");
    const script = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class TokenLedgerCredReader {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }
  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern bool CredRead(string target, uint type, uint reservedFlag, out IntPtr credentialPtr);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern void CredFree(IntPtr cred);
  public static string ReadSecret(string target) {
    IntPtr ptr;
    if (!CredRead(target, 1, 0, out ptr)) return null;
    try {
      var cred = Marshal.PtrToStructure<CREDENTIAL>(ptr);
      if (cred.CredentialBlob == IntPtr.Zero || cred.CredentialBlobSize == 0) return null;
      byte[] bytes = new byte[cred.CredentialBlobSize];
      Marshal.Copy(cred.CredentialBlob, bytes, 0, (int)cred.CredentialBlobSize);
      bool looksUtf16 = bytes.Length >= 4 && bytes[1] == 0 && bytes[3] == 0;
      return looksUtf16 ? Encoding.Unicode.GetString(bytes) : Encoding.UTF8.GetString(bytes);
    } finally {
      CredFree(ptr);
    }
  }
}
"@
$secret = [TokenLedgerCredReader]::ReadSecret('${escapedTarget}')
if ($null -ne $secret) { [Console]::Out.Write($secret) }
`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
      { windowsHide: true, timeout: CREDENTIAL_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout || null);
      },
    );
  });
}

async function readWindowsCredential(target) {
  if (process.platform !== "win32") {
    return null;
  }
  if (koffiCredentialReader === undefined) {
    koffiCredentialReader = createKoffiCredentialReader();
  }
  if (koffiCredentialReader) {
    try {
      return koffiCredentialReader(target);
    } catch {
      return null;
    }
  }
  return readWindowsCredentialPowerShell(target);
}

async function readGeminiCredentials() {
  if (process.platform === "win32") {
    try {
      const raw = await readWindowsCredential(GEMINI_CREDENTIAL_TARGET);
      if (raw) {
        return JSON.parse(raw);
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new UsageLimitError("credentials", "Could not parse Antigravity credentials");
      }
    }
  }

  return readJson(path.join(os.homedir(), ".gemini", "oauth_creds.json"));
}

function geminiToken(saved) {
  const token = saved?.token || saved;
  const expiry = token?.expiry ?? token?.expiry_date ?? token?.expiresAt;
  return {
    accessToken: token?.access_token || token?.accessToken,
    expiryMs: typeof expiry === "number" ? expiry : Date.parse(expiry),
  };
}

async function antigravityCommand() {
  if (process.platform !== "win32") return "agy";
  const install = path.join(os.homedir(), ".t3", "tools", "antigravity-acp", `win32-${process.arch}`);
  try {
    const { releaseId } = await readJson(path.join(install, "active.json"));
    if (/^[a-f0-9]{64}$/.test(releaseId)) {
      const command = path.join(install, "versions", releaseId, "agy.exe");
      await fs.access(command);
      return command;
    }
  } catch {}
  return "agy.exe";
}

async function runAntigravityModels() {
  const command = await antigravityCommand();
  // Listing models lets Antigravity renew its own saved OAuth token.
  await new Promise((resolve, reject) => {
    execFile(command, ["models"], {
      cwd: os.homedir(),
      // Stop agy updating itself: it would replace T3 Code's managed copy.
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      windowsHide: true,
      timeout: GEMINI_RENEWAL_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    }, (error) => {
      if (error?.code === "ENOENT") {
        reject(new UsageLimitError("auth", "Re-sign in to Antigravity"));
      } else if (error) {
        reject(new UsageLimitError("unavailable", "Antigravity could not renew the sign-in"));
      } else {
        resolve();
      }
    });
  });
}

async function renewGeminiCredentials(credentials, now) {
  await fs.mkdir(path.dirname(GEMINI_RENEWAL_LOCK), { recursive: true });
  const deadline = Date.now() + GEMINI_RENEWAL_TIMEOUT_MS + 1000;
  do {
    const saved = await credentials();
    if (geminiToken(saved).expiryMs > now()) return saved;

    try {
      await fs.mkdir(GEMINI_RENEWAL_LOCK);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      // Another app may be renewing. Recover a lock left by a crashed process.
      const lock = await fs.stat(GEMINI_RENEWAL_LOCK).catch(() => null);
      if (lock && Date.now() - lock.mtimeMs > 2 * GEMINI_RENEWAL_TIMEOUT_MS) {
        await fs.rmdir(GEMINI_RENEWAL_LOCK).catch(() => {});
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
      continue;
    }

    try {
      const latest = await credentials();
      if (geminiToken(latest).expiryMs > now()) return latest;
      await runAntigravityModels();
      return await credentials();
    } finally {
      await fs.rmdir(GEMINI_RENEWAL_LOCK).catch(() => {});
    }
  } while (Date.now() < deadline);

  throw new UsageLimitError("unavailable", "Antigravity sign-in is still renewing");
}

function parseGeminiQuotaSummary(response) {
  const groups = Array.isArray(response?.groups) ? response.groups : [];
  const allBuckets = groups.flatMap((group) =>
    (Array.isArray(group?.buckets) ? group.buckets : []).map((bucket) => ({
      ...bucket,
      groupDisplayName: group?.displayName || "",
    })),
  );

  const findBucket = (bucketId, windowName) =>
    allBuckets.find((bucket) => bucket.bucketId === bucketId) ||
    allBuckets.find(
      (bucket) =>
        bucket.window === windowName &&
        /gemini/i.test(bucket.groupDisplayName) &&
        !/argon/i.test(bucket.groupDisplayName),
    );

  const toWindow = (bucket, label) => {
    if (!bucket) {
      return null;
    }
    // Proto3 omits default 0.0 float values when remaining quota reaches 0%.
    const remaining =
      bucket.remainingFraction === undefined || bucket.remainingFraction === null
        ? 0
        : Number(bucket.remainingFraction);
    if (!Number.isFinite(remaining)) {
      return null;
    }
    return {
      label,
      usedPercent: clampPercentage((1 - remaining) * 100),
      resetsAt: normalizeIso(bucket.resetTime),
    };
  };

  const session = toWindow(findBucket("gemini-5h", "5h"), "5h");
  const weekly = toWindow(findBucket("gemini-weekly", "weekly"), "7d");
  if (!session || !weekly) {
    return null;
  }

  return { session, weekly };
}

async function fetchGeminiLimits(
  fetchImpl = fetch,
  { credentials = readGeminiCredentials, renew = renewGeminiCredentials, now = Date.now } = {},
) {
  let { accessToken, expiryMs } = geminiToken(await credentials());
  if (!accessToken) {
    throw new UsageLimitError("missing-credentials", "Sign in to Antigravity");
  }

  if (Number.isFinite(expiryMs) && expiryMs > 0 && expiryMs <= now()) {
    ({ accessToken, expiryMs } = geminiToken(await renew(credentials, now)));
    if (!accessToken || !(expiryMs > now())) {
      throw new UsageLimitError("auth", "Re-sign in to Antigravity");
    }
  }

  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    "User-Agent": GEMINI_USER_AGENT,
  };

  let lastError = null;
  for (const url of GEMINI_USAGE_URLS) {
    try {
      const response = await requestJson(
        url,
        {
          method: "POST",
          headers,
          body: "{}",
        },
        fetchImpl,
      );
      const windows = parseGeminiQuotaSummary(response);
      if (windows) {
        return {
          id: "gemini",
          label: "Gemini",
          detail: "Antigravity plan",
          windows,
        };
      }
      lastError = new UsageLimitError("unavailable", "Gemini usage windows were not returned");
    } catch (error) {
      if (error.code === "auth") {
        throw error;
      }
      lastError = error;
    }
  }

  throw lastError || new UsageLimitError("unavailable", "Gemini usage windows were not returned");
}

function createGeminiLoader({ cachePath = GEMINI_READING_PATH, fetchLimits = fetchGeminiLimits, now = Date.now } = {}) {
  let lastReading = null;
  let pending = null;

  async function load(fetchImpl) {
    try {
      const provider = await fetchLimits(fetchImpl);
      lastReading = { windows: provider.windows, receivedAt: new Date(now()).toISOString() };
    } catch (error) {
      const saved = await readJson(cachePath).catch(() => null);
      if (saved?.windows?.session && saved?.windows?.weekly &&
          normalizeIso(saved.receivedAt) && (!lastReading || saved.receivedAt > lastReading.receivedAt)) {
        lastReading = { windows: saved.windows, receivedAt: saved.receivedAt };
      }
      if (!lastReading) throw error;
      const needsSignIn = error.code === "auth" || error.code === "missing-credentials";
      return {
        id: "gemini",
        label: "Gemini",
        detail: "Antigravity plan",
        ...lastReading,
        cached: true,
        failed: true,
        failureCode: error.code,
        notice: needsSignIn ? "Re-sign in to Antigravity" : error.message || "Gemini usage is unavailable",
      };
    }

    const tempPath = `${cachePath}.${process.pid}.tmp`;
    try {
      await fs.mkdir(path.dirname(cachePath), { recursive: true });
      await fs.writeFile(tempPath, JSON.stringify(lastReading));
      await replaceFile(tempPath, cachePath);
    } catch {
      await fs.rm(tempPath, { force: true }).catch(() => {});
    }
    return { id: "gemini", label: "Gemini", detail: "Antigravity plan", ...lastReading };
  }

  return (fetchImpl = fetch) => {
    if (!pending) pending = load(fetchImpl).finally(() => { pending = null; });
    return pending;
  };
}

const loadGeminiLimits = createGeminiLoader();

async function settleProvider(id, label, detail, loader) {
  try {
    return await loader();
  } catch (error) {
    return {
      id,
      label,
      detail,
      error: {
        code: error.code || "unknown",
        message: error.message || "Usage is unavailable",
      },
    };
  }
}

async function fetchRateLimits(fetchImpl = fetch) {
  const [claude, codex, gemini] = await Promise.all([
    settleProvider("claude", "Claude", "Claude Code plan", () =>
      fetchClaudeLimits(fetchImpl),
    ),
    settleProvider("codex", "GPT / Codex", "ChatGPT plan", () =>
      fetchCodexLimits(fetchImpl),
    ),
    settleProvider("gemini", "Gemini", "Antigravity plan", () =>
      loadGeminiLimits(fetchImpl),
    ),
  ]);

  return {
    claude,
    codex,
    gemini,
    fetchedAt: new Date().toISOString(),
  };
}

module.exports = {
  createClaudeLoader,
  createGeminiLoader,
  retryDelay,
  clampPercentage,
  fetchClaudeLimits,
  fetchCodexLimits,
  fetchGeminiLimits,
  fetchRateLimits,
  isoFromUnixSeconds,
  normalizeIso,
  parseGeminiQuotaSummary,
};
