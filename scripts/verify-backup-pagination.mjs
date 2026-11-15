#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("./backup-critical-tables.mjs", import.meta.url), "utf8");
const functions = source.slice(source.indexOf("async function readBoundedBody"), source.indexOf("\ntry {\n  prepareOutputDirectory()"));

async function run(pages) {
  const calls = [];
  const context = {
    Buffer, URL, AbortSignal,
    PAGE_SIZE: 1000, MAX_PAGES_PER_TABLE: 1000, MAX_ROWS_PER_TABLE: 100000,
    MAX_TOTAL_ROWS: 500000, MAX_TABLE_BYTES: 128 * 1024 * 1024,
    MAX_TOTAL_BYTES: 512 * 1024 * 1024, REQUEST_TIMEOUT_MS: 15000,
    downloadedBytes: 0, url: "https://example.invalid", key: "mock",
    fetch: async (_url, options) => {
      calls.push(options.headers.Range);
      const next = pages.shift();
      if (!next) throw new Error("unexpected extra request");
      if (next.error) throw new Error(next.error);
      return new Response(JSON.stringify(Array.from({ length: next.rows }, (_, id) => ({ id }))), {
        status: next.status ?? 200,
        headers: { "content-range": `0-${Math.max(0, next.rows - 1)}/${next.total}` },
      });
    },
  };
  const fetchRows = vm.runInNewContext(`${functions}\nfetchAllRows`, context);
  return { promise: fetchRows({ name: "fixture", order: "id" }), calls };
}

for (const count of [0, 1000, 2000, 1001]) {
  const pages = count === 0 ? [{ rows: 0, total: 0 }] : Array.from(
    { length: Math.ceil(count / 1000) }, (_, i) => ({ rows: Math.min(1000, count - i * 1000), total: count })
  );
  const { promise, calls } = await run(pages);
  assert.equal((await promise).length, count);
  assert.equal(calls.length, Math.max(1, Math.ceil(count / 1000)));
}
for (const [pages, pattern] of [
  [[{ rows: 999, total: 1000 }], /fetched 999/],
  [[{ rows: 1000, total: 1001 }, { rows: 1, total: 1002 }], /row count changed/],
  [[{ rows: 1000, total: 999 }], /fetched 1000/],
  [[{ rows: 1000, total: 1001 }, { status: 416, rows: 0, total: 1001 }], /HTTP 416/],
  [[{ error: "network failure" }], /network failure/],
]) {
  const { promise } = await run(pages);
  await assert.rejects(promise, pattern);
}
console.log("PASS offline backup pagination boundaries and failure cases");
