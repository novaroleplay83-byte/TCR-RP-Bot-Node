// Collection, text and numeric helpers shared by the feature modules.
import { format as logFormat } from "node:util";
import { parse as parseCsv } from "csv-parse/sync";

export class ValueError extends Error {}
export class KeyError extends Error {}
export const IndexError = RangeError;
export const AttributeError = TypeError;

export function hasValue(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Set || value instanceof Map) return value.size > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return Boolean(value);
}

export function isRecord(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value))
  );
}

export function contains(collection, value) {
  if (collection instanceof Set || collection instanceof Map)
    return collection.has(value);
  if (typeof collection === "string" || Array.isArray(collection))
    return collection.includes(value);
  return Object.hasOwn(collection, value);
}

export function isInstance(value, kind) {
  if (Array.isArray(kind)) return kind.some((type) => isInstance(value, type));
  if (kind === String) return typeof value === "string";
  if (kind === integer)
    return (
      typeof value === "bigint" ||
      Number.isInteger(value) ||
      typeof value === "boolean"
    );
  if (kind === Boolean) return typeof value === "boolean";
  if (kind === Array) return Array.isArray(value);
  if (kind === Object) return isRecord(value);
  if (typeof kind?.matches === "function") return kind.matches(value);
  return typeof kind === "function" && value instanceof kind;
}

export function getValue(collection, key, fallback = null) {
  if (collection instanceof Map)
    return collection.has(key) ? collection.get(key) : fallback;
  if (!isRecord(collection) && typeof collection?.get === "function")
    return collection.get(key, fallback);
  return collection && Object.hasOwn(collection, key)
    ? collection[key]
    : fallback;
}

export function setDefault(collection, key, fallback) {
  if (!Object.hasOwn(collection, key))
    Object.defineProperty(collection, key, {
      value: fallback,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  return collection[key];
}

export function removeKey(collection, key, fallback = null) {
  const value = getValue(collection, key, fallback);
  delete collection[key];
  return value;
}

export function iterable(value) {
  if (isRecord(value)) return Object.keys(value);
  return value;
}

export function count(value) {
  if (typeof value === "string") return [...value].length;
  return value.length ?? value.size ?? Object.keys(value).length;
}

export function getIndex(value, index) {
  if (
    typeof index === "number" &&
    index < 0 &&
    (Array.isArray(value) || typeof value === "string")
  ) {
    return value.at(index);
  }
  return value[index];
}

export function slice(value, start = 0, end) {
  return typeof value === "string"
    ? [...value].slice(start, end).join("")
    : value.slice(start, end);
}

export function equal(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right)) return left === right;
  return (
    left.length === right.length &&
    left.every((value, index) => equal(value, right[index]))
  );
}

export function toNumber(value) {
  return typeof value === "bigint" &&
    value >= BigInt(Number.MIN_SAFE_INTEGER) &&
    value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value;
}

export function integer(value, radix = 10) {
  if (typeof value === "bigint") return toNumber(value);
  if (typeof value === "number" && Number.isFinite(value))
    return Math.trunc(value);
  if (typeof value === "boolean") return Number(value);
  if (typeof value !== "string")
    throw new TypeError("Expected an integer or a numeric string");
  const string = value.trim();
  const unsigned = string.replace(/^[+-]/, "");
  if (radix === 16 && /^(?:0x)?[0-9a-f]+$/i.test(unsigned)) {
    const n = BigInt("0x" + unsigned.replace(/^0x/i, ""));
    return toNumber(string.startsWith("-") ? -n : n);
  }
  if (radix === 10 && /^[+-]?\d+$/.test(string))
    return toNumber(BigInt(string));
  throw new ValueError("Invalid whole number");
}

export function asText(value) {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (value instanceof Error) return value.message;
  if (Array.isArray(value)) return "[" + value.map(asText).join(", ") + "]";
  if (value instanceof Set)
    return "{" + [...value].map(asText).join(", ") + "}";
  if (isRecord(value)) return encodeJSON(value);
  return String(value);
}

export function* range(start, end, step = 1) {
  if (end === undefined) [start, end] = [0, start];
  for (let index = start; index < end; index += step) yield index;
}

export function* enumerate(values, start = 0) {
  for (const value of iterable(values)) yield [start++, value];
}

export function* zip(left, right) {
  const iterator = right[Symbol.iterator]();
  for (const value of left) {
    const entry = iterator.next();
    if (entry.done) return;
    yield [value, entry.value];
  }
}

export function sorted(values) {
  return [...iterable(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function largest(...values) {
  if (values.length === 1) return Math.max(...iterable(values[0]));
  if (isRecord(values.at(-1)) && Object.hasOwn(values.at(-1), "default")) {
    const entries = [...iterable(values[0])];
    return entries.length
      ? Math.max(...entries.map(Number))
      : values.at(-1).default;
  }
  return Math.max(...values);
}

export function repeatOrMultiply(left, right) {
  if (typeof left === "string") return left.repeat(Math.max(0, right));
  if (typeof right === "string") return right.repeat(Math.max(0, left));
  return left * right;
}

export function round(value) {
  const whole = Math.floor(value);
  return value - whole === 0.5 && whole % 2 === 0 ? whole : Math.round(value);
}

export function splitLimited(value, separator, limit) {
  if (!separator && limit === undefined)
    return value.trim() ? value.trim().split(/\s+/) : [];
  if (limit === undefined || limit < 0) return value.split(separator);
  const chunks = value.split(separator);
  return [...chunks.slice(0, limit), chunks.slice(limit).join(separator)];
}

export function partition(value, separator) {
  const offset = value.indexOf(separator);
  return offset < 0
    ? [value, "", ""]
    : [
        value.slice(0, offset),
        separator,
        value.slice(offset + separator.length),
      ];
}

export function formatText(template, values, keepUnknown = false) {
  const result = template.replace(
    /\{\{|\}\}|\{([^{}]*)\}|[{}]/g,
    (token, field) => {
      if (token === "{{" || token === "}}") return token[0];
      if (field === undefined) throw new ValueError("Unmatched brace");
      const [key, spec = ""] = field.split(":", 2);
      if (!Object.hasOwn(values, key)) {
        if (keepUnknown) return token;
        throw new KeyError(key);
      }
      return spec ? formatValue(values[key], spec) : asText(values[key]);
    },
  );
  return result;
}

export function formatValue(value, spec = "", conversion = "") {
  if (conversion === "r")
    return typeof value === "string" ? JSON.stringify(value) : asText(value);
  if (!spec) return asText(value);
  if (spec === "+") return value >= 0 ? "+" + String(value) : String(value);
  if (spec === ",") return value.toLocaleString("en-US");
  if (/^\.\d+f$/.test(spec))
    return Number(value).toFixed(Number(spec.slice(1, -1)));
  if (/^0\d+d$/.test(spec))
    return String(value).padStart(Number(spec.slice(1, -1)), "0");
  if (/^0?\d+[xX]$/.test(spec)) {
    const hex = value.toString(16).padStart(Number(spec.slice(0, -1)), "0");
    return spec.endsWith("X") ? hex.toUpperCase() : hex;
  }
  throw new ValueError("Unsupported number format: " + spec);
}

export function parseJSON(source) {
  return JSON.parse(source, (_key, value, context) =>
    typeof value === "number" &&
    Number.isInteger(value) &&
    !Number.isSafeInteger(value) &&
    /^-?\d+$/.test(context.source)
      ? BigInt(context.source)
      : value,
  );
}

export function encodeJSON(value, { indent } = {}) {
  return JSON.stringify(
    value,
    (_key, item) =>
      typeof item === "bigint" ? JSON.rawJSON(item.toString()) : item,
    indent,
  );
}

export function csvRow(line, delimiter) {
  return parseCsv(line, { delimiter, relax_quotes: true })[0] ?? [];
}

export function matchStart(pattern, text) {
  const match = (
    pattern instanceof RegExp ? pattern : new RegExp(pattern)
  ).exec(text);
  return match?.index === 0 ? match : null;
}

export function replacePattern(pattern, replacement, text) {
  return text.replace(
    new RegExp(pattern, "g"),
    typeof replacement === "function"
      ? (...args) => replacement(args)
      : () => replacement,
  );
}

export function getLogger(name) {
  return {
    info: (...args) => console.info(name, logFormat(...args)),
    warning: (...args) => console.warn(name, logFormat(...args)),
    error: (...args) => console.error(name, logFormat(...args)),
    exception: (error, ...args) =>
      console.error(name, logFormat(...args), error),
  };
}

export const now = () => Date.now() / 1000;
