// Keys, hashes and signatures. Only node:crypto is used: no crypto code of our own.
//
// Formats (all safe to put in environment variables):
//   private key   sbk_ed25519_<base64url of the 32-byte Ed25519 seed>   (PEM is accepted too)
//   public key    ed25519:<base64url of the 32-byte public key>          (PEM is accepted too)
//   digest key    sbd_<base64url of 32 random bytes>                     (for keyed content digests)
//   signature     ed25519:<base64url of the 64-byte signature>
//   hash          sha256:<64 lowercase hex characters>
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  KeyObject,
  randomBytes,
  sign as nodeSign,
  verify as nodeVerify,
} from 'node:crypto';
import { canonicalize } from './canonical.js';

export const PRIVATE_KEY_PREFIX = 'sbk_ed25519_';
export const PUBLIC_KEY_PREFIX = 'ed25519:';
export const DIGEST_KEY_PREFIX = 'sbd_';
export const SIGNATURE_PREFIX = 'ed25519:';
export const ZERO_HASH = `sha256:${'0'.repeat(64)}`;

// PKCS#8 wrapper for a raw Ed25519 seed (RFC 8410).
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export class KeyFormatError extends TypeError {
  constructor(message) {
    super(message);
    this.name = 'KeyFormatError';
  }
}

function decodeBase64Url(text, bytes, what) {
  if (typeof text !== 'string' || !BASE64URL.test(text)) throw new KeyFormatError(`${what} is not valid base64url`);
  const buf = Buffer.from(text, 'base64url');
  if (buf.length !== bytes || buf.toString('base64url') !== text) {
    throw new KeyFormatError(`${what} must encode exactly ${bytes} bytes`);
  }
  return buf;
}

function assertEd25519(key, type, what) {
  if (!(key instanceof KeyObject) || key.type !== type || key.asymmetricKeyType !== 'ed25519') {
    throw new KeyFormatError(`${what} must be an Ed25519 ${type} key`);
  }
  return key;
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Creates a new signing key pair and a digest key. */
export function generateKeys() {
  const { privateKey } = generateKeyPairSync('ed25519');
  return {
    privateKey: exportPrivateKey(privateKey),
    publicKey: exportPublicKey(privateKey),
    digestKey: DIGEST_KEY_PREFIX + randomBytes(32).toString('base64url'),
  };
}

/** Accepts a KeyObject, an `sbk_ed25519_…` string or a PEM private key. */
export function loadPrivateKey(input) {
  if (input instanceof KeyObject) return assertEd25519(input, 'private', 'privateKey');
  if (typeof input !== 'string' || !input.trim()) throw new KeyFormatError('privateKey is missing');
  const text = input.trim();
  if (text.startsWith(PRIVATE_KEY_PREFIX)) {
    const seed = decodeBase64Url(text.slice(PRIVATE_KEY_PREFIX.length), 32, 'privateKey');
    return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  }
  if (text.startsWith('-----BEGIN')) {
    try {
      return assertEd25519(createPrivateKey(text), 'private', 'privateKey');
    } catch (err) {
      if (err instanceof KeyFormatError) throw err;
      throw new KeyFormatError(`privateKey PEM could not be read: ${err.message}`);
    }
  }
  if (text.startsWith(PUBLIC_KEY_PREFIX)) throw new KeyFormatError('privateKey looks like a public key (ed25519:…)');
  throw new KeyFormatError(`privateKey must start with ${PRIVATE_KEY_PREFIX} or be a PEM key`);
}

/** Accepts a KeyObject (public or private), an `ed25519:…` string or a PEM public key. */
export function loadPublicKey(input) {
  if (input instanceof KeyObject) {
    if (input.type === 'private') return createPublicKey(assertEd25519(input, 'private', 'publicKey'));
    return assertEd25519(input, 'public', 'publicKey');
  }
  if (typeof input !== 'string' || !input.trim()) throw new KeyFormatError('publicKey is missing');
  const text = input.trim();
  if (text.startsWith(PUBLIC_KEY_PREFIX)) {
    const x = decodeBase64Url(text.slice(PUBLIC_KEY_PREFIX.length), 32, 'publicKey');
    return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: x.toString('base64url') }, format: 'jwk' });
  }
  if (text.startsWith('-----BEGIN')) {
    try {
      return assertEd25519(createPublicKey(text), 'public', 'publicKey');
    } catch (err) {
      if (err instanceof KeyFormatError) throw err;
      throw new KeyFormatError(`publicKey PEM could not be read: ${err.message}`);
    }
  }
  if (text.startsWith(PRIVATE_KEY_PREFIX)) throw new KeyFormatError('publicKey looks like a private key: never share it');
  throw new KeyFormatError(`publicKey must start with ${PUBLIC_KEY_PREFIX} or be a PEM key`);
}

export function exportPrivateKey(key) {
  const k = loadPrivateKey(key);
  return PRIVATE_KEY_PREFIX + k.export({ format: 'jwk' }).d;
}

/** The public key, in ed25519:… form. Accepts a public key or derives it from a private key. */
export function exportPublicKey(key) {
  const isPrivateText = typeof key === 'string' && (key.trim().startsWith(PRIVATE_KEY_PREFIX) || key.includes('PRIVATE KEY-----'));
  const k = isPrivateText ? createPublicKey(loadPrivateKey(key)) : loadPublicKey(key);
  return PUBLIC_KEY_PREFIX + k.export({ format: 'jwk' }).x;
}

/** Short, stable identifier of a public key: first 16 hex characters of SHA-256 over the raw key. */
export function keyFingerprint(publicKey) {
  const raw = Buffer.from(loadPublicKey(publicKey).export({ format: 'jwk' }).x, 'base64url');
  return sha256Hex(raw).slice(0, 16);
}

export function loadDigestKey(input) {
  if (Buffer.isBuffer(input)) {
    if (input.length < 16) throw new KeyFormatError('digestKey must be at least 16 bytes');
    return input;
  }
  if (typeof input !== 'string' || !input.startsWith(DIGEST_KEY_PREFIX)) {
    throw new KeyFormatError(`digestKey must start with ${DIGEST_KEY_PREFIX}`);
  }
  const body = input.slice(DIGEST_KEY_PREFIX.length);
  if (!BASE64URL.test(body)) throw new KeyFormatError('digestKey is not valid base64url');
  const buf = Buffer.from(body, 'base64url');
  if (buf.length < 16) throw new KeyFormatError('digestKey must be at least 16 bytes');
  return buf;
}

/**
 * Digest of a tool input or output. JSON values are digested over their canonical JSON,
 * byte arrays over their raw bytes. With a digest key the result is an HMAC, so short or
 * guessable values (an amount, "yes") cannot be recovered by trying all possibilities.
 */
export function contentDigest(value, digestKey) {
  const bytes = value instanceof Uint8Array ? value : Buffer.from(canonicalize(value), 'utf8');
  if (digestKey) {
    const key = loadDigestKey(digestKey);
    return `hmac-sha256:${createHmac('sha256', key).update(bytes).digest('hex')}`;
  }
  return `sha256:${sha256Hex(bytes)}`;
}

/** Signs a 32-byte SHA-256 digest given as hex. */
export function signDigest(privateKey, digestHex) {
  const sig = nodeSign(null, Buffer.from(digestHex, 'hex'), loadPrivateKey(privateKey));
  return SIGNATURE_PREFIX + sig.toString('base64url');
}

/** Returns true only for a valid Ed25519 signature over the digest. Never throws. */
export function verifyDigest(publicKey, digestHex, signature) {
  try {
    if (typeof signature !== 'string' || !signature.startsWith(SIGNATURE_PREFIX)) return false;
    const sig = decodeBase64Url(signature.slice(SIGNATURE_PREFIX.length), 64, 'signature');
    return nodeVerify(null, Buffer.from(digestHex, 'hex'), loadPublicKey(publicKey), sig);
  } catch {
    return false;
  }
}
