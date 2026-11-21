// Offline temporal and actual shell-wiring checks. No delivery or network calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { decideWatchdogCoverageWindow, WATCHDOG_COVERAGE_CRON } from "./alpha-watchdog-coverage-window.mjs";

const decide = (time, overrides = {}) => decideWatchdogCoverageWindow({
  eventName: "schedule", schedule: WATCHDOG_COVERAGE_CRON, now: new Date(time), ...overrides,
});
for (const time of ["2026-10-01T00:08:24Z", "2026-10-01T14:17:00Z", "2026-10-01T20:36:59.999Z"]) {
  assert.deepEqual(decide(time), { state: "check", issueDate: "2026-09-30", basis: "closed_day" });
}
for (const time of ["2026-10-01T20:37:00Z", "2026-10-01T23:59:59.999Z", "2026-10-01T16:37:00-04:00"]) {
  assert.deepEqual(decide(time), { state: "check", issueDate: "2026-10-01", basis: "scheduled" });
}
for (const [time, date] of [["2026-12-31T21:00:00Z", "2026-12-31"], ["2027-01-01T21:00:00Z", "2027-01-01"], ["2028-02-29T21:00:00Z", "2028-02-29"]]) {
  assert.equal(decide(time).issueDate, date);
}
assert.deepEqual(decide("2026-10-02T00:08:24Z"), { state: "check", issueDate: "2026-10-01", basis: "closed_day" });
assert.deepEqual(decide("2026-10-01T00:08:24Z", { eventName: "workflow_dispatch", schedule: undefined }),
  { state: "check", issueDate: "2026-10-01", basis: "manual" });
assert.equal(decide("2026-10-01T21:00:00Z", { schedule: undefined }).reason, "schedule_unrecognized");
assert.equal(decide("2026-10-01T21:00:00Z", { schedule: "37 19 * * *" }).reason, "schedule_unrecognized");
assert.equal(decide("2026-10-01T21:00:00Z", { eventName: "push" }).reason, "event_unrecognized");
for (const now of [new Date(NaN), undefined, null, "2026-10-01T21:00:00Z", new Date("1999-01-01T21:00:00Z"), new Date("+010000-01-01T21:00:00Z")]) {
  assert.equal(decide(undefined, { now }).reason, "clock_invalid");
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const helper = relative(root, resolve(root, "scripts/alpha-watchdog-coverage-window.mjs"));
const baseEnv = Object.fromEntries(["PATH", "SystemRoot", "HOME", "USER", "LANG", "TMPDIR"].flatMap(key =>
  process.env[key] ? [[key, process.env[key]]] : []));
const freezeClock = time => "data:text/javascript," + encodeURIComponent(
  `const OriginalDate = Date; globalThis.Date = class extends OriginalDate { constructor(...args) { super(...(args.length ? args : [${JSON.stringify(time)}])); } };`);
function cli(time, eventName = "schedule", schedule = WATCHDOG_COVERAGE_CRON) {
  return spawnSync(process.execPath, ["--import", freezeClock(time), helper], {
    cwd: root, env: { ...baseEnv, GITHUB_EVENT_NAME: eventName, WATCHDOG_CRON: schedule },
    encoding: "utf8", timeout: 3000, maxBuffer: 4096, windowsHide: true,
  });
}
const early = cli("2026-10-01T00:08:24Z");
assert.equal(early.error, undefined);
assert.equal(early.status, 0);
assert.equal(early.stdout, "2026-09-30 closed_day");
assert.equal(early.stderr.trim(), "Watchdog timing unverified: scheduled_window_not_due");
for (const eventName of ["schedule", "workflow_dispatch"]) {
  const result = cli("2026-10-01T20:37:00Z", eventName);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, `2026-10-01 ${eventName === "schedule" ? "scheduled" : "manual"}`);
  assert.equal(result.stderr, "");
}
const manualEarly = cli("2026-10-01T00:08:24Z", "workflow_dispatch");
assert.equal(manualEarly.status, 0);
assert.equal(manualEarly.stdout, "2026-10-01 manual");
assert.equal(manualEarly.stderr, "");
for (const [time, cron, reason] of [
  ["2026-10-01T21:00:00Z", "37 19 * * *", "schedule_unrecognized"],
  ["invalid", WATCHDOG_COVERAGE_CRON, "clock_invalid"],
]) {
  const result = cli(time, "schedule", cron);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 2);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim(), "Watchdog timing unverified: " + reason);
}
const rejected = cli("2026-10-01T21:00:00Z", "private-input", "private-input");
assert.equal(rejected.status, 2);
assert.ok(!rejected.stderr.includes("private-input"), "only fixed reasons are logged");

const workflow = load(readFileSync(resolve(root, ".github/workflows/letter-watchdog.yml"), "utf8"));
assert.deepEqual(workflow.on.schedule, [{ cron: WATCHDOG_COVERAGE_CRON }]);
const step = workflow.jobs["check-delivery"].steps.find(step => step.run?.includes("COUNTS=$(RESPONSE="));
assert.equal(step.env.WATCHDOG_CRON, "${{ github.event.schedule }}");
const script = step.run;
const guardStart = script.indexOf('TIMING_SEARCH_PHRASE="Daily letter watchdog timing unverified"');
const pausedGate = script.indexOf('if [ "${MODE}" = "paused" ]; then');
assert.ok(pausedGate >= 0 && guardStart > pausedGate);
const guard = script.slice(guardStart);
assert.ok(guard.includes("/rest/v1/rpc/watchdog_issue_delivery_check"));
assert.match(guard, /WINDOW_CHECK_EXIT=\$\?/);
assert.match(guard, /if \[ "\${WINDOW_CHECK_EXIT\}" -ne 0 \]; then[\s\S]*?send_resend_alert[\s\S]*?open_or_update_issue[\s\S]*?exit 1/);
assert.match(guard, /if \[ "\${COVERAGE_BASIS\}" = "scheduled" \]; then\s+close_issue_if_open/);
assert.ok(!guard.includes('close_issue_if_open "Daily letter send may'), "unknown timing cannot close delivery alerts");
const unknownTimingBranch = script.slice(guardStart, script.indexOf("read -r ISSUE_DATE", guardStart));
assert.ok(!unknownTimingBranch.includes("watchdog_issue_delivery_check"), "unknown timing cannot query delivery coverage");
assert.ok(!script.includes("CUTOFF=$(date -u"), "no blind current-day or previous-day cutoff");
assert.match(script, /-d "\{\\"issue_date\\": \\"\${ISSUE_DATE\}\\"\}"/);
assert.match(script, /checked_issue_date === process\.env\.ISSUE_DATE_TO_CHECK/);
assert.match(script, /COVERAGE_BASIS.*closed_day/);
assert.ok(!script.includes('close_issue_if_open "Daily letter issue coverage unverified'), "date-scoped misses are never closed by a healthy date");
assert.ok(!script.includes('close_issue_if_open "Daily letter issue coverage incomplete'), "date-scoped partial alerts are never closed by a healthy date");
assert.ok(!script.includes("same-day acceptance") && !script.includes("acceptance recorded within UTC"), "claim markers do not prove provider acceptance time");
assert.ok(script.includes("The marker can precede provider acceptance") && script.includes("or authorize retries"), "the bounded aggregate states its timing and retry limits");

// Execute only the exact new shell guard with alert/issue functions stubbed.
// The actual helper uses a frozen local clock. No curl/gh/database is reachable.
let shellCases = 0;
if (process.platform === "linux") {
  const timingIssue = "Daily letter watchdog timing unverified";
  const shell = `set -uo pipefail
set +e
ISSUE_CHANNEL_FAILED=0
send_resend_alert() { printf 'ops_alert:%s\\n' "$1"; }
open_or_update_issue() {
  printf 'opened_issue:%s\\n' "$1"
  if [ "$1" = "${timingIssue}" ]; then return "\${FIXTURE_TIMING_ISSUE_EXIT:-0}"; fi
}
close_issue_if_open() {
  if [ "$1" = "${timingIssue}" ]; then
    printf 'timing_resolved\\n'
  else
    printf 'coverage_resolved:%s\\n' "$1"
  fi
}
curl() {
  printf 'coverage_rpc\\n' >&2
  printf '[{"checked_issue_date":"%s","uncovered_count":%s,"active_subscriber_count":%s}]' "\${FIXTURE_DATE:-$ISSUE_DATE}" "\${FIXTURE_UNCOVERED:-0}" "\${FIXTURE_ACTIVE:-3}"
  return "\${FIXTURE_RPC_EXIT:-0}"
}
${guard}`;
  const late = "2026-11-21T01:41:00Z";
  const due = "2026-11-20T20:37:00Z";
  const timingWarning = "::warning::Watchdog schedule timing remains unverified.";
  const timingAlert = "ops_alert:[alpha] Watchdog timing unverified";
  const timingIssueWrite = "opened_issue:" + timingIssue;
  const lateSignals = [timingWarning, timingAlert, timingIssueWrite, "2026-11-20, basis: closed_day"];
  const covered = "OK: 0/3 currently eligible readers lack bounded accepted-issue evidence for 2026-11-20";
  const unverifiableAlert = "ops_alert:[alpha] Watchdog could not verify issue acceptance";
  const cases = [
    { name: "late covered", time: late, exit: 0, output: [...lateSignals, covered] },
    { name: "late empty audience", time: late, exit: 0, fixture: { FIXTURE_ACTIVE: "0" },
      output: [...lateSignals, "OK: 0/0"] },
    { name: "late partial coverage", time: late, exit: 1, fixture: { FIXTURE_UNCOVERED: "1" },
      output: [...lateSignals, "ops_alert:[alpha] Issue 2026-11-20 coverage incomplete",
        "opened_issue:Daily letter issue coverage incomplete (2026-11-20)", "1/3 currently eligible readers", "2 covered"] },
    { name: "late zero coverage", time: late, exit: 1, fixture: { FIXTURE_UNCOVERED: "3" },
      output: [...lateSignals, "ops_alert:[alpha] Issue 2026-11-20 coverage unverified",
        "opened_issue:Daily letter issue coverage unverified (2026-11-20)", "3/3 currently eligible readers"] },
    { name: "late wrong coverage date", time: late, exit: 1, fixture: { FIXTURE_DATE: "2026-11-21" },
      output: [...lateSignals, unverifiableAlert, "opened_issue:Daily letter issue coverage unverified (2026-11-20)"] },
    { name: "late RPC failure", time: late, exit: 1, fixture: { FIXTURE_RPC_EXIT: "28" },
      output: [...lateSignals, unverifiableAlert, "Supabase RPC curl exit: 28"] },
    { name: "late timing issue write failure", time: late, exit: 1, fixture: { FIXTURE_TIMING_ISSUE_EXIT: "47" },
      output: [...lateSignals, covered, "delivery coverage passed, but GitHub Issue handling failed"] },
    { name: "due covered", time: due, exit: 0, resolvesTiming: true, resolvesCoverage: true,
      output: ["timing_resolved", "2026-11-20, basis: scheduled", covered] },
    { name: "due empty audience", time: due, exit: 0, resolvesTiming: true, fixture: { FIXTURE_ACTIVE: "0" },
      output: ["timing_resolved", "OK: 0/0"] },
    { name: "early manual", time: "2026-11-20T00:08:24Z", event: "workflow_dispatch", exit: 0, resolvesCoverage: true,
      output: ["2026-11-20, basis: manual", covered] },
    { name: "unverified clock", time: "invalid", exit: 1, noQuery: true, output: [timingAlert, timingIssueWrite] },
  ];
  for (const row of cases) {
    const result = spawnSync("bash", ["-c", shell], {
      cwd: root, env: { ...baseEnv, ...row.fixture, NODE_OPTIONS: "--import=" + freezeClock(row.time),
        GITHUB_EVENT_NAME: row.event ?? "schedule", WATCHDOG_CRON: WATCHDOG_COVERAGE_CRON,
        GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "YoungAlgy/alpha", GITHUB_RUN_ID: "offline",
        SUPABASE_URL: "https://xpqxhdciaoicsnyyfshy.supabase.co", SUPABASE_KEY: "offline-fixture-key" },
      encoding: "utf8", timeout: 3000, maxBuffer: 4096,
    });
    assert.equal(result.error, undefined, row.name);
    assert.equal(result.status, row.exit, row.name);
    for (const value of row.output) assert.ok(result.stdout.includes(value), `${row.name}: ${value}`);
    assert.equal(result.stdout.includes(timingWarning), row.time === late, row.name);
    assert.equal(result.stdout.includes("timing_resolved"), row.resolvesTiming ?? false, row.name);
    assert.equal(result.stdout.includes("coverage_resolved:"), row.resolvesCoverage ?? false, row.name);
    assert.equal(result.stderr.includes("coverage_rpc"), !row.noQuery, row.name);
    if (row.exit === 0) {
      const alerts = result.stdout.split("\n").filter(line => line.startsWith("ops_alert:"));
      assert.deepEqual(alerts, row.time === late ? [timingAlert] : [], row.name);
    }
    shellCases++;
  }
}
console.log(`PASS verify-watchdog-coverage-window (UTC boundaries, closed-day checks, manual checks, fixed logs, shell cases=${shellCases})`);
