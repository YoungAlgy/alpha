#!/usr/bin/env node
// Offline regression check for the September 2026 dependency security repair.
// This reads package metadata only. It does not load the app or environment files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const semver = require("semver");
const root = new URL("../", import.meta.url);
const readJson = (path) => JSON.parse(readFileSync(new URL(path, root), "utf8"));
const manifest = readJson("package.json");
const lock = readJson("package-lock.json");
assert.equal(lock.lockfileVersion, 3);

const floors = new Map([
  ["next", "16.4.3"],
  ["eslint-config-next", "16.4.3"],
  ["dompurify", "3.5.0"],
  ["cross-spawn", "7.1.1"],
  ["ws", "8.23.0"],
  ["zod", "4.6.6"],
  ["body-parser", "2.4.0"],
  ["sharp", "0.35.5"],
  ["proxy-addr", "2.0.8"],
  ["source-map-js", "1.2.2"],
  ["wrangler", "4.131.0"],
  ["miniflare", "5.20260910.0-alpha"],
  ["undici", "7.30.1"],
  ["js-yaml", "5.4.1"],
  ["qs", "6.16.0"],
]);
const seen = new Set();
let checked = 0;
for (const [path, pkg] of Object.entries(lock.packages)) {
  const name = path.split("node_modules/").at(-1);
  const floor = name === "js-yaml" && semver.satisfies(pkg.version, ">=4.0.0 <5")
    ? "4.3.2"
    : floors.get(name);
  if (!floor) continue;
  assert.ok(semver.valid(pkg.version), `${path}: valid version required`);
  assert.ok(semver.gte(pkg.version, floor), `${path}: below reviewed security floor ${floor}`);
  if (name === "undici") {
    assert.equal(semver.major(pkg.version), 7, `${path}: a new Undici major needs a separate security review`);
  }
  assert.ok(pkg.resolved.startsWith("https://registry.npmjs.org/"), `${path}: public registry required`);
  assert.match(pkg.integrity, /^sha512-/);
  seen.add(name);
  checked += 1;
  if (process.argv.includes("--installed")) {
    assert.equal(readJson(`${path}/package.json`).version, pkg.version, `${path}: install/lock drift`);
  }
}
for (const name of floors.keys()) assert.ok(seen.has(name), `${name}: missing from lock`);
for (const name of ["next", "eslint-config-next", "sharp", "wrangler", "js-yaml", "zod"]) {
  const declared = manifest.dependencies?.[name] ?? manifest.devDependencies?.[name];
  assert.ok(semver.valid(declared), `${name}: exact reviewed version pin required`);
  assert.equal(declared, lock.packages[`node_modules/${name}`].version);
  assert.equal(declared, lock.packages[""].dependencies?.[name] ?? lock.packages[""].devDependencies?.[name]);
}
assert.equal(lock.packages["node_modules/next"].version, lock.packages["node_modules/eslint-config-next"].version);
assert.equal(manifest.overrides?.["@eslint/eslintrc"]?.["js-yaml"], "4.3.2");
assert.equal(manifest.overrides?.qs, "6.16.0");
// Patch the affected transport without changing the reviewed Wrangler/workerd pair.
assert.equal(manifest.overrides?.["miniflare@5.20260910.0-alpha"]?.undici, "7.30.1");
assert.equal(manifest.overrides?.["miniflare@5.20260910.0-alpha"]?.sharp, "0.35.5");
assert.equal(manifest.overrides?.dompurify, "3.5.0");
assert.equal(manifest.overrides?.["cross-spawn"], "7.1.1");
assert.equal(manifest.overrides?.["miniflare@5.20260910.0-alpha"]?.ws, "8.23.0");
assert.equal(manifest.overrides?.["body-parser"], "2.4.0");
assert.equal(manifest.scripts.postinstall, "patch-package --error-on-fail && node scripts/verify-braces-depth-guard.mjs && node scripts/verify-security-dependency-lock.mjs --installed && node scripts/verify-opennext-preview-manifest.mjs", "tokenizer and braces patches must apply with a fail-closed depth check");
assert.equal(manifest.scripts.prebuild, "node scripts/verify-braces-depth-guard.mjs", "build must reject an unpatched braces install");
// Qualify the exact server-manifest contract. A package/version change needs review.
const hashText = (text) => createHash("sha256").update(text.replaceAll("\r\n", "\n")).digest("hex");
assert.equal(manifest.dependencies.next, "16.4.3", "Review the required server-manifest contract for a new Next version");
assert.equal(manifest.devDependencies["@opennextjs/cloudflare"], "1.20.2", "Reviewed adapter must be pinned exactly");
assert.equal(lock.packages[""].devDependencies["@opennextjs/cloudflare"], "1.20.2", "Adapter manifest and lock pin must agree");
assert.equal(lock.packages["node_modules/@opennextjs/cloudflare"].version, "1.20.2", "Review the manifest patch for a new adapter version");
assert.equal(hashText(readFileSync(new URL("patches/@opennextjs+cloudflare+1.20.2.patch", root), "utf8")), "f36cd848b285a1cc4247fc0e0118a4c42e231080b675d9e9bf46b30300ce5961", "Required OpenNext adapter patch changed");
const expectedCloudflareCommands = {
  "cf:build": "node scripts/verify-security-dependency-lock.mjs --installed && node scripts/verify-build-env.mjs && opennextjs-cloudflare build && npm run typecheck:worker",
  "cf:preview": "node scripts/verify-security-dependency-lock.mjs --installed && node scripts/verify-build-env.mjs && opennextjs-cloudflare build && opennextjs-cloudflare preview",
  "cf:deploy": "node scripts/verify-deploy-release.mjs && node scripts/verify-security-dependency-lock.mjs --installed && node scripts/verify-build-env.mjs && node scripts/verify-build-supabase-identity.mjs && opennextjs-cloudflare build && npm run typecheck:worker && opennextjs-cloudflare deploy && node scripts/smoke-test-deploy.mjs"
};
for (const [name, expected] of Object.entries(expectedCloudflareCommands)) {
  assert.equal(manifest.scripts[name], expected, "Cloudflare command guard order changed and needs review");
}
if (process.argv.includes("--installed")) {
  assert.equal(readJson("node_modules/@opennextjs/cloudflare/package.json").version, "1.20.2");
  assert.equal(hashText(readFileSync(new URL("node_modules/@opennextjs/cloudflare/dist/cli/build/patches/plugins/next-server.js", root), "utf8")), "034510d610027dc54ee455bbcf2ec44718d47e0342ca86507b96a0065d1c772e", "Required installed Next server cache repair is missing or changed");
  assert.equal(hashText(readFileSync(new URL("node_modules/@opennextjs/cloudflare/dist/cli/build/patches/plugins/route-module.js", root), "utf8")), "7cc917997fd145211e972f483577c43f627e9f5144fd500c7cf5bb8a19e8bea9", "Required installed route module cache repair is missing or changed");
  assert.equal(hashText(readFileSync(new URL("node_modules/@opennextjs/cloudflare/dist/cli/build/patches/plugins/load-manifest.js", root), "utf8")), "40d605a3cc5b6b24f12f9d8d3bbb49e737d82e5e8d2ffd9503230711b89014f5", "Required installed preview-manifest repair is missing or changed");
}
if (process.argv.includes("--installed")) {
  assert.equal(readJson("node_modules/gpt-tokenizer/package.json").exports["./esm/*"].require, "./esm/*.js");
}
console.log(`PASS verify-security-dependency-lock (${checked} locked package paths${process.argv.includes("--installed") ? ", installed versions and tokenizer patch checked" : ""})`);
