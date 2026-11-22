import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { load } from "js-yaml";
import { notifyAlphaInactivity } from "./alpha-repo-inactivity-warning.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = load(readFileSync(join(root, ".github/workflows/repo-keepalive.yml"), "utf8"));
const steps = workflow.jobs.warn.steps;
const issueStep = steps.find(step => step.id === "inactivity");
const noticeStep = steps.find(step => step.name === "Notify Alpha Ops of a new inactivity issue");
const title = "Alpha repository inactivity needs review";
const issue = { number: 123, title };
const createOutput = "created_issue_number=123\n";
const fakeWebhook = "https://discord.com/api/webhooks/123/offline_fixture";
const env = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "YoungAlgy/alpha",
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_REF: "refs/heads/master",
  GITHUB_WORKFLOW: "Repository inactivity guard",
  GITHUB_EVENT_NAME: "schedule",
  GITHUB_RUN_ID: "456",
  GITHUB_RUN_ATTEMPT: "1",
};

test("workflow preserves schedule and permissions and gates the existing Alpha Ops route", () => {
  assert.deepEqual(workflow.on, { schedule: [{ cron: "0 12 * * 1" }], workflow_dispatch: {} });
  assert.deepEqual(workflow.permissions, { contents: "read", issues: "write" });
  assert.deepEqual(workflow.concurrency, {
    group: "alpha-repository-inactivity", "cancel-in-progress": false,
  });
  assert.equal(workflow.jobs.warn.if, [
    "github.repository == 'YoungAlgy/alpha' &&",
    "(github.event_name == 'schedule' ||",
    "(github.event_name == 'workflow_dispatch' &&",
    "github.ref == 'refs/heads/master' &&",
    "github.event.repository.default_branch == 'master'))",
  ].join(" "));
  assert.deepEqual(workflow.jobs.warn.env, {
    ALPHA_DEFAULT_BRANCH: "${{ github.event.repository.default_branch }}",
  });
  assert.equal(steps.indexOf(noticeStep), steps.indexOf(issueStep) + 1);
  assert.equal(issueStep.env.GH_TOKEN, "${{ github.token }}");
  assert.equal(issueStep.env.ALPHA_OPS_ALERT_WEBHOOK_URL, undefined);
  assert.equal(issueStep["continue-on-error"], undefined);
  assert.equal(noticeStep.if, "success() && steps.inactivity.outputs.created_issue_number != ''");
  assert.deepEqual(noticeStep.env, {
    ALPHA_INACTIVITY_ISSUE_NUMBER: "${{ steps.inactivity.outputs.created_issue_number }}",
    ALPHA_OPS_ALERT_WEBHOOK_URL: "${{ secrets.SEND_ALPHA_OPS_ALERT_WEBHOOK_URL }}",
  });
  assert.match(noticeStep.run, /await notifyAlphaInactivity\(process\.env\)/);
  assert.equal(noticeStep["continue-on-error"], undefined);
  assert.match(noticeStep.run, /Alpha inactivity Discord notice did not return HTTP acceptance/);
});

const gitStub = [
  "#!/bin/bash",
  'if [[ "$*" != "log -1 --since=45 days ago --format=%H" ]]; then exit 90; fi',
  'printf "%s" "$FIXTURE_RECENT"',
].join("\n");
const ghStub = [
  "#!/bin/bash",
  'if [[ "$1" != issue ]]; then exit 90; fi',
  'printf "%s\\n" "$2" >> "$FIXTURE_CALLS"',
  'case "$2" in',
  '  list)',
  '    [[ "$*" == "issue list --repo YoungAlgy/alpha --state open --limit 100 --json number,title" ]] || exit 90',
  '    if [[ "$FIXTURE_MODE" == missing-read ]]; then',
  '      printf "%s\\n" "[]"',
  '    else',
  '      IFS= read -r state < "$FIXTURE_STATE"',
  '      printf "%s\\n" "$state"',
  '    fi',
  '    ;;',
  '  create)',
  '    [[ "$5" == --title && "$6" == "Alpha repository inactivity needs review" ]] || exit 90',
  '    if [[ "$FIXTURE_MODE" != create ]]; then',
  '      printf "%s\\n" \'[{"number":123,"title":"Alpha repository inactivity needs review"}]\' > "$FIXTURE_STATE"',
  '    fi',
  '    if [[ "$FIXTURE_MODE" == bad-url ]]; then',
  '      printf "%s\\n" "https://example.invalid/YoungAlgy/alpha/issues/123"',
  '    elif [[ "$FIXTURE_MODE" != lost-create ]]; then',
  '      printf "%s\\n" "https://github.com/YoungAlgy/alpha/issues/123"',
  '    fi',
  '    ;;',
  '  comment|close) [[ "$3" == 123 ]] || exit 90 ;;',
  '  *) exit 90 ;;',
  'esac',
  'if [[ "$FIXTURE_MODE" == "$2" || ( "$2" == create && "$FIXTURE_MODE" == lost-create ) ]]; then',
  '  printf "%s\\n" "raw fixture stdout" "raw fixture stderr" >&2',
  '  exit 1',
  'fi',
].join("\n");

function fixture(t, initial = []) {
  const folder = mkdtempSync(join(tmpdir(), "alpha-inactivity-fixture-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const state = join(folder, "state");
  const calls = join(folder, "calls");
  const output = join(folder, "output");
  writeFileSync(state, JSON.stringify(initial) + "\n");
  writeFileSync(join(folder, "git"), gitStub, { mode: 0o700 });
  writeFileSync(join(folder, "gh"), ghStub, { mode: 0o700 });
  symlinkSync(process.execPath, join(folder, "node"));

  return ({ mode = "", recent = "", attempt = "1", context = {} } = {}) => {
    writeFileSync(calls, "");
    writeFileSync(output, "");
    const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-s"], {
      cwd: root,
      env: {
        ...env,
        ...context,
        PATH: folder,
        GITHUB_RUN_ATTEMPT: attempt,
        GITHUB_OUTPUT: output,
        FIXTURE_MODE: mode,
        FIXTURE_RECENT: recent,
        FIXTURE_STATE: state,
        FIXTURE_CALLS: calls,
      },
      input: issueStep.run,
      encoding: "utf8",
      timeout: 3_000,
      maxBuffer: 16_384,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.stderr, "");
    assert.doesNotMatch(result.stdout, /raw fixture|example\.invalid/);
    return {
      status: result.status,
      stdout: result.stdout,
      calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
      output: readFileSync(output, "utf8"),
    };
  };
}

test("schedule without repository metadata creates the issue once and later runs update it", t => {
  const run = fixture(t, [{ number: 41, title: title + " copy" }]);
  const created = run();
  assert.equal(created.status, 0);
  assert.deepEqual(created.calls, ["list", "create"]);
  assert.equal(created.output, createOutput);
  for (const attempt of ["1", "2"]) {
    const later = run({ attempt });
    assert.equal(later.status, 0);
    assert.deepEqual(later.calls, ["list", "comment"]);
    assert.equal(later.output, "");
  }
});

test("scheduled branch rename and untrusted manual events fail before issue calls", t => {
  for (const context of [
    { GITHUB_EVENT_NAME: "schedule", GITHUB_REF: "refs/heads/main" },
    { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/side-branch", ALPHA_DEFAULT_BRANCH: "master" },
    { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/tags/master", ALPHA_DEFAULT_BRANCH: "master" },
    { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/Master", ALPHA_DEFAULT_BRANCH: "master" },
    { GITHUB_EVENT_NAME: "workflow_dispatch", ALPHA_DEFAULT_BRANCH: "main" },
    { GITHUB_EVENT_NAME: "workflow_dispatch", ALPHA_DEFAULT_BRANCH: "" },
    { GITHUB_EVENT_NAME: "workflow_dispatch" },
    { GITHUB_EVENT_NAME: "push" },
  ]) {
    for (const [state, recent] of [[[], ""], [[issue], ""], [[issue], "abcde123"]]) {
      const result = fixture(t, state)({ context, recent });
      assert.equal(result.status, 1);
      assert.match(result.stdout, /::error::Repository inactivity check (requires refs\/heads\/master|blocked for this event)/);
      assert.deepEqual(result.calls, []);
      assert.equal(result.output, "");
    }
  }
  const trusted = fixture(t)({
    context: { GITHUB_EVENT_NAME: "workflow_dispatch", ALPHA_DEFAULT_BRANCH: "master" },
  });
  assert.equal(trusted.status, 0);
  assert.deepEqual(trusted.calls, ["list", "create"]);
  assert.equal(trusted.output, createOutput);
});

test("recent activity comments and closes the exact issue without an alert", t => {
  const recent = "ad5ffb8cd8294b728069cd4918e6eef94696099c";
  const result = fixture(t, [issue])({ recent });
  assert.equal(result.status, 0);
  assert.deepEqual(result.calls, ["list", "comment", "close"]);
  assert.equal(result.output, "");
});

for (const [mode, state, recent, calls] of [
  ["list", [], "", ["list"]],
  ["create", [], "", ["list", "create"]],
  ["bad-url", [], "", ["list", "create"]],
  ["comment", [issue], "", ["list", "comment"]],
  ["close", [issue], "abcde123", ["list", "comment", "close"]],
]) {
  test("GitHub " + mode + " failure never arms Discord", t => {
    const result = fixture(t, state)({ mode, recent });
    assert.equal(result.status, 1);
    assert.deepEqual(result.calls, calls);
    assert.equal(result.output, "");
  });
}

test("ambiguous or capped GitHub issue lookup never creates a second issue", t => {
  const ambiguous = fixture(t, [issue, { number: 124, title }])();
  const capped = fixture(t, Array.from({ length: 100 }, (_, index) =>
    ({ number: index + 1, title: "Other issue" })))();
  for (const result of [ambiguous, capped]) {
    assert.equal(result.status, 1);
    assert.deepEqual(result.calls, ["list"]);
    assert.equal(result.output, "");
  }
});

test("lost GitHub create acknowledgment stays uncertain and is not repeated", t => {
  const run = fixture(t);
  const lost = run({ mode: "lost-create" });
  assert.equal(lost.status, 1);
  assert.match(lost.stdout, /Could not confirm Alpha inactivity issue creation/);
  assert.deepEqual(lost.calls, ["list", "create"]);
  assert.equal(lost.output, "");
  const missing = run({ mode: "missing-read", attempt: "2" });
  assert.equal(missing.status, 1);
  assert.deepEqual(missing.calls, ["list"]);
  assert.equal(missing.output, "");
  const reconciled = run({ attempt: "3" });
  assert.equal(reconciled.status, 0);
  assert.deepEqual(reconciled.calls, ["list", "comment"]);
  assert.equal(reconciled.output, "");
});

test("the exact notification shell fails visibly unless Discord returns HTTP acceptance", t => {
  const folder = mkdtempSync(join(tmpdir(), "alpha-inactivity-notice-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  symlinkSync(process.execPath, join(folder, "node"));
  const failure = "::error::Alpha inactivity Discord notice did not return HTTP acceptance. No retry.";
  for (const [cwd, endpoint, status, expected, fakeFetch] of [
    [root, fakeWebhook, 0, "alpha-inactivity-notice: accepted-http", "return { status: 204 };"],
    [root, "", 1, "alpha-inactivity-notice: skipped-not-configured", "throw new Error('unexpected fetch');"],
    [root, fakeWebhook + "?bad=true", 1, "alpha-inactivity-notice: blocked-endpoint", "throw new Error('unexpected fetch');"],
    [folder, "", 1, "", "throw new Error('unexpected fetch');"],
    [root, fakeWebhook, 1, "alpha-inactivity-notice: http-failed-no-retry", "return { status: 403 };"],
    [root, fakeWebhook, 1, "alpha-inactivity-notice: unavailable-no-retry", "throw new Error('fake lost reply');"],
  ]) {
    const preload = encodeURIComponent("globalThis.fetch = async () => { " + fakeFetch + " };");
    const result = spawnSync("/bin/bash", ["--noprofile", "--norc", "-s"], {
      cwd,
      env: {
        ...env,
        PATH: folder,
        NODE_OPTIONS: "--import=data:text/javascript," + preload,
        ALPHA_INACTIVITY_ISSUE_NUMBER: "123",
        ALPHA_OPS_ALERT_WEBHOOK_URL: endpoint,
      },
      input: noticeStep.run,
      encoding: "utf8",
      timeout: 3_000,
      maxBuffer: 16_384,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, status);
    assert.equal(result.stderr, "");
    assert.deepEqual(result.stdout.trim().split("\n"), [expected, status === 1 ? failure : ""].filter(Boolean));
  }
});

for (const [name, status, expected] of [
  ["HTTP acceptance", 204, "accepted-http"],
  ["explicit HTTP failure", 403, "http-failed-no-retry"],
  ["lost acknowledgment", null, "unavailable-no-retry"],
]) {
  test("Discord " + name + " uses one attempt and preserves the same issue on rerun", async t => {
    const run = fixture(t);
    assert.equal(run().output, createOutput);
    let attempts = 0;
    const result = await notifyAlphaInactivity({
      ...env, ALPHA_INACTIVITY_ISSUE_NUMBER: "123", ALPHA_OPS_ALERT_WEBHOOK_URL: fakeWebhook,
    }, async (url, init) => {
      attempts += 1;
      assert.equal(url, fakeWebhook);
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "omit");
      assert.ok(init.signal instanceof AbortSignal);
      assert.deepEqual(JSON.parse(init.body), {
        content: "[Alpha repository inactivity warning]\n" +
          "No commits in 45+ days. GitHub may disable scheduled workflows after 60 days. Review the issue.\n" +
          "Issue: https://github.com/YoungAlgy/alpha/issues/123\n" +
          "Run: https://github.com/YoungAlgy/alpha/actions/runs/456",
        allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
      });
      if (status === null) throw new Error("raw fixture error");
      return { status, get body() { throw new Error("response body must stay unread"); } };
    });
    assert.equal(attempts, 1);
    assert.equal(result, "alpha-inactivity-notice: " + expected);
    const rerun = run({ attempt: "2" });
    assert.deepEqual(rerun.calls, ["list", "comment"]);
    assert.equal(rerun.output, "");
  });
}

test("a manual notice can proceed on exact master with default-branch metadata", async () => {
  let calls = 0;
  const result = await notifyAlphaInactivity({
    ...env,
    GITHUB_EVENT_NAME: "workflow_dispatch",
    ALPHA_DEFAULT_BRANCH: "master",
    ALPHA_INACTIVITY_ISSUE_NUMBER: "123",
    ALPHA_OPS_ALERT_WEBHOOK_URL: fakeWebhook,
  }, async () => {
    calls += 1;
    return { status: 204 };
  });
  assert.equal(calls, 1);
  assert.equal(result, "alpha-inactivity-notice: accepted-http");
});

test("untrusted branch, missing issue, rerun and invalid webhook never reach Discord", async () => {
  for (const [overrides, expected] of [
    [{ ALPHA_INACTIVITY_ISSUE_NUMBER: "" }, "blocked-context"],
    [{ GITHUB_RUN_ATTEMPT: "2" }, "blocked-context"],
    [{ GITHUB_REF: "refs/heads/main" }, "blocked-context"],
    [{ GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/side-branch", ALPHA_DEFAULT_BRANCH: "master" }, "blocked-context"],
    [{ GITHUB_REF: "refs/tags/master" }, "blocked-context"],
    [{ GITHUB_REF: "refs/heads/Master" }, "blocked-context"],
    [{ GITHUB_EVENT_NAME: "workflow_dispatch", ALPHA_DEFAULT_BRANCH: "main" }, "blocked-context"],
    [{ GITHUB_EVENT_NAME: "workflow_dispatch", ALPHA_DEFAULT_BRANCH: "" }, "blocked-context"],
    [{ GITHUB_EVENT_NAME: "workflow_dispatch" }, "blocked-context"],
    [{ GITHUB_EVENT_NAME: "push" }, "blocked-context"],
    [{ ALPHA_OPS_ALERT_WEBHOOK_URL: "" }, "skipped-not-configured"],
    [{ ALPHA_OPS_ALERT_WEBHOOK_URL: fakeWebhook + "?bad=true" }, "blocked-endpoint"],
  ]) {
    let calls = 0;
    const result = await notifyAlphaInactivity({
      ...env, ALPHA_INACTIVITY_ISSUE_NUMBER: "123", ALPHA_OPS_ALERT_WEBHOOK_URL: fakeWebhook, ...overrides,
    }, async () => { calls += 1; });
    assert.equal(calls, 0);
    assert.equal(result, "alpha-inactivity-notice: " + expected);
  }
});
