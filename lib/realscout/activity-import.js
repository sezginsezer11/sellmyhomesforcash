import Papa from 'papaparse';

// RealScout's contacts screen shows Email Receives, Email Opens, Email Clicks,
// Homes Viewed, Homes Interested, Home Value Alert Views and Market Activity
// Alert Views, scoped by its own Activity Timeframe selector. Its API sends
// none of them, so they come in the way RealScout will give them up: exported
// from that screen and uploaded here.
//
// Nothing below names those columns. Whatever numeric columns the export
// carries are taken, and the admin builds its filters from them -- so a column
// RealScout renames, or one Sez adds to the export himself, needs no change
// here.

const slug = (h) => String(h || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
const normHeader = (h) => String(h || '').trim().toLowerCase();

// A count, as a spreadsheet may have mangled it: "1,234" and "12.0" are both
// whole numbers; "12.5", "abc" and "" are not counts.
export function toCount(v) {
  const s = String(v ?? '').trim().replace(/,/g, '');
  if (!s) return null;
  if (!/^-?\d+(\.0+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n) : null;
}

// scout_score already has a column of its own; importing it again under a
// window would put two different numbers for the same thing on one screen.
// Dropped at parse time as well as at merge time, so what the upload preview
// lists is exactly what will be stored.
const NOT_A_METRIC = new Set(['scout_score', 'score', 'scout_score_change']);

const EMAIL_HEADERS = new Set(['email', 'email address', 'primary email', 'e-mail']);
const ID_HEADERS = new Set(['id', 'contact id', 'realscout id', 'unique identifier']);

export function parseActivityCsv(text) {
  const parsed = Papa.parse(String(text || ''), { skipEmptyLines: true });
  const all = parsed.data || [];
  const problems = [];
  if (!all.length) return { rows: [], countColumns: [], totalDataRows: 0, problems: ['The file is empty.'] };

  // The header row is the first one in the first five that holds an email or
  // id column -- an export that has been through a spreadsheet often grows a
  // title row above the real header.
  let headerIdx = -1;
  for (let i = 0; i < Math.min(all.length, 5); i++) {
    const cells = (all[i] || []).map(normHeader);
    if (cells.some((c) => EMAIL_HEADERS.has(c) || ID_HEADERS.has(c))) { headerIdx = i; break; }
  }
  if (headerIdx === -1) {
    return {
      rows: [], countColumns: [], totalDataRows: 0,
      problems: ['No Email or ID column was found in the first 5 rows, so these rows cannot be matched to your contacts. Export from RealScout with the Email column showing.'],
    };
  }

  const header = all[headerIdx] || [];
  const emailAt = header.findIndex((h) => EMAIL_HEADERS.has(normHeader(h)));
  const idAt = header.findIndex((h) => ID_HEADERS.has(normHeader(h)));
  const body = all.slice(headerIdx + 1).filter((r) => r && r.some((c) => String(c ?? '').trim()));

  // A column is a count when the values in it are whole numbers. Decided from
  // the data rather than the name, so "Homes Viewed" and whatever RealScout
  // calls the next one are both found, and a date or a name column never is.
  const countColumns = [];
  header.forEach((h, i) => {
    const name = String(h || '').trim();
    if (!name || i === emailAt || i === idAt) return;
    let numeric = 0;
    let filled = 0;
    for (const row of body) {
      const v = String(row[i] ?? '').trim();
      if (!v) continue;
      filled += 1;
      if (toCount(v) != null) numeric += 1;
    }
    // Every filled value has to be a whole number, and at least one has to be
    // filled: one stray word is enough to say this is not a count column.
    if (filled > 0 && numeric === filled && !NOT_A_METRIC.has(slug(name))) {
      countColumns.push({ header: name, key: slug(name) });
    }
  });

  if (!countColumns.length) {
    problems.push('No numeric columns were found, so there are no counts to import. Check that the activity columns were showing when the export was made.');
  }

  const rows = [];
  const seen = new Map();
  let noKey = 0;
  for (const cells of body) {
    const email = emailAt >= 0 ? String(cells[emailAt] ?? '').trim().toLowerCase() : '';
    const id = idAt >= 0 ? String(cells[idAt] ?? '').trim() : '';
    if (!email && !id) { noKey += 1; continue; }

    const counts = {};
    for (const col of countColumns) {
      const at = header.findIndex((h) => String(h || '').trim() === col.header);
      const n = toCount(cells[at]);
      if (n != null) counts[col.key] = n;
    }

    const row = { id: id || null, email: email || null, counts };
    const dedupe = id || email;
    const at = seen.get(dedupe);
    if (at == null) { seen.set(dedupe, rows.length); rows.push(row); }
    else rows[at] = row;           // a repeated contact keeps its last line
  }

  if (noKey) problems.push(`${noKey} row(s) had neither an email nor an id and were skipped.`);
  const dupes = body.length - rows.length - noKey;
  if (dupes > 0) problems.push(`${dupes} row(s) repeated a contact already in the file; the last one won.`);

  return { rows, countColumns, totalDataRows: body.length, problems };
}

// The windows the screen offers for an import. RealScout's own Activity
// Timeframe is what is being mirrored, so these are lengths, not dates.
export const IMPORT_WINDOWS = [
  ['30d', 'Last 30 days'],
  ['60d', 'Last 60 days'],
  ['90d', 'Last 90 days'],
  ['180d', 'Last 6 months'],
  ['365d', 'Last year'],
  ['all', 'All time'],
];

// Any number of days, not only the presets: RealScout's Activity Timeframe
// does not restrict itself to round numbers, and an export taken over 300 days
// has to have somewhere to go.
export const isImportWindow = (w) => w === 'all' || /^[1-9]\d{0,3}d$/.test(String(w || ''));

// What goes into the metrics blob for one contact: the file's counts, keyed by
// column and window, merged over whatever is already stored. Importing a 30-day
// export never disturbs the 90-day numbers from an earlier one.
export function mergeCounts(existing, counts, window) {
  const out = { ...(existing || {}) };
  for (const [key, n] of Object.entries(counts || {})) {
    if (NOT_A_METRIC.has(key)) continue;
    out[`${key}_${window}`] = n;
  }
  return out;
}
