# Repository inactivity warning

This candidate adds a Discord notice for a newly created 45-day inactivity issue
in the Alpha repository. The Monday 12:00 UTC schedule, 45-day check, issue
title, weekly comments and closure on renewed activity stay in place. GitHub
issues and existing email notifications continue to cover the warning.

GitHub documents that scheduled runs use the default branch ref and lists no
schedule webhook payload. The scheduled job is admitted for YoungAlgy/alpha
without requiring repository metadata or checking the ref at the job gate.
The issue step requires the exact refs/heads/master ref and fails visibly
before any issue lookup if a scheduled run arrives on a renamed branch.
That failure can surface through the existing GitHub notification route.

A manual dispatch needs both refs/heads/master and a repository default branch
of master in its documented payload. The job expression screens out manual
side branches and missing metadata before checkout. GitHub expression string
comparisons ignore case. The issue step and notifier repeat the event-specific
checks with exact, case-sensitive comparisons before any issue action or
Discord request. Revisit the branch pin after a rename.

References: [GitHub schedule event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
and [workflow dispatch payload](https://docs.github.com/en/webhooks/webhook-events-and-payloads#workflow_dispatch).

The workflow serializes active runs. It uses the ordinary open issue list
instead of the search index, and selects one exact title from issue numbers and
titles. A failed, malformed, duplicate or capped response stops the workflow.
Reaching 100 open issues holds creation until the lookup can be reviewed.
GitHub can replace a pending run in the concurrency group.

A first attempt with no matching issue tries to create it once. Only a
successful response with an exact Alpha issue URL starts the separate notice
step. The notice reuses the existing Alpha Ops webhook and contains fixed text,
the issue link and the run link. It makes one Discord POST with a five-second
limit. The output contains fixed statuses and no response bodies or errors.
HTTP acceptance records an accepted request. A matched message in the existing
private channel is the receipt. A confirmed issue stays open if Discord rejects
the request, the acknowledgment is lost or no webhook is configured. Those
outcomes fail the notice step without a retry, leaving a visible GitHub
workflow failure for the existing notification route. A GitHub issue operation
failure still fails the issue step. A route that reports this workflow failure
may produce a separate receipt even if Discord accepted the direct POST.

If issue creation loses its acknowledgment, the failure stays visible and no
Discord POST is authorized. A later exact lookup can recover the number of an
open matching issue and update it. It cannot establish which attempt created
it or whether any notice was received. If a rerun sees no matching issue, it
holds creation. The next normal first-attempt check can consider creation after
a fresh successful lookup. A rerun on an existing issue comments on it and
does not post again, even if the earlier Discord POST failed or timed out.
If the job stops after creating the issue but before posting, the issue and
GitHub notifications still carry the warning.

## Daily-send incidents and receipts

Group the direct Alpha pre-request failure notice and a generic workflow-failure
relay notice by repository, workflow, run ID and attempt. Separate attempts
retain their history. Keep both receipts when both routes report the same
attempt, with their source, timestamp and observed message ID or delivery
status. The direct notice identifies a pre-request stop. The relay reports the
workflow conclusion. Both are useful during triage. Workflow status alone
cannot establish subscriber delivery or justify a resend.

Keep both paths available until the overlap and the paths covered by only one
route are proven. A missing or uncertain direct receipt is never grounds for
suppressing the relay. Keep all existing email routes on until there is a
real Discord receipt and a proven independent way to detect a missed
inactivity warning, including when GitHub never starts the guard.

## Verification boundary

Generated offline tests exercise the real issue step with local Git and GitHub
stubs and the notifier with injected transport responses. They cover new and
existing issues, recent-commit closure, issue errors and ambiguous creates,
reruns, scheduled runs without repository metadata, scheduled branch rename,
untrusted manual refs, Discord failure, lost acknowledgment and fixed output.
The offline tests parse the job expression and check its exact text. They
execute the shell and notifier with generated context values. They do not
evaluate GitHub's expression engine or observe its hosted event expansion,
job admission, checkout or failure notification.
A normal qualifying hosted run, actual Discord receipt and GitHub failure
email inbox receipt remain unverified. An independent check still needs to
detect missed warnings during a GitHub scheduler or Discord outage. The
separate failure-relay candidate is outside this change.
