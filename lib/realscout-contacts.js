// The extension is spelled out so plain Node can load this module too: the
// bundler does not need it, but the scripts that check these numbers against
// the live data do.
import { mailingRow, isMailable } from './mailing-csv.js';

// Where RealScout has a contact in its own lifecycle.
//
// RealScout stores four values -- NURTURED, UNDESIGNATED, OVERAGE, ARCHIVED --
// and the three offered here cover all of them: anything that is neither
// nurtured nor archived is waiting for a nurture slot, which is what
// undesignated and overage both mean. A value RealScout adds later lands in
// "awaiting" rather than disappearing from every filter.
//
// One copy, imported by the RealScout page and by the Main Database's
// RealScout tab, so the two can never disagree about what "awaiting" means.

export const NURTURE_OPTIONS = [
  ['nurtured', 'Nurtured', 'In a nurture campaign in RealScout'],
  ['awaiting', 'Awaiting nurture', 'Synced but not in a campaign: undesignated, or overage when the plan is full'],
  ['archived', 'Archived', 'Archived in RealScout'],
];

export function nurtureOf(contact) {
  const v = (contact.status || '').toUpperCase();
  if (v === 'NURTURED') return 'nurtured';
  if (v === 'ARCHIVED') return 'archived';
  return 'awaiting';
}

// What the page opens on: the ones actually being nurtured.
export const NURTURE_DEFAULT = ['nurtured'];

export function nurtureCounts(contacts) {
  const n = { nurtured: 0, awaiting: 0, archived: 0 };
  for (const c of contacts) n[nurtureOf(c)] += 1;
  return n;
}

// ---- the mailing address ----
//
// RealScout cannot filter its contacts by home address at all, which is the
// one thing a mail drop is built on. The addresses are here, so the filter is
// here too -- and it has to agree with the export to the letter, so both go
// through the same row builder. "Has a mailing address" means exactly "this
// contact produces a line in the mailing CSV", never an approximation of it.


export function realscoutMailingRow(c) {
  return mailingRow({
    name: [c.first_name, c.last_name].filter(Boolean).join(' '),
    address: c.street,
    city: c.city,
    state: c.state,
    zip: c.zipcode,
  });
}

export const hasMailingAddress = (c) => isMailable(realscoutMailingRow(c));

// ---- activity ----
//
// Two ways to ask "is this lead actually doing anything", because RealScout
// gives us two and they are not the same. last_active_at is a date and covers
// every contact; the counts are counts and cover whatever RealScout chooses to
// send. The screens offer both and let them be combined.

export const ACTIVE_WINDOWS = [
  ['', 'Any time'],
  ['30', 'Last 30 days'],
  ['60', 'Last 60 days'],
  ['90', 'Last 90 days'],
  ['180', 'Last 6 months'],
  ['365', 'Last year'],
  ['never', 'Never active'],
];

export function activeWithin(contact, window) {
  if (!window) return true;
  const at = contact.last_active_at;
  if (window === 'never') return !at;
  if (!at) return false;
  const when = new Date(at).getTime();
  if (!Number.isFinite(when)) return false;
  return when >= Date.now() - Number(window) * 86400000;
}

// Which counts this batch of contacts actually carries. Nothing is hard-coded:
// if RealScout starts sending a new one it appears here on the next sync, and
// if it sends none the screens show no count filters at all rather than a row
// of boxes that can never match anything.
export function metricKeys(contacts) {
  const keys = new Set();
  for (const c of contacts) for (const k of Object.keys(c.metrics || {})) keys.add(k);
  return [...keys].sort();
}

export function metricLabel(key) {
  const words = splitMetricKey(key).base.replace(/\./g, ' ').replace(/_/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// A count is always a count over some window -- "opens" means nothing without
// "in the last 30 days" -- so the window lives in the key: email_opens_30d,
// scout_score_change_7d, email_clicks_all. The screens read it back off the
// key rather than keeping a second list in step with the data, which means a
// window that arrives in an import nobody has written code for still shows up
// as something to filter by.
export function splitMetricKey(key) {
  const m = /^(.+?)_(\d+d|all)$/.exec(key);
  return m ? { base: m[1], window: m[2] } : { base: key, window: null };
}

export const WINDOW_LABELS = {
  '7d': 'Last 7 days', '14d': 'Last 14 days', '30d': 'Last 30 days',
  '60d': 'Last 60 days', '90d': 'Last 90 days', '180d': 'Last 6 months',
  '365d': 'Last year', all: 'All time',
};

export const windowLabel = (w) => WINDOW_LABELS[w] || (w ? `Last ${w.replace('d', ' days')}` : 'Any window');

// Which windows these contacts actually carry counts for, shortest first, with
// "all time" last because it is not a length.
export function metricWindows(contacts) {
  const found = new Set();
  for (const c of contacts) {
    for (const k of Object.keys(c.metrics || {})) {
      const { window } = splitMetricKey(k);
      if (window) found.add(window);
    }
  }
  return [...found].sort((a, b) => {
    if (a === 'all') return 1;
    if (b === 'all') return -1;
    return parseInt(a, 10) - parseInt(b, 10);
  });
}

// The counts available in one window, as full keys, so the screen can show a
// box per count and still write the right key into the filter.
export function metricsInWindow(contacts, window) {
  const keys = new Set();
  for (const c of contacts) {
    for (const k of Object.keys(c.metrics || {})) {
      if (splitMetricKey(k).window === window) keys.add(k);
    }
  }
  return [...keys].sort();
}

// "At least this many." A blank or zero minimum is not a filter, so it is
// ignored rather than matching everything-and-nothing; a contact with no
// counts at all fails any minimum that is set.
export function passesMetrics(contact, minimums) {
  for (const [key, min] of Object.entries(minimums || {})) {
    const n = Number(min);
    if (!Number.isFinite(n) || n <= 0) continue;
    const v = (contact.metrics || {})[key];
    if (typeof v !== 'number' || v < n) return false;
  }
  return true;
}

export const anyMetricMinimum = (minimums) =>
  Object.values(minimums || {}).some((v) => Number(v) > 0);
