import crypto from 'node:crypto';

const RFC3339_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/u;
const PUBLIC_ERROR_CATEGORIES = new Set([
  'validation',
  'authentication',
  'authorization',
  'conflict',
  'capacity',
  'provider',
  'channel',
  'storage',
  'internal',
]);
const PUBLIC_SIDE_EFFECT_STATUSES = new Set(['none', 'known', 'unknown']);
export const DELIVERY_MAPPING_FIELDS = Object.freeze([
  'mapping_id',
  'conversation_id',
  'turn_id',
  'lineage_id',
  'binding_state',
  'mapping_version',
  'reason',
]);

export function isWellFormedUnicode(value) {
  if (typeof value !== 'string') return false;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

export function requireOpaqueString(fieldName, value) {
  if (
    typeof value !== 'string'
    || value.length === 0
    || /[\u0000-\u001f\u007f]/u.test(value)
    || !isWellFormedUnicode(value)
  ) {
    throw new TypeError(`${fieldName} must be a non-empty opaque string`);
  }
  return value;
}

export function requireSupportedMajorOneVersion(fieldName, value) {
  const match = typeof value === 'string' ? /^1\.(0|[1-9]\d*)$/u.exec(value) : null;
  if (!match || !Number.isSafeInteger(Number(match[1]))) {
    throw new TypeError(`${fieldName} is unsupported`);
  }
  return value;
}

export function constantTimeTextEqual(left, right) {
  const leftDigest = crypto.createHash('sha256').update(String(left), 'utf8').digest();
  const rightDigest = crypto.createHash('sha256').update(String(right), 'utf8').digest();
  return crypto.timingSafeEqual(leftDigest, rightDigest);
}

export function canonicalizeJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalizeJson(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function pickFields(value, fields) {
  return Object.fromEntries(fields.map((fieldName) => [
    fieldName,
    Object.hasOwn(value, fieldName) ? value[fieldName] : null,
  ]));
}

export function deepFreeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  return Object.freeze(value);
}

export function toRfc3339(fieldName, value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/u.test(value)) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }
  const numeric = typeof value === 'string' && /^\d+$/u.test(value)
    ? Number(value)
    : value;
  if (typeof numeric !== 'number' || !Number.isFinite(numeric)) {
    throw new TypeError(`${fieldName} must be a platform timestamp`);
  }
  const milliseconds = numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(`${fieldName} must be a platform timestamp`);
  }
  return date.toISOString();
}

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year, month) {
  const days = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return days[month - 1] ?? 0;
}

export function isValidRfc3339Timestamp(value) {
  const match = typeof value === 'string' ? RFC3339_PATTERN.exec(value) : null;
  if (!match) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, zone] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const zoneHour = zone === 'Z' ? 0 : Number(zone.slice(1, 3));
  const zoneMinute = zone === 'Z' ? 0 : Number(zone.slice(4, 6));
  return month >= 1 && month <= 12
    && day >= 1 && day <= daysInMonth(year, month)
    && hour <= 23
    && minute <= 59
    && second <= 60
    && zoneHour <= 23
    && zoneMinute <= 59;
}

export function validatePublicContractError(error, { fieldName = 'error' } = {}) {
  if (!error || typeof error !== 'object' || Array.isArray(error)) {
    throw new TypeError(`${fieldName} must be an object`);
  }
  for (const requiredField of [
    'code',
    'category',
    'retryable',
    'side_effect_status',
    'user_message',
    'occurred_at',
  ]) {
    if (!Object.hasOwn(error, requiredField)) {
      throw new TypeError(`${fieldName}.${requiredField} is required`);
    }
  }
  if (typeof error.code !== 'string' || !/^[a-z][a-z0-9_]*$/u.test(error.code)) {
    throw new TypeError(`${fieldName}.code is invalid`);
  }
  if (!PUBLIC_ERROR_CATEGORIES.has(error.category)) {
    throw new TypeError(`${fieldName}.category is unsupported`);
  }
  if (typeof error.retryable !== 'boolean') {
    throw new TypeError(`${fieldName}.retryable must be a boolean`);
  }
  if (!PUBLIC_SIDE_EFFECT_STATUSES.has(error.side_effect_status)) {
    throw new TypeError(`${fieldName}.side_effect_status is unsupported`);
  }
  if (
    typeof error.user_message !== 'string'
    || error.user_message.trim().length === 0
    || !isWellFormedUnicode(error.user_message)
  ) {
    throw new TypeError(`${fieldName}.user_message is invalid`);
  }
  if (
    error.detail_ref !== undefined
    && (
      typeof error.detail_ref !== 'string'
      || error.detail_ref.length === 0
      || !isWellFormedUnicode(error.detail_ref)
    )
  ) {
    throw new TypeError(`${fieldName}.detail_ref is invalid`);
  }
  if (!isValidRfc3339Timestamp(error.occurred_at)) {
    throw new TypeError(`${fieldName}.occurred_at must be an RFC 3339 timestamp`);
  }
  return error;
}
