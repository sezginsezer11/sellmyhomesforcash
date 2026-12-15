// Turning RealScout's /activity feed into rows and then into counts.
//
// The feed is one event per row: a contact, an action, a timestamp, and the
// thing it was about (a listing, a home value report, a market report or a
// CMA). Everything here is pure, so it can be checked without a network call.

// The actions RealScout publishes, grouped the way a mailing list thinks
// about them. A name not listed here still gets stored and counted; it just
// falls outside these groups.
export const ACTION_LABELS = {
  view: 'Listing views',
  save: 'Listings saved',
  unsave: 'Listings unsaved',
  hide: 'Listings hidden',
  unhide: 'Listings unhidden',
  rated: 'Listings rated',
  comment: 'Comments',
  request_showing: 'Showing requests',
  open_house_view: 'Open house views',
  home_report_view: 'Home value report views',
  market_alert_view: 'Market report views',
  cma_view: 'CMA views',
};

// What a seller is doing when they do it. Kept apart from the buyer actions
// because a home value report view is the signal the mailer is built on.
export const SELLER_ACTIONS = ['home_report_view', 'cma_view'];
export const BUYER_ACTIONS = ['view', 'save', 'rated', 'request_showing', 'open_house_view'];

const num = (v) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

// One feed item -> one row for realscout_activity. Returns null for an item
// with no id or no contact, which there is nothing useful to store about.
export function activityRow(item) {
  if (!item || !item.id) return null;
  const contactId = item.contact?.id;
  if (!contactId) return null;
  const a = item.actionable || {};
  return {
    id: String(item.id),
    contact_id: String(contactId),
    action: item.action || null,
    created_at: item.created_at || null,
    actionable_type: a.type || null,
    actionable_id: a.id ? String(a.id) : null,
    // A listing carries an address, a home value report carries the address
    // it values, a market report carries neither -- so this is often null.
    address: a.address || a.subject_address || null,
    city: a.city || null,
    state: a.state || null,
    zipcode: a.zipcode || null,
    price: num(a.price),
    valuation: num(a.valuation),
    rating: num(item.rating),
    view_count: num(item.view_count),
    realscout_url: a.realscout_url || item.contact?.realscout_url || null,
    raw: item,
  };
}

export const WINDOWS = [30, 60, 90, 180, 365];

// Rows -> the counts the filter bar already knows how to read: one key per
// action per window, named the way the imported counts were
// (`home_report_view_90d`), so the windows and the `>=` boxes on the page
// pick them up with no change. `active_90d` counts everything in the window,
// which is the number "active in the last 90 days" actually means.
export function rollUp(rows, now = Date.now()) {
  const byContact = new Map();
  for (const r of rows) {
    if (!r.contact_id || !r.created_at) continue;
    const when = new Date(r.created_at).getTime();
    if (!Number.isFinite(when)) continue;
    const age = (now - when) / 86400000;
    if (age < 0) continue;
    let m = byContact.get(r.contact_id);
    if (!m) { m = {}; byContact.set(r.contact_id, m); }
    for (const w of WINDOWS) {
      if (age > w) continue;
      m[`active_${w}d`] = (m[`active_${w}d`] || 0) + 1;
      if (r.action) m[`${r.action}_${w}d`] = (m[`${r.action}_${w}d`] || 0) + 1;
    }
  }
  return byContact;
}

// The rolled-up counts replace any key of the same shape from an earlier run,
// so a contact who has stopped doing something drops to absent rather than
// keeping last month's number. Anything else already on the contact (the
// score changes the contact sync writes) is left alone.
export function mergeRollup(existing, counts) {
  const keep = {};
  for (const [k, v] of Object.entries(existing || {})) {
    if (!isActivityKey(k)) keep[k] = v;
  }
  return { ...keep, ...(counts || {}) };
}

const WINDOW_SUFFIX = new RegExp(`_(${WINDOWS.join('|')})d$`);
export function isActivityKey(key) {
  if (!WINDOW_SUFFIX.test(key)) return false;
  const base = key.replace(WINDOW_SUFFIX, '');
  return base === 'active' || Object.prototype.hasOwnProperty.call(ACTION_LABELS, base);
}

// The newest timestamp in a batch, so the next run can start there.
export function newestOf(rows) {
  let newest = null;
  for (const r of rows) {
    if (!r.created_at) continue;
    if (!newest || r.created_at > newest) newest = r.created_at;
  }
  return newest;
}

// ---------------------------------------------------------------------------
// The counts RealScout puts on the contact itself.
//
// GET /contacts only returns these when the call asks for them with
// `include=activity`, and they cover the last `window_days` days, 1 to 90.
// Without that parameter the response carries no counts at all, which is why
// looking at the reply told us nothing: the question was never asked.
//
// These are not the same measurement as the /activity feed. The feed is one
// row per event and can be counted over any window; these are RealScout's own
// totals, and they include the two things the feed has no row for -- how many
// alert emails went out and how many were opened or clicked.

export const CONTACT_COUNTS = [
  'alert_opens', 'alert_clicks', 'emails_received',
  'listing_views', 'listing_saves', 'open_house_views',
  'home_value_views', 'market_activity_views',
];

export const CONTACT_COUNT_LABELS = {
  alert_opens: 'Alert emails opened',
  alert_clicks: 'Alert emails clicked',
  emails_received: 'Alert emails received',
  listing_views: 'Listing views',
  listing_saves: 'Listings saved',
  open_house_views: 'Open house views',
  home_value_views: 'Home value views',
  market_activity_views: 'Market activity views',
};

// RealScout caps the look-back at 90 days, so a request for a year would come
// back quietly measuring something else.
export const CONTACT_WINDOWS = [30, 60, 90];
export const clampWindow = (v) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 90;
  return Math.min(90, Math.max(1, n));
};

// One contact as GET /contacts returned it -> its counts for this window,
// named the way the filter bar reads them (`alert_opens_30d`).
export function contactCounts(contact, window) {
  const w = clampWindow(window);
  const a = contact?.activity;
  if (!a || typeof a !== 'object') return {};
  const out = {};
  for (const key of CONTACT_COUNTS) {
    const v = a[key];
    if (typeof v === 'number' && Number.isFinite(v)) out[`${key}_${w}d`] = v;
  }
  return out;
}

// Merging one window's counts in without disturbing the others, the score
// changes, or the counts rolled up from the /activity feed. The window being
// written is cleared first, so a count that has dropped to nothing goes
// absent instead of keeping the number from last week.
export function mergeContactCounts(existing, counts, window) {
  const w = clampWindow(window);
  const suffix = `_${w}d`;
  const keep = {};
  for (const [k, v] of Object.entries(existing || {})) {
    if (k.endsWith(suffix) && CONTACT_COUNTS.includes(k.slice(0, -suffix.length))) continue;
    keep[k] = v;
  }
  return { ...keep, ...(counts || {}) };
}

export const isContactCountKey = (key) => {
  const m = /^(.+)_(\d+)d$/.exec(key);
  return !!m && CONTACT_COUNTS.includes(m[1]);
};
