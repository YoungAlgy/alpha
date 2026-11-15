import { NextResponse } from "next/server";
import { supabaseServiceClient } from "@/lib/supabase/server";
import { verifyUnsubscribeToken } from "@/lib/unsubscribe";
import { escapeHtml } from "@/lib/email";

export const runtime = "nodejs";

// One-click unsubscribe endpoint. Handles both:
//   - GET ?token=...  — user clicked the link in their email. Does NOT mutate
//     state (see 2026-08-06 fix below) — renders a confirmation page with a
//     real POST form.
//   - POST ?token=... — either the confirmation page's own form submit, OR
//     an inbox-provider auto-unsubscribe (Gmail, Apple Mail) following the
//     List-Unsubscribe-Post header per RFC 8058. Both set unsubscribed_at;
//     response format branches on which one it was (see below).
//
// FAIL-SAFE (2026-08-06): GET used to mutate state directly on request. Email
// security gateways and link-prescanners (Defender for Office 365 Safe Links,
// Proofpoint, Mimecast, etc.) routinely auto-fetch every URL in an inbound
// email's body to scan for malicious destinations, independent of whether the
// recipient ever opens or clicks anything -- which silently unsubscribed
// paying readers who never asked to stop. RFC 8058 added the separate POST
// one-click mechanism specifically because GET is unsafe for this; this route
// now only mutates on POST (either a human's confirmation click or a mail
// provider's own RFC-8058 POST), never on a bare GET.
//
// Turning letters back on is self-serve: the reader signs in and hits "Resume
// my letters" in /settings (POST /api/resume clears unsubscribed_at for their
// own row). Signing in ALONE never touches unsubscribed_at, so the copy points
// at the Resume control specifically, with email support as a fallback. We
// respect the explicit opt-out by default — they paid us to send them email,
// and they told us to stop, until they choose to resume.

async function performUnsubscribe(token: string): Promise<
  | { ok: true; email: string }
  | { ok: false; status: number; error: string }
> {
  const userId = verifyUnsubscribeToken(token);
  if (!userId) {
    return { ok: false, status: 400, error: "Invalid or expired link." };
  }

  const sb = await supabaseServiceClient();
  const { data, error } = await sb
    .rpc("request_alpha_unsubscribe", { p_user_id: userId })
    .maybeSingle();

  if (error) {
    console.error("[unsubscribe] update failed:", error.message);
    return { ok: false, status: 500, error: "Couldn't update. Try again." };
  }
  if (data === null) {
    return { ok: false, status: 404, error: "Account not found." };
  }
  if (typeof data !== "object" || !("email" in data) || typeof data.email !== "string" || !data.email) {
    return { ok: false, status: 500, error: "Couldn't update. Try again." };
  }
  return { ok: true, email: data.email };
}

// ABSOLUTE links only in this page's HTML -- old (pre-2026-07-03) emails
// point at youngalgy.com/alpha/api/unsubscribe, which now 301-redirects here
// rather than proxying (see next.config.ts's fuller correction) -- so even
// after that redirect the browser is on this app's own origin, and a
// root-relative /settings would resolve correctly. Absolute links are kept
// here defensively regardless.
//
// alpha-drift-r79-01 (2026-08-21, self-audit): this comment used to claim
// the old hub "PROXIES here forever" -- verified false by next.config.ts's
// own 2026-08-05 correction (the youngalgy.com Vercel project this pointed
// at is gone; the live youngalgy.com now 301-redirects instead). That
// correction was already applied to 3 sibling files in round 49; this one
// was missed. NOTE: automatic RFC-8058 one-click POST unsubscribe from
// those pre-move links is still broken (mail providers don't follow the
// 301, and it would downgrade POST->GET anyway) -- see next.config.ts for
// the real, still-open fix.
function appOrigin(): string {
  return process.env.NEXT_PUBLIC_APP_URL?.trim() || "https://alpha.everyday.report";
}

// alpha-drift-r50-03 (2026-08-20, cache-header-audit-round-2): every HTML
// response this route returns is served at a URL carrying a real,
// never-expiring credential (?token=..., verifyUnsubscribeToken has no
// expiry check, unlike verifyLetterToken's 90-day TTL) -- yet nothing here
// ever set Referrer-Policy. next.config.ts's site-wide default is
// strict-origin-when-cross-origin, which sends the FULL current URL
// (including ?token=...) as Referer on a SAME-origin navigation (only
// cross-origin nav gets the stripped-down origin-only form). Every page
// here links same-origin to /welcome or /settings, so clicking through
// leaked the token into Cloudflare's own request logs for that destination
// request, and into any client-side analytics reading document.referrer.
// The sibling /letter route already closed this exact class via its page
// metadata's `referrer: "no-referrer"` (app/letter/page.tsx) -- Route
// Handlers can't use that export, so it needed its own explicit header.
// Belt-and-suspenders: rel="noreferrer" is also added to the outbound links
// themselves below, so the token can't leak even from a client that
// ignores the response header.
const NO_REFERRER_HEADERS = { "Referrer-Policy": "no-referrer" } as const;

// GET never mutates state (see FAIL-SAFE note above) — it only validates the
// token and renders a confirmation page with a real <form method="POST">.
export async function GET(req: Request) {
  const url = new URL(req.url);
  const token = url.searchParams.get("token") || "";
  const userId = verifyUnsubscribeToken(token);

  if (!userId) {
    return new NextResponse(htmlPage("Couldn't unsubscribe", "<p>Invalid or expired link.</p>"), {
      status: 400,
      headers: { "Content-Type": "text/html; charset=utf-8", ...NO_REFERRER_HEADERS },
    });
  }

  const actionUrl = escapeHtml(`${appOrigin()}/api/unsubscribe?token=${encodeURIComponent(token)}`);
  return new NextResponse(
    htmlPage(
      "Unsubscribe from alpha. letters?",
      `<p>Confirm below and we'll stop sending letters to this address. A letter already being sent may still arrive. If this is an older paid Alpha account, email delivery and billing are separate. Turn off renewal in settings if you also want billing to end.</p>
      <form method="POST" action="${actionUrl}" style="margin: 24px 0 0;">
        <input type="hidden" name="source" value="confirm-page">
        <button type="submit" style="font: inherit; font-size: 16px; font-weight: 700; background: #1F3D2E; color: #F4EFE0; border: none; border-radius: 8px; padding: 12px 28px; cursor: pointer;">Yes, stop my letters</button>
      </form>`
    ),
    {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", ...NO_REFERRER_HEADERS },
    }
  );
}

// POST has two distinct callers with two distinct response contracts:
//   - The confirmation page's own form (carries source=confirm-page in the
//     body) — a real browser navigation from a human's click, expects the
//     same styled HTML page GET used to return.
//   - RFC 8058 one-click (inbox providers POST to List-Unsubscribe-Post with
//     no `source` field) — machine-to-machine, expects a bare JSON 200.
// Don't use User-Agent/Accept sniffing to tell them apart — gateways and mail
// clients vary those unpredictably. `source` is a field only our own form
// emits, so it's a signal we fully control.
export async function POST(req: Request) {
  const url = new URL(req.url);
  const token = url.searchParams.get("token") || "";
  let bodyToken = "";
  let fromConfirmPage = false;
  try {
    const body = await req.text();
    const params = new URLSearchParams(body);
    // NOT a real RFC 8058 fallback: a one-click POST body is the literal
    // string "List-Unsubscribe=One-Click" per spec, so this key would only
    // ever resolve to "One-Click" -- never a real token. token (the URL
    // query param, checked below) always wins for legitimate traffic; this
    // read is vestigial, kept only to be explicit that it's not doing what
    // it looks like it does.
    bodyToken = params.get("token") || "";
    fromConfirmPage = params.get("source") === "confirm-page";
  } catch {
    // ignore
  }
  const result = await performUnsubscribe(token || bodyToken);

  if (fromConfirmPage) {
    if (!result.ok) {
      return new NextResponse(htmlPage("Couldn't unsubscribe", `<p>${result.error}</p>`), {
        status: result.status,
        headers: { "Content-Type": "text/html; charset=utf-8", ...NO_REFERRER_HEADERS },
      });
    }
    const settingsUrl = escapeHtml(`${appOrigin()}/settings`);
    return new NextResponse(
      htmlPage(
        "You're unsubscribed.",
        `<p>We won't send any more letters to <strong>${escapeHtml(result.email)}</strong>. A letter already being sent may still arrive. If this is an older paid account, turn off renewal from <a href="${settingsUrl}" rel="noreferrer">settings</a> because email delivery and billing are separate. Changed your mind? Sign in and hit <a href="${settingsUrl}" rel="noreferrer">Resume my letters in settings</a>, or email <a href="mailto:youngalgy@gmail.com?subject=Resume%20my%20alpha.%20letters">youngalgy@gmail.com</a>.</p>`
      ),
      {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8", ...NO_REFERRER_HEADERS },
      }
    );
  }

  // RFC 8058 one-click path: no HTML, just a status a mail provider can check.
  return NextResponse.json(
    { ok: result.ok, ...(result.ok ? {} : { error: result.error }) },
    { status: result.ok ? 200 : result.status }
  );
}

function htmlPage(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)} | alpha.</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<style>
  body {
    margin: 0;
    background: #F4EFE0;
    color: #1F3D2E;
    font-family: Georgia, "Times New Roman", serif;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .card {
    max-width: 480px;
    text-align: center;
  }
  .mark {
    font-size: 56px;
    font-weight: 700;
    margin: 0 0 24px;
    color: #1F3D2E;
  }
  .brand-gold {
    color: #C9A961;
  }
  h1 {
    font-size: 28px;
    font-weight: 700;
    letter-spacing: -0.01em;
    margin: 0 0 16px;
  }
  p {
    font-size: 16px;
    line-height: 1.6;
    margin: 0 0 16px;
    color: #4A5F50;
  }
  a {
    color: #A88947;
  }
</style>
</head>
<body>
  <div class="card">
    <p class="mark">α<span class="brand-gold">.</span></p>
    <h1>${escapeHtml(title)}</h1>
    ${bodyHtml}
    <p><a href="${escapeHtml(`${appOrigin()}/welcome`)}" rel="noreferrer">Back to alpha<span class="brand-gold">.</span></a></p>
  </div>
</body>
</html>`;
}
