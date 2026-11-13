'use strict';
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../node_modules'));
const pluginDir = path.join(root, '@opennextjs/cloudflare/dist/cli/build/patches/plugins');
(async () => {
 const ast = await import(pathToFileURL(root + '/@opennextjs/aws/dist/build/patch/astCodePatcher.js'));
 const candidate = fs.readFileSync(path.join(pluginDir, 'next-server.js'), 'utf8');
 const plugin = await import(pathToFileURL(path.join(pluginDir, 'next-server.js')));
 const route = fs.readFileSync(path.join(pluginDir, 'route-module.js'), 'utf8');
 const rule = plugin.createComposableCacheHandlersRule('/generic/handler.cjs');
 const patch = text => plugin.patchComposableCacheHandlers(text, '/generic/handler.cjs');
 assert.match(route, /patchComposableCacheHandlers\(contents,/);
 const source = `class Server { async loadCustomCacheHandlers(first, second = 4) { const {cacheMaxMemorySize: x, cacheHandlers: y} = this.nextConfig; if (y) require(y); return x; } }`;
 const transformed = patch(source);
 const referenceMethod = ast.applyRule(rule, ast.parseCode(transformed)).matches[0].text();
 const methodBody = method => method.slice(method.indexOf('{'));
 let runtimeCount = 0;
 for (const name of fs.readdirSync(root + '/next/dist/compiled/next-server').filter(n => n.endsWith('.runtime.prod.js'))) {
  const source = fs.readFileSync(root + '/next/dist/compiled/next-server/' + name, 'utf8');
  if (!/(getIncrementalCache\(|loadCustomCacheHandlers\()/.test(source)) continue;
  const found = ast.applyRule(rule, ast.parseCode(source)).matches;
  assert.equal(found.length, 1, name + ' must have exactly one cache handler method');
  assert.match(found[0].text(), /cacheHandlers/, name + ' original method has cache handler configuration');
  const updated = patch(source);
  const updatedMatches = ast.applyRule(rule, ast.parseCode(updated)).matches;
  assert.equal(updatedMatches.length, 1, name + ' must retain exactly one rewritten method');
  const updatedMethod = updatedMatches[0].text();
  assert.doesNotMatch(updatedMethod, /cacheMaxMemorySize|cacheHandlers\s*[:=]|this\.nextConfig/, name + ' must remove original cache configuration');
  assert.match(updatedMethod, /handlersMapSymbol/, name + ' must register adapter handlers');
  assert.equal(methodBody(updatedMethod), methodBody(referenceMethod), name + ' must contain only the adapter replacement body');
  runtimeCount++;
  console.log(name + ': full method replaced, stale aliases removed');
 }
 assert.equal(runtimeCount, 13, 'expected 13 matching compiled runtime sources');
 const nextServer = fs.readFileSync(root + '/next/dist/server/next-server.js', 'utf8');
 assert.equal(ast.applyRule(rule, ast.parseCode(nextServer)).matches.length, 1);
 const updatedNextServerMatches = ast.applyRule(rule, ast.parseCode(patch(nextServer))).matches;
 assert.equal(updatedNextServerMatches.length, 1);
 const updatedNextServerMethod = updatedNextServerMatches[0].text();
 assert.doesNotMatch(updatedNextServerMethod, /cacheMaxMemorySize|cacheHandlers\s*[:=]|this\.nextConfig/, 'uncompiled next-server must remove original cache configuration');
 assert.equal(methodBody(updatedNextServerMethod), methodBody(referenceMethod), 'uncompiled next-server must contain only the adapter replacement body');
 console.log('uncompiled next-server: full method replaced, stale aliases removed');
 assert.match(transformed, /loadCustomCacheHandlers\(first,\s*second = 4\)/);
 assert.doesNotMatch(transformed, /cacheMaxMemorySize|this\.nextConfig|require\(y\)/);
 const handler = { identity: 'generic handler' };
 const calls = [];
 const sandbox = { require(path) { calls.push(path); assert.equal(path, '/generic/handler.cjs'); return {default: handler}; } };
 const Server = vm.runInNewContext(transformed + '\nServer', sandbox);
 const instance = new Server();
 Object.defineProperty(instance, 'nextConfig', { get() { throw Error('user config was read'); } });
 assert.equal(await instance.loadCustomCacheHandlers(1, 2), undefined);
 const map = vm.runInNewContext('globalThis[Symbol.for("@next/cache-handlers-map")]', sandbox);
 const set = vm.runInNewContext('globalThis[Symbol.for("@next/cache-handlers-set")]', sandbox);
 assert.equal(map.get('default'), handler); assert.equal(map.get('remote'), handler);
 assert.equal(map.size, 2); assert.equal(set.size, 1); assert(set.has(handler));
 assert.deepEqual(calls, ['/generic/handler.cjs', '/generic/handler.cjs']);
 assert.throws(() => patch('class Other {}'), /exactly one/);
 assert.throws(() => patch(source + '\n' + source), /exactly one/);
 assert.match(candidate, /if \(matches\.length !== 1\)/);
 console.log('generic behavior: parameter bindings preserved, configured user handler bypassed, default and remote registered');
 console.log('fail closed: zero and multiple matches rejected');
})().catch(e => { console.error(e.stack); process.exitCode = 1; });





