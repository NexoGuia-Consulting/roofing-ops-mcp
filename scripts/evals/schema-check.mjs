// A small JSON Schema check for the keywords the catalog uses. The evaluation
// stub runs it on every tool call: a call whose arguments fail it is a
// parameter error (the adoption rule counts them). It is the harness's
// own, so no dependency is added; tests/evals-schema-check.test.ts fails when
// the catalog starts using a keyword or format this file does not handle.

/** Keywords that change what is accepted, all handled below. */
export const VALIDATION_KEYWORDS = new Set([
  "type", "properties", "required", "additionalProperties", "enum", "const",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
  "minLength", "maxLength", "pattern", "format",
  "items", "minItems", "maxItems", "anyOf", "oneOf",
]);

/** Keywords that only describe; they accept everything. */
export const ANNOTATION_KEYWORDS = new Set(["$schema", "$id", "title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly", "$comment"]);

const EMAIL = /^[^\s@"<>()[\]\\,;:]+@[^\s@"<>()[\]\\,;:]+\.[^\s@"<>()[\]\\,;:]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/** Formats this check can verify; any other format is reported as unsupported. */
export const FORMATS = {
  email: (value) => EMAIL.test(value),
  uuid: (value) => UUID.test(value),
  "date-time": (value) => {
    const match = DATE_TIME.exec(value);
    if (!match) return false;
    const [, , month, day, hour, minute, second] = match.map(Number);
    return month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour <= 23 && minute <= 59 && second <= 60 && !Number.isNaN(Date.parse(value));
  },
};

const patternCache = new Map();
function regex(pattern) {
  if (!patternCache.has(pattern)) {
    let compiled;
    try {
      compiled = new RegExp(pattern, "u");
    } catch {
      compiled = new RegExp(pattern);
    }
    patternCache.set(pattern, compiled);
  }
  return patternCache.get(pattern);
}

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function typeMatches(expected, value) {
  const actual = typeOf(value);
  return expected === actual || (expected === "number" && actual === "integer");
}

function equal(a, b) {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

const at = (path) => (path === "" ? "(arguments)" : path);
const join = (path, key) => (path === "" ? String(key) : `${path}.${key}`);

/**
 * Checks a value against a schema. Returns a list of errors, empty when the
 * value is accepted. Each error is "<path>: <what is wrong>".
 * @param {object | boolean} schema
 * @param {unknown} value
 * @param {string} [path]
 * @returns {string[]}
 */
export function checkSchema(schema, value, path = "") {
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [`${at(path)}: no value is allowed here`];
  const errors = [];

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => typeMatches(type, value))) {
      return [`${at(path)}: expected ${types.join(" or ")}, got ${typeOf(value)}`];
    }
  }
  if (schema.const !== undefined && !equal(schema.const, value)) errors.push(`${at(path)}: must be ${JSON.stringify(schema.const)}`);
  if (schema.enum !== undefined && !schema.enum.some((option) => equal(option, value))) {
    errors.push(`${at(path)}: must be one of ${schema.enum.map((option) => JSON.stringify(option)).join(", ")}`);
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number") {
      const exclusive = schema.exclusiveMinimum === true;
      if (exclusive ? value <= schema.minimum : value < schema.minimum) errors.push(`${at(path)}: must be ${exclusive ? ">" : ">="} ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number") {
      const exclusive = schema.exclusiveMaximum === true;
      if (exclusive ? value >= schema.maximum : value > schema.maximum) errors.push(`${at(path)}: must be ${exclusive ? "<" : "<="} ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) errors.push(`${at(path)}: must be > ${schema.exclusiveMinimum}`);
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) errors.push(`${at(path)}: must be < ${schema.exclusiveMaximum}`);
  }

  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema.minLength === "number" && length < schema.minLength) errors.push(`${at(path)}: shorter than ${schema.minLength} characters`);
    if (typeof schema.maxLength === "number" && length > schema.maxLength) errors.push(`${at(path)}: longer than ${schema.maxLength} characters`);
    if (typeof schema.pattern === "string" && !regex(schema.pattern).test(value)) errors.push(`${at(path)}: does not match the pattern ${schema.pattern}`);
    if (typeof schema.format === "string" && FORMATS[schema.format] && !FORMATS[schema.format](value)) errors.push(`${at(path)}: not a valid ${schema.format}`);
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) errors.push(`${at(path)}: fewer than ${schema.minItems} items`);
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) errors.push(`${at(path)}: more than ${schema.maxItems} items`);
    if (Array.isArray(schema.items)) {
      schema.items.forEach((itemSchema, index) => {
        if (index < value.length) errors.push(...checkSchema(itemSchema, value[index], join(path, index)));
      });
    } else if (schema.items !== undefined) {
      value.forEach((item, index) => errors.push(...checkSchema(schema.items, item, join(path, index))));
    }
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${at(path)}: missing required "${key}"`);
    }
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        errors.push(...checkSchema(properties[key], child, join(path, key)));
      } else if (schema.additionalProperties === false) {
        errors.push(`${at(path)}: unknown key "${key}"`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        errors.push(...checkSchema(schema.additionalProperties, child, join(path, key)));
      }
    }
  }

  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((option) => checkSchema(option, value, path).length === 0)) {
    errors.push(`${at(path)}: matches none of the accepted forms`);
  }
  if (Array.isArray(schema.oneOf)) {
    const matching = schema.oneOf.filter((option) => checkSchema(option, value, path).length === 0).length;
    if (matching !== 1) errors.push(`${at(path)}: must match exactly one accepted form (matches ${matching})`);
  }
  return errors;
}

/**
 * Keywords (and `format:<name>` values) in a schema that this check does not
 * handle. Empty means every keyword is either checked or a pure annotation.
 * @returns {string[]} sorted, without repeats
 */
export function unsupportedKeywords(schema) {
  const found = new Set();
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (!VALIDATION_KEYWORDS.has(key) && !ANNOTATION_KEYWORDS.has(key)) found.add(key);
      if (key === "format" && typeof value === "string" && !FORMATS[value]) found.add(`format:${value}`);
      if (key === "properties" && value && typeof value === "object") Object.values(value).forEach(walk);
      else if (["items", "additionalProperties", "anyOf", "oneOf"].includes(key)) walk(value);
    }
  };
  walk(schema);
  return [...found].sort();
}
