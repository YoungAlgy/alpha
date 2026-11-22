import {
  approvedWorkflowFailureWebhook,
  WORKFLOW_FAILURE_ALERT_TIMEOUT_MS,
} from "./alpha-workflow-failure-alert.mjs";

const repoUrl = "https://github.com/YoungAlgy/alpha";
const positiveId = /^[1-9][0-9]{0,19}$/;

export async function notifyAlphaInactivity(env, fetchFn = globalThis.fetch) {
  const issue = env.ALPHA_INACTIVITY_ISSUE_NUMBER;
  const run = env.GITHUB_RUN_ID;
  const trustedEvent = env.GITHUB_EVENT_NAME === "schedule" ||
    (env.GITHUB_EVENT_NAME === "workflow_dispatch" && env.ALPHA_DEFAULT_BRANCH === "master");
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_REPOSITORY !== "YoungAlgy/alpha" ||
      env.GITHUB_SERVER_URL !== "https://github.com" || env.GITHUB_WORKFLOW !== "Repository inactivity guard" ||
      env.GITHUB_REF !== "refs/heads/master" || !trustedEvent || env.GITHUB_RUN_ATTEMPT !== "1" ||
      typeof issue !== "string" || !positiveId.test(issue) || typeof run !== "string" || !positiveId.test(run)) {
    return "alpha-inactivity-notice: blocked-context";
  }

  const endpoint = env.ALPHA_OPS_ALERT_WEBHOOK_URL;
  if (!endpoint) return "alpha-inactivity-notice: skipped-not-configured";
  if (!approvedWorkflowFailureWebhook(endpoint)) return "alpha-inactivity-notice: blocked-endpoint";

  const payload = {
    content: "[Alpha repository inactivity warning]\n" +
      "No commits in 45+ days. GitHub may disable scheduled workflows after 60 days. Review the issue.\n" +
      "Issue: " + repoUrl + "/issues/" + issue + "\n" +
      "Run: " + repoUrl + "/actions/runs/" + run,
    allowed_mentions: { parse: [], users: [], roles: [], replied_user: false },
  };

  try {
    const response = await fetchFn(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(WORKFLOW_FAILURE_ALERT_TIMEOUT_MS),
    });
    return Number.isInteger(response.status) && response.status >= 200 && response.status < 300
      ? "alpha-inactivity-notice: accepted-http"
      : "alpha-inactivity-notice: http-failed-no-retry";
  } catch {
    return "alpha-inactivity-notice: unavailable-no-retry";
  }
}
