import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import {
  contentDigest,
  exportPrivateKey,
  exportPublicKey,
  generateKeys,
  keyFingerprint,
  KeyFormatError,
  loadDigestKey,
  loadPrivateKey,
  loadPublicKey,
  sha256Hex,
  signDigest,
  verifyDigest,
} from '../src/index.js';
import { DIGEST_KEY, OTHER_PRIVATE_KEY, PRIVATE_KEY } from './helpers.js';

const DIGEST = sha256Hex('hello');

test('generateKeys returns keys in the documented formats', () => {
  const k = generateKeys();
  assert.match(k.privateKey, /^sbk_ed25519_[A-Za-z0-9_-]{43}$/);
  assert.match(k.publicKey, /^ed25519:[A-Za-z0-9_-]{43}$/);
  assert.match(k.digestKey, /^sbd_[A-Za-z0-9_-]{43}$/);
  assert.equal(exportPublicKey(k.privateKey), k.publicKey);
  assert.notEqual(generateKeys().privateKey, k.privateKey);
});

test('private keys round-trip through every accepted format', () => {
  const key = loadPrivateKey(PRIVATE_KEY);
  assert.equal(exportPrivateKey(key), PRIVATE_KEY);
  const pem = key.export({ format: 'pem', type: 'pkcs8' });
  assert.equal(exportPrivateKey(pem), PRIVATE_KEY);
  assert.equal(exportPrivateKey(`  ${PRIVATE_KEY}\n`), PRIVATE_KEY, 'surrounding whitespace from env files is ignored');
});

test('public keys round-trip and can be derived from the private key', () => {
  const pub = exportPublicKey(PRIVATE_KEY);
  assert.equal(exportPublicKey(pub), pub);
  assert.equal(exportPublicKey(loadPrivateKey(PRIVATE_KEY)), pub);
  const pem = createPublicKey(loadPrivateKey(PRIVATE_KEY)).export({ format: 'pem', type: 'spki' });
  assert.equal(exportPublicKey(pem), pub);
  assert.equal(exportPublicKey(loadPublicKey(pub)), pub);
});

test('sign and verify', () => {
  const sig = signDigest(PRIVATE_KEY, DIGEST);
  assert.match(sig, /^ed25519:[A-Za-z0-9_-]{86}$/);
  assert.equal(signDigest(PRIVATE_KEY, DIGEST), sig, 'Ed25519 is deterministic');
  const pub = exportPublicKey(PRIVATE_KEY);
  assert.equal(verifyDigest(pub, DIGEST, sig), true);
  assert.equal(verifyDigest(exportPublicKey(OTHER_PRIVATE_KEY), DIGEST, sig), false, 'another key');
  assert.equal(verifyDigest(pub, sha256Hex('other'), sig), false, 'another digest');
  const flipped = sig.slice(0, -2) + (sig.at(-2) === 'A' ? 'B' : 'A') + sig.at(-1);
  assert.equal(verifyDigest(pub, DIGEST, flipped), false, 'changed signature');
});

test('verifyDigest never throws for garbage', () => {
  const pub = exportPublicKey(PRIVATE_KEY);
  for (const bad of [undefined, null, 1, '', 'ed25519:', 'ed25519:!!!', 'rsa:abc', `ed25519:${'A'.repeat(10)}`]) {
    assert.equal(verifyDigest(pub, DIGEST, bad), false);
  }
  assert.equal(verifyDigest('not a key', DIGEST, signDigest(PRIVATE_KEY, DIGEST)), false);
});

test('rejects keys of the wrong kind with clear messages', () => {
  assert.throws(() => loadPrivateKey(exportPublicKey(PRIVATE_KEY)), /looks like a public key/);
  assert.throws(() => loadPublicKey(PRIVATE_KEY), /looks like a private key/);
  assert.throws(() => loadPrivateKey(''), KeyFormatError);
  assert.throws(() => loadPrivateKey(undefined), /missing/);
  assert.throws(() => loadPrivateKey('sbk_ed25519_short'), /32 bytes/);
  assert.throws(() => loadPrivateKey('sbk_ed25519_' + 'A'.repeat(42) + '!'), /base64url/);
  assert.throws(() => loadPublicKey('ed25519:abc'), /32 bytes/);
  assert.throws(() => loadPublicKey('hello'), /must start with/);
  const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 });
  assert.throws(() => loadPrivateKey(rsa.privateKey), /Ed25519/);
  assert.throws(() => loadPublicKey(rsa.publicKey.export({ format: 'pem', type: 'spki' })), /Ed25519/);
});

test('fingerprint is short and stable', () => {
  const pub = exportPublicKey(PRIVATE_KEY);
  assert.match(keyFingerprint(pub), /^[0-9a-f]{16}$/);
  assert.equal(keyFingerprint(pub), keyFingerprint(loadPrivateKey(PRIVATE_KEY)));
  assert.notEqual(keyFingerprint(pub), keyFingerprint(exportPublicKey(OTHER_PRIVATE_KEY)));
});

test('content digests: plain, keyed, bytes', () => {
  assert.equal(contentDigest({ b: 1, a: 2 }), `sha256:${sha256Hex('{"a":2,"b":1}')}`, 'over canonical JSON');
  assert.equal(contentDigest({ a: 2, b: 1 }), contentDigest({ b: 1, a: 2 }), 'key order does not matter');
  assert.equal(contentDigest('yes'), `sha256:${sha256Hex('"yes"')}`, 'strings are JSON strings');
  assert.equal(contentDigest(Buffer.from('raw')), `sha256:${sha256Hex('raw')}`, 'bytes are digested raw');
  const keyed = contentDigest('yes', DIGEST_KEY);
  assert.match(keyed, /^hmac-sha256:[0-9a-f]{64}$/);
  assert.notEqual(keyed.slice(12), contentDigest('yes').slice(7));
  assert.notEqual(contentDigest('yes', `sbd_${Buffer.alloc(32, 4).toString('base64url')}`), keyed);
});

test('digest keys must be long enough', () => {
  assert.throws(() => loadDigestKey('sbd_' + Buffer.alloc(8).toString('base64url')), /16 bytes/);
  assert.throws(() => loadDigestKey('nope'), /sbd_/);
  assert.equal(loadDigestKey(Buffer.alloc(16)).length, 16);
});
