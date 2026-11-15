import assert from "node:assert/strict";

// This test never loads local environment files or permits network access.
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://xpqxhdciaoicsnyyfshy.supabase.co";
process.env.SUPABASE_SECRET_KEY = "offline-test-key";
process.env.UNSUBSCRIBE_SECRET = "offline-test-secret-not-used-for-real-tokens";
process.env.NEXT_PUBLIC_APP_URL = "https://example.invalid";

const userId = "11111111-1111-4111-8111-111111111111";
const email = "reader@example.invalid";
let unsubscribeAt: string | null = null;
let writes = 0;
let failDatabase = false;
let missingUser = false;
let malformedRow = false;
let multipleRows = false;
let malformedPrimitive: false | 0 | "" | null = null;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  assert.equal(url.origin, process.env.NEXT_PUBLIC_SUPABASE_URL);
  assert.equal(url.pathname, "/rest/v1/rpc/request_alpha_unsubscribe");
  assert.equal(init?.method, "POST");
  writes++;
  if (failDatabase) return Response.json({ message: "offline fixture database error" }, { status: 500 });
  if (missingUser) return Response.json([]);
  if (malformedRow) return Response.json([{}]);
  if (multipleRows) return Response.json([{ email }, { email }]);
  if (malformedPrimitive !== null) return Response.json(malformedPrimitive);
  const body = JSON.parse(String(init?.body));
  assert.deepEqual(body, { p_user_id: userId });
  unsubscribeAt = new Date().toISOString();
  return Response.json([{ email }]);
};

const { makeUnsubscribeToken } = await import("../lib/unsubscribe.ts");
const { GET, POST } = await import("../app/api/unsubscribe/route.ts");
const token = makeUnsubscribeToken(userId);
const base = "https://example.invalid/api/unsubscribe";
const request = (value: string, body: string) => new Request(`${base}?token=${encodeURIComponent(value)}`, {
  method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body,
});

const badGet = await GET(new Request(`${base}?token=invalid`));
assert.equal(badGet.status, 400);
const validGet = await GET(new Request(`${base}?token=${encodeURIComponent(token)}`));
assert.equal(validGet.status, 200);
const validGetBody = await validGet.text();
assert.match(validGetBody, /<form method="POST"/);
assert.match(validGetBody, /already being sent may still arrive/);
assert.match(validGetBody, /email delivery and billing are separate/);
assert.equal(writes, 0);
assert.equal(unsubscribeAt, null);

for (const body of ["source=confirm-page", "List-Unsubscribe=One-Click"]) {
  const previousWrites = writes;
  const bad = await POST(request("invalid", body));
  assert.equal(bad.status, 400);
  assert.equal(writes, previousWrites);
  const success = await POST(request(token, body));
  assert.equal(success.status, 200);
  assert.ok(unsubscribeAt);
  if (body.startsWith("source=")) {
    assert.match(success.headers.get("content-type") || "", /text\/html/);
    const html = await success.text();
    assert.match(html, /reader@example\.invalid/);
    assert.match(html, /already being sent may still arrive/);
    assert.match(html, /email delivery and billing are separate/);
  } else {
    assert.deepEqual(await success.json(), { ok: true });
  }
  const repeat = await POST(request(token, body));
  assert.equal(repeat.status, 200);
}

missingUser = true;
for (const body of ["source=confirm-page", "List-Unsubscribe=One-Click"]) {
  const missing = await POST(request(token, body));
  assert.equal(missing.status, 404);
}
missingUser = false;
malformedRow = true;
for (const body of ["source=confirm-page", "List-Unsubscribe=One-Click"]) {
  const invalid = await POST(request(token, body));
  assert.equal(invalid.status, 500);
}
malformedRow = false;
for (const value of [false, 0, ""] as const) {
  malformedPrimitive = value;
  for (const body of ["source=confirm-page", "List-Unsubscribe=One-Click"]) {
    const invalid = await POST(request(token, body));
    assert.equal(invalid.status, 500);
  }
}
malformedPrimitive = null;
multipleRows = true;
for (const body of ["source=confirm-page", "List-Unsubscribe=One-Click"]) {
  const duplicate = await POST(request(token, body));
  assert.equal(duplicate.status, 500);
}
multipleRows = false;
failDatabase = true;
for (const body of ["source=confirm-page", "List-Unsubscribe=One-Click"]) {
  const failed = await POST(request(token, body));
  assert.equal(failed.status, 500);
  if (body.startsWith("source=")) assert.doesNotMatch(await failed.text(), /You're unsubscribed/);
  else assert.equal((await failed.json()).ok, false);
}
assert.equal(writes, 18);
console.log("Offline unsubscribe route checks passed");
