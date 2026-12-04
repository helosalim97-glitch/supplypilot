import type { EvidenceItem, ExplanationSubject } from './evidence';

export const MAX_POINTS = 8;
export const MAX_POINT_LENGTH = 400;
export const MAX_CITATIONS_PER_POINT = 6;

export interface ExplanationPoint {
  text: string;
  evidence: string[];
}

/** Why a model reply was refused; stable codes, never the reply itself. */
export const OUTPUT_ISSUE_CODES = [
  'invalid_json',
  'invalid_shape',
  'missing_citation',
  'unknown_evidence',
  'unsupported_number',
  'too_long',
] as const;

export type OutputIssueCode = (typeof OUTPUT_ISSUE_CODES)[number];

export interface OutputIssue {
  code: OutputIssueCode;
  /** `points[2].evidence[0]`, `points[1].text`, or `$` for the whole reply. */
  path: string;
}

export type OutputCheck =
  | { ok: true; points: ExplanationPoint[] }
  | { ok: false; issues: OutputIssue[] };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Numbers as written in prose: `1,250`, `4.5`, `-3`, `95%`. */
const NUMBER_PATTERN = /(?<![\p{L}\p{N}_.])-?\d{1,3}(?:,\d{3})+(?:\.\d+)?%?|(?<![\p{L}\p{N}_.])-?\d+(?:\.\d+)?%?/gu;

/** True when `written` (as it appears in the text) is `value`, rounded to the decimals written. */
export function numberMatches(written: string, value: number): boolean {
  const percent = written.endsWith('%');
  const plain = written.replace(/,/g, '').replace(/%$/, '');
  const stated = Number(plain);
  if (!Number.isFinite(stated)) return false;
  const decimals = plain.includes('.') ? plain.split('.')[1].length : 0;
  const candidates = percent ? [value * 100] : [value];
  return candidates.some((v) => Number(v.toFixed(decimals)) === stated);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Removes the subject names (which may contain digits, e.g. `SKU-1001`) before
 * numbers are read. Only whole names count (not inside a longer word or
 * number), and names without a letter are never removed: a SKU called `9`
 * must not hide the `9` in "order 99".
 */
function withoutSubjectNames(text: string, subject: ExplanationSubject): string {
  let out = text;
  const names = [...new Set([subject.skuCode, subject.skuName, subject.warehouseCode, subject.supplierCode])]
    .filter((name) => /\p{L}/u.test(name))
    .sort((a, b) => b.length - a.length);
  for (const name of names) {
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'gu'), ' ');
  }
  return out;
}

/**
 * Checks a model reply before anything is stored or shown:
 *
 * - it is JSON of exactly `{ points: [{ text, evidence }] }` within the limits;
 * - every point cites 1–6 evidence ids, all of which exist in this request's
 *   evidence (so an id from another proposal or organization is refused);
 * - every number in a point equals the value of an evidence item the point
 *   cites, rounded to the decimals written (ratios may be percentages).
 *
 * - the reply is at most `maxLength` characters.
 *
 * All issues are reported, in reply order.
 */
export function checkExplanationOutput(
  raw: string,
  evidence: EvidenceItem[],
  subject: ExplanationSubject,
  maxLength = 16_000,
): OutputCheck {
  if (raw.length > maxLength) return { ok: false, issues: [{ code: 'too_long', path: '$' }] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, issues: [{ code: 'invalid_json', path: '$' }] };
  }
  if (!isObject(parsed) || Object.keys(parsed).some((k) => k !== 'points') || !Array.isArray(parsed.points)) {
    return { ok: false, issues: [{ code: 'invalid_shape', path: '$' }] };
  }
  const rawPoints = parsed.points;
  if (rawPoints.length < 1 || rawPoints.length > MAX_POINTS) {
    return { ok: false, issues: [{ code: 'invalid_shape', path: 'points' }] };
  }

  const byId = new Map(evidence.map((item) => [item.id, item]));
  const issues: OutputIssue[] = [];
  const points: ExplanationPoint[] = [];
  rawPoints.forEach((point: unknown, i: number) => {
    const at = `points[${i}]`;
    if (
      !isObject(point) ||
      Object.keys(point).some((k) => k !== 'text' && k !== 'evidence') ||
      typeof point.text !== 'string' ||
      !Array.isArray(point.evidence) ||
      !point.evidence.every((id) => typeof id === 'string')
    ) {
      issues.push({ code: 'invalid_shape', path: at });
      return;
    }
    const text = point.text.trim();
    if (text.length === 0 || Array.from(text).length > MAX_POINT_LENGTH) {
      issues.push({ code: 'invalid_shape', path: `${at}.text` });
      return;
    }
    const ids = [...new Set(point.evidence as string[])];
    if (ids.length === 0) {
      issues.push({ code: 'missing_citation', path: `${at}.evidence` });
      return;
    }
    if (ids.length > MAX_CITATIONS_PER_POINT) {
      issues.push({ code: 'invalid_shape', path: `${at}.evidence` });
      return;
    }
    const cited: EvidenceItem[] = [];
    ids.forEach((id, j) => {
      const item = byId.get(id);
      if (item) cited.push(item);
      else issues.push({ code: 'unknown_evidence', path: `${at}.evidence[${j}]` });
    });
    if (cited.length !== ids.length) return;

    const numbers = withoutSubjectNames(text, subject).match(NUMBER_PATTERN) ?? [];
    const citedValues = cited.map((c) => c.value).filter((v): v is number => typeof v === 'number');
    if (numbers.some((written) => !citedValues.some((v) => numberMatches(written, v)))) {
      issues.push({ code: 'unsupported_number', path: `${at}.text` });
      return;
    }
    points.push({ text, evidence: ids });
  });

  return issues.length > 0 ? { ok: false, issues } : { ok: true, points };
}
