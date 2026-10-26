import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

// This helper is deliberately independent of npm scripts and application startup.
// Network isolation is supplied by the caller. An npm hook does not enforce it.
const ownDir = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
function option(name, fallback) {
  const at = argv.indexOf(name);
  if (at === -1) return fallback;
  assert.ok(argv[at + 1] && !argv[at + 1].startsWith('--'), 'missing option value');
  return path.resolve(argv[at + 1]);
}
const deps = option('--deps', path.join(path.resolve(ownDir, '..'), 'node_modules'));
const patchedPath = option('--patched', path.join(deps, '@opennextjs/cloudflare/dist/cli/build/patches/plugins/load-manifest.js'));
const allowedArgs = new Set(['--patched', '--deps']);
for (let i = 0; i < argv.length; i += 2) assert.ok(allowedArgs.has(argv[i]), 'unknown option');
const loaderPath = path.join(deps, 'next/dist/server/load-manifest.external.js');
const serverPath = path.join(deps, 'next/dist/server/next-server.js');
const constantsPath = path.join(deps, 'next/dist/shared/lib/constants.js');
const requireFromNext = createRequire(loaderPath);
const requireFromDeps = createRequire(path.join(deps, 'next/package.json'));
const hash = (s) => createHash('sha256').update(s).digest('hex');
const results = [];
const receipt = {
  kind: 'generic-fixture-adapter-regression',
  applicationBuild: false,
  appServerStarted: false,
  credentialsRead: false,
  existingArtifactManifestsRead: false,
  inputFiles: {},
  cases: results,
};
let fixtureRoot;
let setupCategory = 'setup';
let setupInputLabel = 'options';

async function readInput(label, filename) {
  setupCategory = 'input-read';
  setupInputLabel = label;
  const contents = await readFile(filename, 'utf8');
  receipt.inputFiles[label] = { sha256: hash(contents), bytes: Buffer.byteLength(contents) };
  return contents;
}

async function listFiles(dir, prefix = '') {
  const rows = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    assert.ok(!entry.isSymbolicLink(), 'fixture must contain no symlinks');
    if (entry.isDirectory()) rows.push(...await listFiles(path.join(dir, entry.name), rel));
    else rows.push(rel);
  }
  return rows.sort();
}

async function test(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, passed: true, ...(detail ? { detail } : {}) });
  } catch {
    // Avoid emitting source, manifest values, exception bodies or provider data.
    results.push({ name, passed: false, failure: 'assertion-or-fixture-operation-failed' });
  }
}

try {
  await readInput('patchedPlugin', patchedPath);
  const loaderSource = await readInput('installedNextLoader', loaderPath);
  const serverSource = await readInput('installedNextServer', serverPath);
  await readInput('installedNextConstants', constantsPath);
  setupCategory = 'package-version-json';
  setupInputLabel = 'next-and-adapter-package-json';
  receipt.versions = {
    node: process.version,
    next: JSON.parse(await readFile(path.join(deps, 'next/package.json'), 'utf8')).version,
    adapter: JSON.parse(await readFile(path.join(deps, '@opennextjs/cloudflare/package.json'), 'utf8')).version,
  };
  setupCategory = 'typescript-getter-extraction';
  setupInputLabel = 'installed-next-server';
  const ts = requireFromDeps('typescript');
  const ast = ts.createSourceFile(serverPath, serverSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const methods = [];
  function visit(node) {
    if (ts.isMethodDeclaration(node) && node.name?.getText(ast) === 'getPreviewProps') methods.push(node);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.equal(methods.length, 1, 'exact installed getter must be unique');
  const getterSource = `({${methods[0].getText(ast)}}).getPreviewProps`;
  receipt.inputFiles.extractedGetter = { sha256: hash(getterSource), bytes: Buffer.byteLength(getterSource) };
  // Constants are public package code. No application artifact or runtime env is used.
  const previewName = requireFromNext(constantsPath).PREVIEW_PROPS_MANIFEST;
  assert.equal(previewName, 'preview-props.json');
  fixtureRoot = await mkdtemp(path.join(tmpdir(), 'alpha-preview-manifest-regression-'));
  assert.equal(path.dirname(fixtureRoot), path.resolve(tmpdir()));
  receipt.fixtureRoot = fixtureRoot;
  receipt.fixtureRetained = true;
  const preview = { previewModeId: 'fixture-mode', previewModeSigningKey: 'fixture-signing', previewModeEncryptionKey: 'fixture-encryption' };
  const routeManifest = { version: 3, routes: [{ page: '/fixture-only' }] };
  setupCategory = 'patched-module-import';
  setupInputLabel = 'patchedPlugin';
  const patchedModule = await import(pathToFileURL(patchedPath).href);

  async function prepare(name, previewText = JSON.stringify(preview)) {
    const outputDir = path.join(fixtureRoot, name);
    const dotNext = path.join(outputDir, 'server-functions/default/.next');
    await mkdir(path.join(dotNext, 'server'), { recursive: true });
    if (previewText !== null) await writeFile(path.join(dotNext, 'server', previewName), previewText);
    await writeFile(path.join(dotNext, 'routes-manifest.json'), JSON.stringify(routeManifest));
    return { outputDir, dotNext, buildOpts: { outputDir, monorepoRoot: outputDir, appBuildOutputPath: outputDir } };
  }
  async function transform(mod, fixture) {
    let patches;
    const updater = { updateContent(name, definitions) { assert.equal(name, 'inline-load-manifest'); patches = definitions; return this; } };
    mod.inlineLoadManifest(updater, fixture.buildOpts);
    assert.equal(patches.length, 1);
    const output = await patches[0].callback({ contents: loaderSource });
    const contents = typeof output === 'string' ? output : output?.contents;
    assert.equal(typeof contents, 'string');
    return contents;
  }
  function loadTransformed(contents) {
    const exported = {};
    const sandbox = { exports: exported, module: { exports: exported }, require: requireFromNext,
      process: { env: { NEXT_BUILD_ID: 'fixture-build-id' } } };
    const context = vm.createContext(sandbox);
    new vm.Script(contents, { filename: 'fixture-transformed-loader.cjs' }).runInContext(context, { timeout: 5000 });
    return sandbox.module.exports;
  }
  function getter(loader) {
    return new vm.Script(getterSource).runInNewContext({ _loadmanifestexternal: loader, _path: path,
      _constants: { PREVIEW_PROPS_MANIFEST: previewName } }, { timeout: 5000 });
  }
  const valid = await prepare('valid');
  const beforeFiles = await listFiles(valid.outputDir);
  setupCategory = 'valid-fixture-transform';
  setupInputLabel = 'patchedPlugin';
  const repairedSource = await transform(patchedModule, valid);
  setupCategory = 'transformed-loader-vm';
  setupInputLabel = 'installedNextLoader';
  const repaired = loadTransformed(repairedSource);
  const clone = (value) => JSON.parse(JSON.stringify(value));

  await test('actual-patched-callback-supports-installed-next-getter', () => {
    const actualGetter = getter(repaired);
    const receiver = { distDir: valid.dotNext };
    const first = actualGetter.call(receiver);
    assert.deepEqual(clone(first), preview);
    assert.equal(actualGetter.call(receiver), first);
    return 'exact installed getter loads required fixture and retains its instance cache';
  });
  await test('existing-routes-manifest-retained', () => {
    assert.deepEqual(clone(repaired.loadManifest(path.join(valid.dotNext, 'routes-manifest.json'))), routeManifest);
  });
  await test('unknown-filename-and-nonmatching-path-rejected', () => {
    for (const filename of ['server/preview-props-extra.json', 'server/nested/preview-props.json', 'preview-props.json', 'unknown-manifest.json']) {
      assert.throws(() => repaired.loadManifest(path.join(valid.dotNext, filename)), /Unexpected loadManifest/);
    }
  });
  await test('all-existing-optional-manifest-cases-unchanged', () => {
    for (const name of ['react-loadable-manifest', 'subresource-integrity-manifest', 'server-reference-manifest', 'dynamic-css-manifest', 'fallback-build-manifest', 'prefetch-hints']) {
      for (const suffix of ['', '.json']) assert.deepEqual(clone(repaired.loadManifest(path.join(valid.dotNext, name + suffix))), {});
    }
  });
  await test('existing-build-id-handling-retained', () => {
    assert.equal(repaired.loadManifest(path.join(valid.dotNext, 'BUILD_ID')), 'fixture-build-id');
  });
  await test('missing-required-preview-fails-during-transform', async () => {
    const missing = await prepare('missing-required', null);
    await assert.rejects(transform(patchedModule, missing));
  });
  await test('malformed-required-preview-json-rejects-during-transform', async () => {
    // These inputs include valid JavaScript object syntax that is invalid JSON.
    // A later VM parse failure alone would miss that specific parser weakness.
    const malformedCases = ['{"fixture":', '{fixture:"value"}', '{"fixture":"value",}'];
    for (let index = 0; index < malformedCases.length; index++) {
      const malformed = await prepare(`malformed-required-${index}`, malformedCases[index]);
      await assert.rejects(transform(patchedModule, malformed));
    }
  });
  await test('invalid-required-preview-shapes-reject-during-transform', async () => {
    const { previewModeEncryptionKey, ...missingField } = preview;
    void previewModeEncryptionKey;
    const invalid = [null, [], missingField,
      { ...preview, previewModeId: '' }, { ...preview, previewModeSigningKey: 27 },
      { ...preview, previewModeEncryptionKey: null }];
    for (let index = 0; index < invalid.length; index++) {
      const fixture = await prepare(`invalid-shape-${index}`, JSON.stringify(invalid[index]));
      await assert.rejects(transform(patchedModule, fixture));
    }
  });
  await test('required-input-errors-exclude-private-fixture-sentinel', async () => {
    const sentinel = 'PRIVATE_FIXTURE_VALUE_MUST_NEVER_APPEAR_IN_ERRORS';
    const malformed = await prepare('privacy-malformed', `{"${sentinel}":`);
    const invalid = await prepare('privacy-invalid-shape', JSON.stringify({ ...preview, previewModeId: 123, privateExtra: sentinel }));
    const missing = await prepare(`privacy-missing-${sentinel}`, null);
    for (const fixture of [malformed, invalid, missing]) {
      let caught;
      try { await transform(patchedModule, fixture); } catch (error) { caught = error; }
      assert.ok(caught);
      assert.equal(String(caught.message).includes(sentinel), false);
      assert.equal(String(caught.message).includes(fixture.outputDir), false);
      assert.equal(String(caught.stack).includes(sentinel), false);
      assert.equal(String(caught.stack).includes(fixture.outputDir), false);
      assert.ok(['Required Next.js server preview properties could not be read as JSON.',
        'Required Next.js server preview properties have an invalid shape.'].includes(caught.message));
    }
  });
  await test('extra-json-fields-and-proto-property-retain-json-semantics', async () => {
    const extra = JSON.parse(JSON.stringify(preview).slice(0, -1) + ',"extra":{"nested":[1,true,null]},"__proto__":{"fixtureProtoMarker":"own-property-only"}}');
    const fixture = await prepare('extra-json-fields', JSON.stringify(extra));
    const loader = loadTransformed(await transform(patchedModule, fixture));
    const got = loader.loadManifest(path.join(fixture.dotNext, 'server', previewName));
    assert.deepEqual(clone(got), extra);
    assert.equal(Object.prototype.hasOwnProperty.call(got, '__proto__'), true);
    assert.equal(got.__proto__.fixtureProtoMarker, 'own-property-only');
    assert.equal(Object.getPrototypeOf(got).fixtureProtoMarker, undefined);
    assert.equal(got.fixtureProtoMarker, undefined);
  });
  await test('transform-writes-no-assets-and-embeds-no-fixture-root', async () => {
    assert.deepEqual(await listFiles(valid.outputDir), beforeFiles);
    assert.equal(repairedSource.includes(valid.outputDir), false);
    assert.equal(repairedSource.includes(fixtureRoot), false);
    assert.equal(beforeFiles.some((f) => f.startsWith('assets/') || f.startsWith('public/')), false);
  });
  receipt.passed = results.every((result) => result.passed);
  receipt.summary = { passed: results.filter((r) => r.passed).length, total: results.length };
  await writeFile(path.join(fixtureRoot, 'fixture-receipt.json'), JSON.stringify(receipt, null, 2));
} catch (error) {
  receipt.passed = false;
  const safeCodes = new Set(['ENOENT', 'EACCES', 'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_ASSERTION', 'ERR_PACKAGE_PATH_NOT_EXPORTED']);
  receipt.setupFailure = { category: setupCategory, inputLabel: setupInputLabel,
    code: safeCodes.has(error?.code) ? error.code : 'OTHER' };
  if (fixtureRoot) receipt.fixtureRoot = fixtureRoot;
}
const report = JSON.stringify(receipt, null, 2);
assert.ok(Buffer.byteLength(report) <= 24576, 'report exceeds output cap');
process.stdout.write(report + '\n');
process.exitCode = receipt.passed ? 0 : 1;
