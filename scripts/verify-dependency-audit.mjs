#!/usr/bin/env node
// Public dependency metadata only. Never load the app, env files or raw audit logs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

export const exceptionPolicy = Object.freeze({
  advisory: "https://github.com/advisories/GHSA-vfj7-8cjw-p6xm",
  source: 1240992,
  package: "braces",
  version: "3.0.3",
  range: "<=3.0.3",
  notBefore: "2026-10-03T00:00:00.000Z",
  basis: "verified-local-depth-mitigation",
  approval: "Alex approved this exact mitigation-bound allowance without calendar expiry October 8, 2026. No release permission.",
});
const reviewed = new Map([
  ["eslint-config-next", ["16.4.3", "@next/eslint-plugin-next", "16.4.3"]],
  ["@next/eslint-plugin-next", ["16.4.3", "fast-glob", "3.3.1"]],
  ["fast-glob", ["3.3.1", "micromatch", "^4.0.4"]],
  ["patch-package", ["8.0.1", "find-yarn-workspace-root", "^2.0.0"]],
  ["find-yarn-workspace-root", ["2.0.0", "micromatch", "^4.0.2"]],
  ["micromatch", ["4.0.8", "braces", "^3.0.3"]],
  ["braces", ["3.0.3", null]],
]);
const severities = ["info", "low", "moderate", "high", "critical"];
const failureStages = new Set([
  "preflight", "installed-mitigation", "installed-graph", "audit-process", "audit-report", "audit-policy",
]);
const failureReasons = new Map([
  "ADVISORY_INVALID", "CLOCK_INVALID", "COUNTS_INVALID", "ENTRY_INVALID",
  "EXCEPTION_COPY_DRIFT", "EXCEPTION_EDGE_DRIFT", "EXCEPTION_NOT_ACTIVE",
  "EXCEPTION_GRAPH_DRIFT", "EXCEPTION_VERSION_DRIFT", "EXIT_INVALID", "GRAPH_INVALID",
  "GRAPH_TOO_LARGE", "INSTALLED_GRAPH_DRIFT", "JSON_INVALID", "LINUX_RUNNER_REQUIRED",
  "LOCK_INVALID", "MITIGATION_FAILED", "NODES_INVALID", "NPM_MISSING", "OTHER_HIGH_OR_CRITICAL",
  "OUTPUT_MISSING", "PROCESS_OUTPUT_LIMIT", "PROCESS_SIGNAL", "PROCESS_SPAWN_FAILED",
  "PROCESS_TIMEOUT", "PROCESS_UNEXPECTED_EXIT", "PROJECT_CONFIG_FORBIDDEN", "REFERENCE_INVALID",
  "REPORT_INVALID", "REPORT_TOO_LARGE", "SEVERITY_INVALID", "VIA_INVALID",
].map(reason => ["AUDIT_" + reason, "AUDIT_" + reason]));
let failureStage = "preflight";

// Return code-owned labels only. Assertion messages may append raw object diffs.
export function summarizeAuditFailure(error, stage) {
  let reason = "AUDIT_UNEXPECTED_FAILURE";
  try {
    const message = Object.getOwnPropertyDescriptor(error, "message")?.value;
    if (typeof message === "string") {
      const firstLine = message.slice(0, 64).split(/\r?\n/, 1)[0];
      reason = failureReasons.get(firstLine) ?? reason;
    }
  } catch { /* Unknown values and accessor/proxy errors retain the fixed fallback. */ }
  return { stage: failureStages.has(stage) ? stage : "unknown", reason };
}
const own = (object, key) => Object.hasOwn(object, key);
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const packageName = value => typeof value === "string" && value.length <= 214
  && /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(value);
const nodePath = (path, name) => {
  if (typeof path !== "string" || path.length > 512 || !path.endsWith("/" + name)) return false;
  const parts = path.split("/");
  for (let i = 0; i < parts.length;) {
    if (parts[i++] !== "node_modules") return false;
    let part = parts[i++];
    if (part?.startsWith("@")) part += "/" + parts[i++];
    if (!packageName(part) || part.split("/").some(value => value === "." || value === "..")) return false;
  }
  return true;
};

// Pure classification for focused tests. CI has no saved-report or bypass flag.
export function evaluateAudit(report, lock, { status, now }) {
  assert(plain(report) && !own(report, "error") && report.auditReportVersion === 2, "AUDIT_REPORT_INVALID");
  assert(plain(report.vulnerabilities) && plain(report.metadata?.vulnerabilities), "AUDIT_REPORT_INVALID");
  assert(lock?.lockfileVersion === 3 && plain(lock.packages), "AUDIT_LOCK_INVALID");
  const counts = report.metadata.vulnerabilities;
  assert.deepEqual(Object.keys(counts).sort(), [...severities, "total"].sort(), "AUDIT_COUNTS_INVALID");
  for (const severity of [...severities, "total"]) {
    assert(Number.isSafeInteger(counts[severity]) && counts[severity] >= 0, "AUDIT_COUNTS_INVALID");
  }
  const entries = Object.entries(report.vulnerabilities);
  assert(entries.length <= 2000, "AUDIT_REPORT_TOO_LARGE");
  const computed = Object.fromEntries(severities.map(value => [value, 0]));
  for (const [name, finding] of entries) {
    assert(packageName(name) && plain(finding) && finding.name === name, "AUDIT_ENTRY_INVALID");
    assert(severities.includes(finding.severity) && typeof finding.isDirect === "boolean", "AUDIT_ENTRY_INVALID");
    assert(Array.isArray(finding.nodes) && finding.nodes.length > 0 && finding.nodes.length <= 256, "AUDIT_NODES_INVALID");
    assert(new Set(finding.nodes).size === finding.nodes.length, "AUDIT_NODES_INVALID");
    for (const path of finding.nodes) {
      assert(nodePath(path, name) && own(lock.packages, path) && plain(lock.packages[path]), "AUDIT_NODES_INVALID");
    }
    assert(Array.isArray(finding.via) && finding.via.length > 0 && finding.via.length <= 256, "AUDIT_VIA_INVALID");
    for (const via of finding.via) {
      if (typeof via === "string") {
        assert(packageName(via) && own(report.vulnerabilities, via), "AUDIT_REFERENCE_INVALID");
      } else {
        assert(plain(via) && Number.isSafeInteger(via.source) && via.source > 0
          && packageName(via.name) && packageName(via.dependency)
          && severities.includes(via.severity) && typeof via.range === "string" && via.range.length > 0
          && typeof via.url === "string" && via.url.startsWith("https://"), "AUDIT_ADVISORY_INVALID");
      }
    }
    computed[finding.severity]++;
  }
  assert(severities.every(value => computed[value] === counts[value]) && counts.total === entries.length, "AUDIT_COUNTS_INVALID");
  assert(status === (counts.high + counts.critical > 0 ? 1 : 0), "AUDIT_EXIT_INVALID");
  const checkedAt = new Date(now).getTime();
  assert(Number.isFinite(checkedAt), "AUDIT_CLOCK_INVALID");
  const memo = new Map();
  const leaves = (name, visiting = new Set()) => {
    assert(!visiting.has(name) && visiting.size < 64, "AUDIT_GRAPH_INVALID");
    if (memo.has(name)) return memo.get(name);
    const next = new Set(visiting).add(name);
    const result = [];
    for (const via of report.vulnerabilities[name].via) {
      if (typeof via === "string") result.push(...leaves(via, next));
      else result.push({ parent: name, via });
      assert(result.length <= 2000, "AUDIT_GRAPH_TOO_LARGE");
    }
    memo.set(name, result);
    return result;
  };
  // A parent can report moderate while a referenced child reports high.
  // Validate each package's own advisories against its own severity, then
  // classify risk from every reachable advisory regardless of parent labels.
  const effectiveSeverity = new Map();
  for (const [name, finding] of entries) {
    const all = leaves(name);
    for (const via of finding.via) {
      if (typeof via !== "string") {
        assert(severities.indexOf(via.severity) <= severities.indexOf(finding.severity), "AUDIT_SEVERITY_INVALID");
      }
    }
    effectiveSeverity.set(name, Math.max(severities.indexOf(finding.severity),
      ...all.map(({ via }) => severities.indexOf(via.severity))));
  }
  const blocked = entries.filter(([name]) => effectiveSeverity.get(name) === severities.indexOf("critical"));
  let waived = 0;
  const verifyReviewedNode = name => {
    const expected = reviewed.get(name);
    assert(expected, "AUDIT_EXCEPTION_GRAPH_DRIFT");
    const path = "node_modules/" + name;
    const finding = report.vulnerabilities[name];
    assert(finding.nodes.length === 1 && finding.nodes[0] === path, "AUDIT_EXCEPTION_GRAPH_DRIFT");
    const pkg = lock.packages[path];
    assert(pkg.version === expected[0] && pkg.dev === true && !pkg.link
      && (pkg.name === undefined || pkg.name === name), "AUDIT_EXCEPTION_VERSION_DRIFT");
    const copies = Object.keys(lock.packages).filter(value => nodePath(value, name));
    assert.deepEqual(copies, [path], "AUDIT_EXCEPTION_COPY_DRIFT");
    const [via] = finding.via;
    assert(finding.via.length === 1 && (expected[1] === null ? plain(via) : via === expected[1]), "AUDIT_EXCEPTION_GRAPH_DRIFT");
    if (expected[1]) {
      assert(own(pkg.dependencies ?? {}, expected[1]) && pkg.dependencies[expected[1]] === expected[2]
        && own(lock.packages, "node_modules/" + expected[1]), "AUDIT_EXCEPTION_EDGE_DRIFT");
    }
    assert(finding.isDirect === ["eslint-config-next", "patch-package"].includes(name), "AUDIT_EXCEPTION_GRAPH_DRIFT");
  };
  for (const [name, finding] of entries) {
    if (effectiveSeverity.get(name) < severities.indexOf("high") || effectiveSeverity.get(name) === severities.indexOf("critical")) continue;
    // The existing exception covers only the reviewed high-labelled chain.
    // A newly low/moderate-labelled parent with a high descendant still blocks.
    if (finding.severity !== "high") { blocked.push([name, finding]); continue; }
    const all = leaves(name);
    const exact = all.every(({ parent, via }) => parent === exceptionPolicy.package
      && via.name === exceptionPolicy.package && via.dependency === exceptionPolicy.package
      && via.url === exceptionPolicy.advisory && via.source === exceptionPolicy.source
      && via.severity === "high" && via.range === exceptionPolicy.range);
    if (!exact || !reviewed.has(name)) { blocked.push([name, finding]); continue; }
    assert(checkedAt >= Date.parse(exceptionPolicy.notBefore), "AUDIT_EXCEPTION_NOT_ACTIVE");
    // Validate every dependency along this exception path, never just its leaf.
    let current = name;
    while (current) { verifyReviewedNode(current); current = reviewed.get(current)[1]; }
    waived++;
  }
  assert(blocked.length === 0, "AUDIT_OTHER_HIGH_OR_CRITICAL");
  return { rawCounts: { ...counts }, waivedHighPackageEntries: waived,
    blockingHighOrCritical: 0, exceptionUsed: waived > 0,
    advisory: waived ? exceptionPolicy.advisory : null,
    exceptionBasis: waived ? exceptionPolicy.basis : null };
}

function verifyAuditExit(result) {
  if (result.error) {
    const code = Object.getOwnPropertyDescriptor(result.error, "code")?.value;
    if (code === "ETIMEDOUT") throw new Error("AUDIT_PROCESS_TIMEOUT");
    if (code === "ENOBUFS") throw new Error("AUDIT_PROCESS_OUTPUT_LIMIT");
    throw new Error("AUDIT_PROCESS_SPAWN_FAILED");
  }
  assert(result.signal === null, "AUDIT_PROCESS_SIGNAL");
  assert(result.status === 0 || result.status === 1, "AUDIT_PROCESS_UNEXPECTED_EXIT");
}

function parseAuditOutput(result) {
  assert(typeof result.stdout === "string" && result.stdout.trim().length > 0, "AUDIT_OUTPUT_MISSING");
  let report;
  try { report = JSON.parse(result.stdout); } catch { throw new Error("AUDIT_JSON_INVALID"); }
  return report;
}

export function parseAuditProcess(result) {
  verifyAuditExit(result);
  return parseAuditOutput(result);
}

function main() {
  assert(process.argv.length === 2 && process.platform === "linux", "AUDIT_LINUX_RUNNER_REQUIRED");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  assert(!existsSync(join(root, ".npmrc")), "AUDIT_PROJECT_CONFIG_FORBIDDEN");
  const home = mkdtempSync(join(tmpdir(), "alpha-audit-"));
  // No credentials, NODE_OPTIONS hooks, app configuration or alternate registry.
  const env = { PATH: dirname(process.execPath) + ":/usr/bin:/bin", HOME: home, LANG: "C.UTF-8", CI: "1",
    npm_config_userconfig: join(home, "empty-user.npmrc"), npm_config_globalconfig: join(home, "empty-global.npmrc"),
    npm_config_cache: join(home, "cache"), npm_config_update_notifier: "false", npm_config_fund: "false" };
  failureStage = "installed-mitigation";
  for (const script of ["verify-security-dependency-lock.mjs", "verify-braces-depth-guard.mjs"]) {
    const args = [join(root, "scripts", script), ...(script.includes("dependency-lock") ? ["--installed"] : [])];
    const guard = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 15000, maxBuffer: 1024 * 1024 });
    assert(!guard.error && guard.signal === null && guard.status === 0, "AUDIT_MITIGATION_FAILED");
  }
  console.log("ALPHA_AUDIT_MITIGATION_VERIFIED");
  // Match installed parent tooling too, not just the patched leaf and lockfile.
  failureStage = "installed-graph";
  for (const [name, [version]] of reviewed) {
    const path = join(root, "node_modules", name);
    assert(realpathSync(path) === path, "AUDIT_INSTALLED_GRAPH_DRIFT");
    const pkg = JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
    assert(pkg.name === name && pkg.version === version, "AUDIT_INSTALLED_GRAPH_DRIFT");
  }
  failureStage = "audit-process";
  const npm = join(dirname(process.execPath), "npm");
  assert(existsSync(npm), "AUDIT_NPM_MISSING");
  // The registry request is bounded separately from npm's local graph computation.
  const audit = spawnSync(npm, ["audit", "--json", "--audit-level=high", "--include=dev", "--include=optional", "--include=peer",
    "--registry=https://registry.npmjs.org/", "--fetch-retries=0", "--fetch-timeout=30000"],
  { cwd: root, env, encoding: "utf8", timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
  verifyAuditExit(audit);
  failureStage = "audit-report";
  const report = parseAuditOutput(audit);
  const checkedAt = new Date();
  failureStage = "audit-policy";
  const result = evaluateAudit(report, JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")), { status: audit.status, now: checkedAt });
  console.log("ALPHA_DEPENDENCY_AUDIT " + JSON.stringify({ checkedAt: checkedAt.toISOString(), ...result }));
  if (result.exceptionUsed) console.log("::warning::One high advisory remains reported. Its advisory-specific allowance requires verified local depth mitigation and the exact reviewed development graph.");
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) {
    // Do not expose npm stderr, URLs with auth, raw report content or error data.
    console.error("ALPHA_DEPENDENCY_AUDIT_BLOCKED " + JSON.stringify(summarizeAuditFailure(error, failureStage)));
    process.exitCode = 1;
  }
}
