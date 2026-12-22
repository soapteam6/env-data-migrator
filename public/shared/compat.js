// Column compatibility rules and value converters.
// Shared by the browser (instant feedback while mapping) and the server (the migration engine).

const TEXT = new Set(['string', 'memo', 'entityname']);
const NUM = new Set(['int', 'bigint', 'decimal', 'double', 'money']);
const INT = new Set(['int', 'bigint']);
const CHOICE = new Set(['choice', 'state', 'status', 'bool']);
const LOOKUP = new Set(['lookup', 'owner', 'customer']);
const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const NUMERIC = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;

export const UNSUPPORTED = {
  file: 'File columns are not supported; move files separately.',
  partylist: 'Activity party lists (To, From, Attendees…) are not supported.',
  virtual: 'Virtual columns hold no data of their own.',
  managed: 'Managed property columns cannot be migrated.',
  other: 'This column type is not supported.',
};

export const isText = t => TEXT.has(t);
export const isNumber = t => NUM.has(t);
export const isChoice = t => CHOICE.has(t);
export const isLookup = t => LOOKUP.has(t);

const TYPE_NAMES = {
  string: 'Text', memo: 'Multiline text', entityname: 'Table name', int: 'Whole number', bigint: 'Big integer',
  decimal: 'Decimal', double: 'Float', money: 'Currency', bool: 'Yes/No', datetime: 'Date and time',
  choice: 'Choice', multichoice: 'Choices', state: 'Status', status: 'Status reason', lookup: 'Lookup',
  owner: 'Owner', customer: 'Customer', uniqueid: 'Unique ID', image: 'Image', file: 'File',
  partylist: 'Party list', virtual: 'Virtual', managed: 'Managed property', other: 'Other',
};

export function describeType(c) {
  let t = TYPE_NAMES[c.type] ?? c.type;
  if (c.type === 'datetime' && (c.dateBehavior === 'DateOnly' || c.dateFormat === 'DateOnly')) t = 'Date only';
  if (isText(c.type) && c.maxLength) t += ` · ${c.maxLength}`;
  if (isLookup(c.type) && c.targets?.length) t += ` → ${c.targets.slice(0, 3).join(', ')}${c.targets.length > 3 ? '…' : ''}`;
  if (c.sourceType === 1) t += ' · calculated';
  if (c.sourceType === 2) t += ' · rollup';
  return t;
}

/** Can this source column be read and offered for mapping? */
export function isSourceMappable(c) {
  return c.read !== false && (!c.attributeOf || c.type === 'image') && !UNSUPPORTED[c.type];
}

/** Why a destination column can't be written, or null if it can. */
export function destBlockReason(c) {
  if (UNSUPPORTED[c.type]) return UNSUPPORTED[c.type];
  if (c.attributeOf && c.type !== 'image') return `Derived from ${c.attributeOf}; map that column instead.`;
  if (c.isPrimaryId) return 'The row ID is controlled by the write mode, not by a mapping.';
  if (c.sourceType === 1) return 'Calculated column; the destination works it out itself.';
  if (c.sourceType === 2) return 'Rollup column; the destination works it out itself.';
  if (!c.create && !c.update) return 'Read-only in the destination.';
  return null;
}
export const isDestWritable = c => !destBlockReason(c);

/** Default source-choice → destination-choice map: same label wins, then same value. */
export function suggestOptionMap(srcOpts = [], dstOpts = []) {
  const norm = s => String(s ?? '').trim().toLowerCase();
  const map = {};
  for (const s of srcOpts) {
    const hit = dstOpts.find(d => norm(d.label) === norm(s.label)) ?? dstOpts.find(d => d.value === s.value);
    map[s.value] = hit ? hit.value : null;
  }
  return map;
}

export function effectiveOptionMap(src, dst, opts = {}) {
  return { ...suggestOptionMap(src.options, dst.options), ...(opts.optionMap ?? {}) };
}

const POLICY_TEXT = {
  adjust: v => v,
  null: () => 'left blank',
  skip: () => 'cause the row to be skipped',
};
const policyText = (opts, adjusted) => (POLICY_TEXT[opts?.onBad ?? 'adjust'] ?? POLICY_TEXT.adjust)(adjusted);

/**
 * Schema-level check of one mapping.
 * ctx.tableMap: { sourceTable: destTable } for tables that are part of the plan.
 * Returns { level: 'ok'|'info'|'warn'|'block', notes: [{level, text}] }.
 */
export function analyze(src, dst, opts = {}, ctx = {}) {
  const notes = [];
  const add = (level, text) => notes.push({ level, text });
  const s = src.type, d = dst.type;

  const blocked = destBlockReason(dst);
  if (blocked) add('block', blocked);
  if (UNSUPPORTED[s]) add('block', UNSUPPORTED[s]);
  if (notes.length) return finish(notes);

  // Status columns are applied in their own step, so the create/update flags do not matter for them.
  if (d === 'state' || d === 'status') { /* handled below */ }
  else if (!dst.update) add('info', 'Only set when a row is created; existing rows keep their value.');
  else if (!dst.create) add('warn', 'Cannot be set when a row is created; only applies to rows that already exist.');

  if (isText(d)) {
    if (s === 'image') add('block', 'An image cannot be stored in a text column.');
    else {
      if (isLookup(s)) add('warn', 'Stores the related row’s name as text, not a link.');
      else if (isChoice(s) || s === 'multichoice') add('info', 'Stores the choice label as text.');
      // IDs, numbers and dates have a known, short text form; names and labels do not.
      const srcMax = isText(s) ? src.maxLength : s === 'uniqueid' ? 36 : isNumber(s) || s === 'datetime' ? 40 : null;
      if (dst.maxLength && (!srcMax || srcMax > dst.maxLength)) {
        add('warn', `Destination holds ${dst.maxLength} characters${srcMax && isText(s) ? `, source allows ${srcMax}` : ''}. Longer values are ${policyText(opts, 'truncated')}.`);
      }
    }
  } else if (isNumber(d)) {
    if (isNumber(s)) {
      if (INT.has(d) && !INT.has(s)) add('warn', `Decimals are ${policyText(opts, 'rounded to whole numbers')}.`);
      else if (!INT.has(d) && !INT.has(s) && src.precision != null && dst.precision != null && src.precision > dst.precision) {
        add('warn', `Destination keeps ${dst.precision} decimal places, source has ${src.precision}; values are rounded.`);
      }
      if ((dst.min != null && (src.min == null || src.min < dst.min)) || (dst.max != null && (src.max == null || src.max > dst.max))) {
        add('warn', `Destination accepts ${fmtNum(dst.min)} to ${fmtNum(dst.max)}; values outside that are ${policyText(opts, 'left blank')}.`);
      }
      if (s === 'money' && d !== 'money') add('info', 'The currency is not carried over, only the amount.');
      if (d === 'money' && s !== 'money') add('info', 'Uses the row’s currency; map the currency lookup too if rows use more than one.');
    } else if (isText(s)) add('warn', `Text is read as a number; values that are not numeric are ${policyText(opts, 'left blank')}.`);
    else if (s === 'bool') add('info', 'Yes becomes 1, No becomes 0.');
    else if (isChoice(s)) add('warn', 'Stores the numeric choice value, not the label.');
    else add('block', `${TYPE_NAMES[s]} cannot be converted to a number.`);
  } else if (isChoice(d) || d === 'multichoice') {
    if (s === 'multichoice' && d !== 'multichoice') add('block', 'A multi-select column cannot go into a single choice.');
    else if (isChoice(s) || s === 'multichoice') {
      const map = effectiveOptionMap(src, dst, opts);
      const missing = (src.options ?? []).filter(o => map[o.value] == null);
      if (missing.length) {
        const names = missing.slice(0, 4).map(o => `“${o.label}”`).join(', ') + (missing.length > 4 ? ` and ${missing.length - 4} more` : '');
        add('warn', `${missing.length} source choice${missing.length > 1 ? 's have' : ' has'} no match (${names}). Those values are ${policyText(opts, 'left blank')}. Set matches under Options.`);
      }
    } else if (isText(s)) add('warn', `Matched on the choice label; text with no matching choice is ${policyText(opts, 'left blank')}.`);
    else if (INT.has(s)) add('warn', `Used as the numeric choice value; numbers with no matching choice are ${policyText(opts, 'left blank')}.`);
    else add('block', `${TYPE_NAMES[s]} cannot be converted to a choice.`);
    if (d === 'state' || d === 'status') add('info', 'Inactive rows are created first, then switched to their status in a second step. Tables with special closing rules (cases, opportunities, quotes) may refuse.');
  } else if (d === 'datetime') {
    if (s === 'datetime') {
      const so = src.dateBehavior === 'DateOnly', dO = dst.dateBehavior === 'DateOnly';
      if (!so && dO) add('warn', 'The time of day is dropped. The date is taken in UTC, so it can be a day off from what users saw in their own time zone.');
      else if (so && !dO) add('info', 'Dates get a time of midnight UTC, so they can show as the previous day for users west of UTC.');
      else if ((src.dateBehavior ?? 'UserLocal') !== (dst.dateBehavior ?? 'UserLocal')) add('warn', `Time zone handling differs (${src.dateBehavior} → ${dst.dateBehavior}); displayed times may shift.`);
    } else if (isText(s)) add('warn', `Text is read as a date; values that are not dates are ${policyText(opts, 'left blank')}.`);
    else add('block', `${TYPE_NAMES[s]} cannot be converted to a date.`);
  } else if (isLookup(d)) {
    if (!isLookup(s)) add('block', 'Only a lookup column can be mapped to a lookup.');
    else {
      const tm = ctx.tableMap ?? {};
      const dstTargets = new Set(dst.targets ?? []);
      const srcTargets = src.targets ?? [];
      const lost = srcTargets.filter(t => !dstTargets.has(tm[t] ?? t));
      if (srcTargets.length && lost.length === srcTargets.length) add('block', `These lookups point at different tables (${srcTargets.join(', ')} vs ${[...dstTargets].join(', ')}). Add a table mapping between them first if they hold the same rows.`);
      else if (lost.length) add('warn', `Rows pointing at ${lost.join(', ')} have nowhere to go in the destination and are ${policyText(opts, 'left blank')}.`);
      if (srcTargets.includes('systemuser')) add('info', 'Users are matched by sign-in name. A user missing from the destination is left blank, which makes you the owner for owner columns.');
      else add('info', 'Related rows are found by ID first, then by name. Rows migrated in the same run are linked automatically.');
    }
  } else if (d === 'uniqueid') {
    if (s === 'uniqueid') { /* fine */ }
    else if (isText(s)) add('warn', `Text must be a GUID; other values are ${policyText(opts, 'left blank')}.`);
    else add('block', `${TYPE_NAMES[s]} cannot be converted to a unique ID.`);
  } else if (d === 'image') {
    if (s !== 'image') add('block', 'Only an image column can be mapped to an image.');
  }
  return finish(notes);
}

function fmtNum(n) {
  return n == null ? 'any' : Math.abs(n) >= 1e9 ? n.toExponential(2) : String(n);
}

const RANK = { ok: 0, info: 1, warn: 2, block: 3 };
function finish(notes) {
  let level = 'ok';
  for (const n of notes) if (RANK[n.level] > RANK[level]) level = n.level;
  return { level, notes };
}

/** Best destination column for a source column, or null. */
export function suggestDest(src, dstCols, ctx = {}) {
  const tryName = name => {
    const d = dstCols.get ? dstCols.get(name) : dstCols[name];
    return d && analyze(src, d, {}, ctx).level !== 'block' ? d.name : null;
  };
  if (src.isPrimaryId) return null;
  return tryName(src.name) ?? (src.name === 'createdon' ? tryName('overriddencreatedon') : null);
}

const labelOf = (col, value) => col.options?.find(o => o.value === value)?.label;

/**
 * Build a per-value converter for a non-lookup destination.
 * The returned function takes (rawValue, formattedValue) and returns
 * { value } or { value: null, issue: { kind, msg }, adjusted? }.
 * `adjusted` is present when the value can be made to fit (truncated, rounded…).
 */
export function makeConverter(src, dst, opts = {}) {
  const s = src.type, d = dst.type;
  const ok = value => ({ value });
  const bad = (kind, msg, ...adjusted) => adjusted.length ? { value: null, issue: { kind, msg }, adjusted: adjusted[0] } : { value: null, issue: { kind, msg } };

  if (isText(d)) {
    const max = dst.maxLength;
    return (raw, fmt) => {
      if (raw == null) return ok(null);
      let t;
      if (isLookup(s)) t = fmt ?? String(raw);
      else if (isChoice(s)) t = fmt ?? labelOf(src, s === 'bool' ? Number(raw) : raw) ?? String(raw);
      else if (s === 'multichoice') t = fmt ?? String(raw);
      else t = String(raw);
      if (max && t.length > max) return bad('too-long', `${t.length} characters, limit is ${max}`, t.slice(0, max));
      return ok(t);
    };
  }

  if (isNumber(d)) {
    return raw => {
      if (raw == null || raw === '') return ok(null);
      let n;
      if (typeof raw === 'number') n = raw;
      else if (typeof raw === 'boolean') n = raw ? 1 : 0;
      else {
        const t = String(raw).trim().replace(/,/g, '');
        if (!NUMERIC.test(t)) return bad('not-a-number', `“${clip(raw)}” is not a number`);
        n = Number(t);
      }
      if (!Number.isFinite(n)) return bad('not-a-number', `“${clip(raw)}” is not a number`);
      if ((dst.min != null && n < dst.min) || (dst.max != null && n > dst.max)) {
        return bad('out-of-range', `${n} is outside ${fmtNum(dst.min)} to ${fmtNum(dst.max)}`);
      }
      if (INT.has(d) && !Number.isInteger(n)) return bad('rounded', `${n} is not a whole number`, Math.round(n));
      return ok(n);
    };
  }

  if (isChoice(d)) {
    const dOpts = dst.options ?? [];
    const out = v => (d === 'bool' ? v === 1 || v === true : v);
    const byLabel = new Map(dOpts.map(o => [String(o.label).trim().toLowerCase(), o.value]));
    const values = new Set(dOpts.map(o => o.value));
    if (isChoice(s)) {
      const map = effectiveOptionMap(src, dst, opts);
      return (raw, fmt) => {
        if (raw == null) return ok(null);
        const key = typeof raw === 'boolean' ? (raw ? 1 : 0) : raw;
        const m = map[key];
        if (m == null) return bad('unmapped-choice', `“${fmt ?? labelOf(src, key) ?? key}” (${key}) has no destination choice`);
        return ok(out(Number(m)));
      };
    }
    return raw => {
      if (raw == null || raw === '') return ok(null);
      const t = String(raw).trim().toLowerCase();
      if (d === 'bool' && /^(true|yes|y|1)$/.test(t)) return ok(true);
      if (d === 'bool' && /^(false|no|n|0)$/.test(t)) return ok(false);
      if (byLabel.has(t)) return ok(out(byLabel.get(t)));
      if (NUMERIC.test(t) && values.has(Number(t))) return ok(out(Number(t)));
      return bad('unmapped-choice', `“${clip(raw)}” has no destination choice`);
    };
  }

  if (d === 'multichoice') {
    const map = isChoice(s) || s === 'multichoice' ? effectiveOptionMap(src, dst, opts) : null;
    const values = new Set((dst.options ?? []).map(o => o.value));
    return raw => {
      if (raw == null || raw === '') return ok(null);
      const parts = String(typeof raw === 'boolean' ? Number(raw) : raw).split(',').map(p => p.trim()).filter(Boolean);
      const kept = [], lost = [];
      for (const p of parts) {
        const m = map ? map[p] : values.has(Number(p)) ? Number(p) : null;
        (m == null ? lost : kept).push(m == null ? p : m);
      }
      const value = kept.length ? [...new Set(kept)].join(',') : null;
      if (lost.length) return bad('unmapped-choice', `no destination choice for ${lost.join(', ')}`, value);
      return ok(value);
    };
  }

  if (d === 'datetime') {
    const dateOnly = dst.dateBehavior === 'DateOnly';
    return raw => {
      if (raw == null || raw === '') return ok(null);
      let str = String(raw);
      if (s !== 'datetime') {
        const t = Date.parse(str);
        if (Number.isNaN(t)) return bad('not-a-date', `“${clip(raw)}” is not a date`);
        str = new Date(t).toISOString();
      }
      const v = dateOnly ? str.slice(0, 10) : /^\d{4}-\d{2}-\d{2}$/.test(str) ? `${str}T00:00:00Z` : str;
      if (Number(v.slice(0, 4)) < 1753) return bad('out-of-range', `${v.slice(0, 10)} is before 1753, the earliest date Dataverse stores`);
      return ok(v);
    };
  }

  if (d === 'uniqueid') {
    return raw => {
      if (raw == null || raw === '') return ok(null);
      return GUID.test(String(raw).trim()) ? ok(String(raw).trim()) : bad('not-a-guid', `“${clip(raw)}” is not a GUID`);
    };
  }

  return raw => ok(raw ?? null);
}

function clip(v) {
  const t = String(v);
  return t.length > 40 ? `${t.slice(0, 40)}…` : t;
}
