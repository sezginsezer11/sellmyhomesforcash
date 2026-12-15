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
