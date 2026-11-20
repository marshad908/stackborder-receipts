import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, CanonicalizationError, toJsonSafe } from '../src/index.js';

test('sorts keys at every level and removes whitespace', () => {
  assert.equal(canonicalize({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: 'x' } }), '{"a":{"c":"x","d":[3,{"x":2,"y":1}]},"b":1}');
});

test('sorts keys by UTF-16 code units, not by locale', () => {
  // "\r" (U+000D) < "1" (U+0031) < "A" (U+0041) < "a" (U+0061) < "é" (U+00E9) < "€" (U+20AC) < "😀" (U+D83D…)
  const input = { '😀': 7, '€': 6, é: 5, a: 4, A: 3, 1: 2, '\r': 1 };
  assert.equal(canonicalize(input), '{"\\r":1,"1":2,"A":3,"a":4,"é":5,"€":6,"😀":7}');
});

test('writes numbers the ECMAScript way (RFC 8785 section 3.2.2.3)', () => {
  assert.equal(canonicalize([0, -0, 1, -1, 1.5, 100, 1e21, 1e20, 1e-6, 1e-7, 0.1 + 0.2, 2 ** 53]),
    '[0,0,1,-1,1.5,100,1e+21,100000000000000000000,0.000001,1e-7,0.30000000000000004,9007199254740992]');
});

test('escapes strings like JSON.stringify: control characters as lowercase \\u, others literal', () => {
  assert.equal(canonicalize('a"b\\c\n\t\u0001\u001f€😀/'), '"a\\"b\\\\c\\n\\t\\u0001\\u001f€😀/"');
});

test('leaves out undefined properties like JSON.stringify', () => {
  assert.equal(canonicalize({ a: 1, b: undefined }), '{"a":1}');
});

test('accepts null-prototype objects', () => {
  const o = Object.create(null);
  o.z = 1;
  o.a = 2;
  assert.equal(canonicalize(o), '{"a":2,"z":1}');
});

for (const [label, value] of [
  ['NaN', NaN],
  ['Infinity', Infinity],
  ['BigInt', 1n],
  ['function', () => 1],
  ['symbol', Symbol('x')],
  ['undefined at top level', undefined],
  ['undefined in an array', [1, undefined]],
  ['Date', new Date(0)],
  ['Map', new Map()],
  ['class instance', new (class Thing {})()],
  ['Buffer', Buffer.from('x')],
  ['lone high surrogate', '\uD800'],
  ['lone low surrogate in a key', { '\uDC00': 1 }],
]) {
  test(`rejects ${label}`, () => {
    assert.throws(() => canonicalize(value), CanonicalizationError);
  });
}

test('rejects circular structures but allows repeated (non-circular) references', () => {
  const shared = { x: 1 };
  assert.equal(canonicalize({ a: shared, b: shared }), '{"a":{"x":1},"b":{"x":1}}');
  const loop = { a: 1 };
  loop.self = loop;
  assert.throws(() => canonicalize(loop), /circular/);
});

test('error messages say where the problem is', () => {
  assert.throws(() => canonicalize({ a: [1, { b: NaN }] }), /\$\.a\[1\]\.b/);
});

test('toJsonSafe turns anything into plain JSON without throwing', () => {
  assert.deepEqual(toJsonSafe({ d: new Date(0), f: () => 1, u: undefined, n: 1 }), { d: '1970-01-01T00:00:00.000Z', n: 1 });
  assert.equal(toJsonSafe(undefined), null);
  assert.deepEqual(toJsonSafe(() => 1), { unserializable: 'function' });
  assert.equal(toJsonSafe(10n).unserializable, 'bigint');
  const loop = {};
  loop.loop = loop;
  assert.equal(toJsonSafe(loop).unserializable, 'object');
  assert.doesNotThrow(() => canonicalize(toJsonSafe({ big: 1n })));
});
