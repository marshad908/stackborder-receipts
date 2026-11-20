import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as api from '../src/index.js';

test('VERSION matches package.json', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(api.VERSION, pkg.version);
});

test('the package has no runtime dependencies', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
});

test('the public API exports what the types declare', async () => {
  const dts = await readFile(new URL('../src/index.d.ts', import.meta.url), 'utf8');
  const declared = [...dts.matchAll(/export declare (?:function|const|class) (\w+)/g)].map((m) => m[1]);
  for (const name of declared) assert.ok(name in api, `${name} is declared but not exported`);
  for (const name of Object.keys(api)) assert.ok(declared.includes(name), `${name} is exported but has no type`);
});
