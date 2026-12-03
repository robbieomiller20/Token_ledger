# Token Ledger

An Electron dashboard around [ccusage](https://github.com/ccusage/ccusage) with:

- live Claude Code, Codex, and Gemini (Antigravity) plan-limit meters;
- daily cost and token charts;
- per-agent filtering;
- a polished daily usage table;
- a cumulative $40/month allowance starting in May 2026;
- automatic refresh every five minutes and a manual refresh button.

## Run

```powershell
npm install
npm start
```

### One-click launch (Windows)

Create Desktop and Start Menu shortcuts that launch the app directly without
opening a terminal window:

```powershell
npm run shortcut
```

Re-run this command if you move the project folder.

The app runs the ccusage 20.0.51 binary that `npm install` puts in
`node_modules`: `daily --by-agent --json`, one load for every agent, including
Antigravity conversation directories under `~/.gemini/antigravity` and T3 Code's
Antigravity ACP provider folders. The first refresh after launch scans the whole
history. Later refreshes rescan only yesterday and today (`--since`,
`--single-thread`) and merge them over the cached older days, with a full
rescan every six hours. Scans run at below-normal priority. If the pinned binary
is missing, the app falls back to `npx --yes ccusage@20.0.51`. When bumping the
pin, change both `CCUSAGE_SPEC` in `src/main/ccusage.js` and `package.json`, and
check that `daily` still accepts `--single-thread`.
The version is pinned so an upstream regression cannot break the dashboard
(20.0.21 failed outright on an empty Antigravity conversation database). Older
pins also miss Codex `.jsonl.zst` history and Gemini 4 Neon pricing. See the
`CCUSAGE_SPEC` comment in `src/main/ccusage.js` before bumping it.

## Collect usage from other machines

Run the headless exporter under the same OS account as the coding agents on
each worker. It uses the same supported local logs as the desktop app, with
embedded API price estimates. It writes daily totals by agent and model. The
reports contain no prompts, transcripts, or sign-in tokens.

On the worker, install dependencies with `npm ci --omit=dev` and run:

```text
node scripts/export-usage.js --device raspberry-pi --timezone America/Indiana/Indianapolis --watch
```

Use the desktop's IANA time zone on every worker. On the desktop, run
`node -p "Intl.DateTimeFormat().resolvedOptions().timeZone"` to look it up.
`--watch` scans every five minutes and retries failed writes. For a one-time
scan, omit `--watch`. Run one exporter per device ID.

On the desktop, list your workers in `~/.ai-usage/token-ledger/devices.json`:

```json
{
  "devices": [
    { "id": "raspberry-pi", "ssh": "rob@raspberrypi.local" },
    "rob-laptop"
  ]
}
```

- For Linux and macOS workers, the `ssh` entry pulls the report from
  `~/.ai-usage/token-ledger/export/<id>.json`. The desktop needs a working SSH
  key and a verified `known_hosts` entry. Ledger retains the last successful
  transfer locally for times when the worker is offline.
- A bare ID reads `~/.ai-usage/token-ledger/incoming/<id>/usage.json` on the
  desktop. For a Windows worker, share its incoming folder with that worker
  and pass `--output '\\DESKTOP\TokenLedgerLaptop\usage.json'` to the exporter
  in addition to `--device rob-laptop`. Keep this write share separate from
  the read-only Git share.

The daily charts, agent filters, totals, allowance comparison, and widget cost
include one report per device. The dashboard marks missing reports and reports
more than 20 minutes old. Reports retain days that disappear from a worker's
logs and replace each day the exporter can still read. A daily snapshot cannot
recover usage from logs that were already gone at the first scan or detect
individual missing entries in a partly retained day. Keep each machine's logs
local to avoid importing a copied session twice. The five-hour and seven-day
session token totals continue to use the desktop's logs. Plan meters use the
desktop's signed-in accounts.

## Pull an LFS project from the desktop

Publish Git `main` and its locally available LFS objects to a dedicated bare
repository. The mirror must be on the same volume as the source LFS cache so
the publisher can hard-link the objects. It updates `main` after the asset
objects are in place. Run it again after committing new work on desktop `main`.

```powershell
.\scripts\publish-desktop-main.ps1 -Source 'C:\path\to\game' -Mirror 'C:\path\to\DesktopRepos\game.git'
```

Share the mirror's parent folder with the worker over authenticated SMB with
read-only access. On the Windows worker, map the share to a drive such as `R:`
and create a fresh checkout:

```powershell
$desktopRepo = 'file:///R:/game.git'
git clone --no-local --no-checkout --single-branch --branch main $desktopRepo game
git -C game lfs install --local --skip-smudge
git -C game config --local lfs.url $desktopRepo
git -C game checkout HEAD -- .
git -C game lfs pull origin
```

For subsequent updates on `main`, run `git pull --ff-only` and `git lfs pull
origin`. Both use the mapped desktop share. The explicit local LFS URL prevents
a project `.lfsconfig` from routing downloads to GitHub. Code-only workers can
skip the explicit LFS pull. Build and dependency setup remain per machine.

If Git LFS leaves pointers in a Windows checkout, run
`hydrate-lan-lfs.ps1 -GamePath . -Mirror 'R:\game.git'` from the checkout.
It copies the desktop mirror's LFS cache and checks out the assets locally.
The checkout must be on the commit published by the desktop mirror.

Claude plan limits use the existing CLI sign-in in `~/.claude/.credentials.json`.
No active terminal session or status-line setup is needed. Codex uses
`~/.codex/auth.json`. Gemini uses the existing Antigravity sign-in stored in
Windows Credential Manager (`gemini:antigravity`, with `~/.gemini/oauth_creds.json`
as fallback). Credentials remain in the main process.

When Gemini's access token expires, Token Ledger runs the installed Antigravity
CLI's `agy models` command to renew the sign-in and reads the new token. It
checks T3 Code's bundled CLI and then the system PATH. If Gemini quota cannot be
refreshed, the last reading in `~/.ai-usage/gemini-quota.json` is marked stale
and excluded from session tracking. AI Usage Widget shares that cache.

Claude polling is limited to once every five minutes, including manual refreshes.
On HTTP 429, retries back off from five minutes up to one hour and respect longer
`Retry-After` delays. The cooldown and last successful reading persist in
`~/.ai-usage/claude-polling.json`, which is shared with the AI Usage Widget so the
two apps make one request per interval between them. A reading the widget fetched
counts as live the first time Token Ledger sees it. Cached readings display their timestamp and next attempt,
and are not recorded as fresh session checkpoints. Authentication failures clear the
cached reading. After a new CLI sign-in, the next refresh retries an authentication
failure immediately. Unchanged credentials and service throttling still respect
their cooldowns. The usage endpoint can still throttle requests; backoff does not
guarantee availability.

Five-hour and seven-day session tracking checks the live limits every 10 minutes
by default while Token Ledger is open. Completed sessions are saved to
`data/completed-five-hour-sessions.csv` and
`data/completed-seven-day-sessions.csv`; the interval can be changed in the app.
Both ledgers have an Export XLSX button for creating Excel workbooks in
`data/`. Token Ledger also captures a checkpoint 30 seconds before each known
five-hour or seven-day reset and another checkpoint when the app closes.
Completed records prefer the latest checkpoint before the reset and identify its
source in the app, CSV, and Excel export.
If the app records a later live sample before the reset, that sample supersedes
the app-close fallback.
Moving `reset_at` estimates only reschedule that checkpoint; a completed
five-hour record is created when the provider's utilization percentage drops.
Seven-day records use the same drop signal, with a reset-time-only fallback for
idle weekly windows.

Claude session usage is summed straight from the Claude Code transcripts, by
each record's own timestamp, over the window recorded in `usage_window_start`
and `usage_window_end`. It is priced at Anthropic's published API rates in
`src/main/claude-pricing.js`, with advisor calls billed to the advisor's model.
Diffing ccusage's all-time totals instead let Claude Code's transcript cleanup
zero a session, and let a ccusage change dump old usage into whichever session
was open. Codex sessions still use that diff, and so does a Claude record whose
transcripts could not be read; `usage_source` says which. Models missing from
the price table are listed in `unpriced_models` and count as $0.

To recompute older Claude rows, close Token Ledger and run
`node scripts/recompute-session-usage.js --since YYYY-MM-DD`, then repeat with
`--apply` to save. The state file is backed up first. Choose a date the
transcripts still cover: Claude Code deletes old ones, and a window with none
left would be rewritten as zero.
