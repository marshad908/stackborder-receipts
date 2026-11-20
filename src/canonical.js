// JSON Canonicalization Scheme (RFC 8785).
//
// The same value must always produce the same bytes, on every machine and in every language,
// otherwise a hash computed by the agent would not match the hash computed by an auditor.
// RFC 8785 defines exactly that:
//   - object keys sorted by their UTF-16 code units (what Array.prototype.sort does for strings)
//   - numbers written the way ECMAScript writes them (what JSON.stringify does for numbers)
//   - strings escaped the way JSON.stringify escapes them
//   - no whitespace
// Values that JSON cannot represent exactly are rejected instead of being silently changed.

export class CanonicalizationError extends TypeError {
  constructor(message) {
    super(message);
    this.name = 'CanonicalizationError';
  }
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isWellFormed(text) {
  return typeof text.isWellFormed === 'function' ? text.isWellFormed() : !LONE_SURROGATE.test(text);
}

function isPlainObject(value) {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function serialize(value, path, seen) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new CanonicalizationError(`${path}: numbers must be finite (got ${value})`);
      return JSON.stringify(value); // ECMAScript number serialization, also turns -0 into 0
    case 'string':
      if (!isWellFormed(value)) throw new CanonicalizationError(`${path}: string contains a lone surrogate`);
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw new CanonicalizationError(`${path}: ${typeof value} values cannot be represented in JSON`);
  }

  if (seen.has(value)) throw new CanonicalizationError(`${path}: circular structure`);
  seen.add(value);
  let out;
  if (Array.isArray(value)) {
    const items = [];
    for (let i = 0; i < value.length; i++) {
      if (value[i] === undefined) throw new CanonicalizationError(`${path}[${i}]: undefined is not allowed in arrays`);
      items.push(serialize(value[i], `${path}[${i}]`, seen));
    }
    out = `[${items.join(',')}]`;
  } else {
    if (!isPlainObject(value)) {
      const kind = value.constructor?.name || 'object';
      throw new CanonicalizationError(`${path}: only plain objects and arrays are allowed (got ${kind})`);
    }
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue; // like JSON.stringify: undefined properties are left out
      if (!isWellFormed(key)) throw new CanonicalizationError(`${path}: key contains a lone surrogate`);
      parts.push(`${JSON.stringify(key)}:${serialize(value[key], `${path}.${key}`, seen)}`);
    }
    out = `{${parts.join(',')}}`;
  }
  seen.delete(value);
  return out;
}

/** Returns the RFC 8785 canonical JSON text of a value. Throws CanonicalizationError for non-JSON values. */
export function canonicalize(value) {
  if (value === undefined) throw new CanonicalizationError('$: undefined cannot be represented in JSON');
  return serialize(value, '$', new Set());
}

/**
 * Converts any value into plain JSON data, the way JSON.stringify would see it.
 * Used for tool inputs and outputs, which can contain class instances or functions.
 * Never throws: values that cannot be converted are described instead.
 */
export function toJsonSafe(value) {
  if (value === undefined) return null;
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return { unserializable: typeof value };
    return JSON.parse(text);
  } catch (err) {
    return { unserializable: typeof value, reason: String(err?.message ?? err).slice(0, 200) };
  }
}
