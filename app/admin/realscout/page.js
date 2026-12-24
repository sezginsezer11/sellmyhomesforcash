'use client';

import { useState, useEffect, useRef, useMemo } from 'react';
import { supabaseBrowser } from '../../../lib/supabase-browser';
import { mailingCsv, isMailable } from '../../../lib/mailing-csv';
import { NURTURE_OPTIONS, NURTURE_DEFAULT, nurtureOf, nurtureCounts,
  realscoutMailingRow, hasMailingAddress,
  ACTIVE_WINDOWS, activeWithin, metricLabel, passesMetrics, anyMetricMinimum,
  metricWindows, metricsInWindow, windowLabel } from '../../../lib/realscout-contacts';
import { parseActivityCsv, IMPORT_WINDOWS } from '../../../lib/realscout/activity-import';

const MAPS_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY;
// Carmel Valley — where the map sits before anything is plotted.
const DEFAULT_CENTER = { lat: 32.9435, lng: -117.2297 };

// Scout Score is RealScout's engagement measure, so it's what "most active"
// means here. The bands follow how the scores actually fall rather than even
// tenths: the median contact scores 0 and the 99th percentile is 65, so even
// cutoffs would paint almost every pin the same colour. Dormant contacts stay
// small and pale so the genuinely active ones read at a glance.
const SCORE_BANDS = [
  { min: 60, label: '60+', color: '#c0392b', scale: 13 },
  { min: 40, label: '40–59', color: '#e67e22', scale: 11 },
  { min: 20, label: '20–39', color: '#2a7ab0', scale: 9 },
  { min: 1, label: '1–19', color: '#7f8c8d', scale: 6 },
  { min: 0, label: 'no activity', color: '#c5ced3', scale: 4.5 },
];
function scoreStyle(score) {
  if (score == null) return SCORE_BANDS[SCORE_BANDS.length - 1];
  return SCORE_BANDS.find((b) => score >= b.min) || SCORE_BANDS[SCORE_BANDS.length - 1];
}

const fmtDate = (v) => (v ? new Date(v).toLocaleDateString() : '—');

// RealScout prefixes its own auto-generated behaviour tags with "RealScout ",
// which is just noise once they're all in one column.
const SHOWN_TAGS = 2;
const tagLabel = (t) => t.replace(/^RealScout /, '');

const TYPE_LABEL = { SELLER: 'Seller', BUYER: 'Buyer', BUYER_SELLER: 'Buyer & Seller', OTHER: 'Other' };

// How many rows a page holds. 50 to start: a screenful you can read without
// scrolling past what you came for. The bigger sizes are for scanning or for
// picking a whole segment to export in one go.
const PAGE_SIZES = [50, 100, 250, 500];

// Which value each header sorts on. The whole filtered list is already in the
// browser -- the API sends every match, not a page -- so sorting is done here
// and lands instantly, and it sorts ALL the matches rather than reordering
// whatever happens to be on the current page.
const SORT_KEYS = {
  name: (c) => [c.last_name, c.first_name].filter(Boolean).join(' ').toLowerCase(),
  address: (c) => (c.street || cityLine(c) || '').toLowerCase(),
  type: (c) => TYPE_LABEL[c.contact_type] || '',
  email: (c) => (c.email || '').toLowerCase(),
  phone: (c) => (c.primary_mobile_phone || '').replace(/\D/g, ''),
  realgeeks: (c) => (c.on_realgeeks ? 1 : 0),
  tags: (c) => (c.tags || []).length,
  scout_score: (c) => c.scout_score,
  // Sorted by how often the report goes out, soonest-sending first, so the
  // monthly ones -- the ones worth stepping down -- come to the top. A
  // contact with none sorts last rather than first.
  hv: (c) => {
    const order = { MONTHLY: 1, QUARTERLY: 2, BIANNUALLY: 3, ANNUALLY: 4, MANUAL: 5 };
    const best = (c.hv_schedules || []).map((x) => order[x] || 6).sort((a, b) => a - b)[0];
    return best || 9;
  },
  last_active_at: (c) => c.last_active_at,
  rs_created_at: (c) => c.rs_created_at,
};
// Text reads A-Z first; scores, dates and counts are nearly always wanted
// biggest or most recent first.
const SORT_ASC_FIRST = new Set(['name', 'address', 'type', 'email', 'phone']);

// Missing values sort last whichever way the column is pointing: a contact
// with no phone number is not "the smallest phone number", it is an absence,
// and it belongs at the bottom of the list either way.
function compareBy(key, dir) {
  const get = SORT_KEYS[key];
  const sign = dir === 'asc' ? 1 : -1;
  return (a, b) => {
    const x = get(a), y = get(b);
    const xe = x == null || x === '';
    const ye = y == null || y === '';
    if (xe && ye) return 0;
    if (xe) return 1;
    if (ye) return -1;
    if (x < y) return -sign;
    if (x > y) return sign;
    return 0;
  };
}

// The three things you can ask of the Real Geeks column, from the column
// itself: sort it, or keep only one side of it. The options are the same
// three the filter bar offers and they drive the same state, so the two
// controls can never disagree about what is on screen.
// RealScout's own five schedule values. MANUAL is their word for paused: the
// alert exists and never sends by itself, which is why the agent screen counts
// "Manual Alerts" apart from "Active Alerts" -- one field, not two.
const HV_SCHEDULES = [
  ['MONTHLY', 'Monthly'],
  ['QUARTERLY', 'Quarterly'],
  ['BIANNUALLY', 'Twice a year'],
  ['ANNUALLY', 'Yearly'],
  ['MANUAL', 'Manual (paused)'],
];
const HV_LABELS = Object.fromEntries(HV_SCHEDULES);

const HV_OPTIONS = [
  ['', 'Any home value report'],
  ['yes', 'Gets a home value report'],
  ['no', 'Gets no home value report'],
  ['active', 'Report is sending'],
  ['manual', 'Report is paused (manual)'],
];

const RG_OPTIONS = [
  ['', 'Any \u2014 Real Geeks or not'],
  ['yes', 'Also on Real Geeks'],
  ['no', 'Not on Real Geeks'],
];

function RealGeeksTh({ sort, dir, onSort, value, onFilter }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const onEsc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onEsc);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onEsc); };
  }, [open]);

  const on = sort === 'realgeeks';
  return (
    <th className="r-sortable r-rgth" aria-sort={on ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <span className="r-rgwrap" ref={ref}>
        <button type="button" className={'r-sortbtn' + (on ? ' on' : '')} onClick={() => onSort('realgeeks')}>
          Real Geeks{on ? <span className="r-arrow">{dir === 'asc' ? '\u25B2' : '\u25BC'}</span> : null}
        </button>
        <button type="button" className={'r-filtbtn' + (value ? ' on' : '')} onClick={() => setOpen((o) => !o)}
          aria-haspopup="menu" aria-expanded={open}
          title={value ? 'Filtered — click to change' : 'Filter by Real Geeks'}>
          {'\u25BE'}
        </button>
        {open && (
          <div className="r-filtmenu" role="menu">
            {RG_OPTIONS.map(([v, label]) => (
              <button key={v || 'any'} type="button" role="menuitemradio" aria-checked={value === v}
                className={'r-filtopt' + (value === v ? ' on' : '')}
                onClick={() => { onFilter(v); setOpen(false); }}>
                <span className="r-tick">{value === v ? '\u2713' : ''}</span>{label}
              </button>
            ))}
          </div>
        )}
      </span>
    </th>
  );
}

function Th({ sortKey, label, cls, sort, dir, onSort }) {
  const className = [cls, sortKey ? 'r-sortable' : null].filter(Boolean).join(' ') || undefined;
  if (!sortKey) return <th className={className}>{label}</th>;
  const on = sort === sortKey;
  return (
    <th className={className} aria-sort={on ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className={'r-sortbtn' + (on ? ' on' : '')} onClick={() => onSort(sortKey)}>
        {label}{on ? <span className="r-arrow">{dir === 'asc' ? '\u25B2' : '\u25BC'}</span> : null}
      </button>
    </th>
  );
}

// "San Diego, CA 92130" — from whichever of the three the contact has.
const cityLine = (c) => [[c.city, c.state].filter(Boolean).join(', '), c.zipcode].filter(Boolean).join(' ');

export default function RealScoutPage() {
  const [session, setSession] = useState(null);
  const [checking, setChecking] = useState(true);
  const token = () => session?.access_token;

  useEffect(() => {
    let done = false;
    supabaseBrowser.auth.getSession().then(({ data }) => {
      if (done) return;
      setSession(data.session); setChecking(false);
    });
    const t = setTimeout(() => { if (!done) setChecking(false); }, 6000);
    const { data: sub } = supabaseBrowser.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => { done = true; clearTimeout(t); sub.subscription.unsubscribe(); };
  }, []);

  if (checking) return <div className="r-wrap"><p>Loading…</p><style>{css}</style></div>;
  if (!session) return (
    <div className="r-wrap"><p>Please <a href="/admin">sign in</a> first.</p><style>{css}</style></div>
  );

  return (
    <div className="r-wrap">
      <div className="r-head">
        <h1>RealScout</h1>
        <div className="r-headright">
          <a className="r-link" href="/admin/farm">Main Database</a>
          <a className="r-link" href="/admin/map">MB Map</a>
          <a className="r-link" href="/admin/market-data">Off Market</a>
          <a className="r-link on" aria-current="page" href="/admin/realscout">RealScout</a>
          <a className="r-link" href="/admin/realgeeks">Real Geeks</a>
          <a className="r-link" href="/admin/comps">Comps</a>
          <a className="r-link" href="/admin">Leads</a>
          <span className="r-me">{session.user.email}</span>
        </div>
      </div>
      <Contacts token={token} />
      <style>{css}</style>
    </div>
  );
}

function Contacts({ token }) {
  const [account, setAccount] = useState(null); // {ok, account?, error?, status?}
  const [accountLoading, setAccountLoading] = useState(true);

  const [contacts, setContacts] = useState([]);
  const [total, setTotal] = useState(0);
  const [lastSyncedAt, setLastSyncedAt] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [zip, setZip] = useState('');
  const [contactType, setContactType] = useState('');
  const [minScore, setMinScore] = useState('');
  // '' | 'yes' | 'no' — whether this contact is also a Real Geeks lead.
  const [hvBusy, setHvBusy] = useState('');
  const [hvNote, setHvNote] = useState(null);
  const [onRealGeeks, setOnRealGeeks] = useState('');
  // One control for "does this contact get a home value report, and is it
  // sending", and a separate multi-pick for how often.
  const [hvAlert, setHvAlert] = useState('');
  const [hvSchedules, setHvSchedules] = useState([]);
  // The page opens on the ones actually being nurtured, which is the list Sez
  // works from; the other two are a click away.
  const [nurture, setNurture] = useState(() => new Set(NURTURE_DEFAULT));
  // The filter RealScout cannot offer. Off by default: it narrows the list
  // hard, and it is wanted when a mail drop is being built, not when a lead is
  // being looked up.
  const [mailableOnly, setMailableOnly] = useState(false);
  // Activity, which is how Sez actually picks a mailer list -- not Scout Score,
  // whose median across these contacts is zero.
  const [activeWindow, setActiveWindow] = useState('');
  const [mins, setMins] = useState({});   // { 'email_opens': '3', ... }
  // Sorting and paging happen in the browser: the API sends every match, so
  // reordering or turning a page costs nothing and never refetches.
  const [sort, setSort] = useState('last_active_at');
  const [dir, setDir] = useState('desc');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);
  const [selected, setSelected] = useState(() => new Set());
  const [exportNote, setExportNote] = useState('');
  const [tags, setTags] = useState([]);
  const [tagMode, setTagMode] = useState('any');
  const [tagOptions, setTagOptions] = useState([]);

  // The activity export: parsed in the browser, so what goes over the wire is
  // a few numbers per contact rather than the whole file.
  const [imp, setImp] = useState(null);          // what the chosen file holds
  const [impWindow, setImpWindow] = useState('30d');
  const [customDays, setCustomDays] = useState('');
  const [impProgress, setImpProgress] = useState(null);
  const [importing, setImporting] = useState(false);
  const [impResult, setImpResult] = useState(null);
  const [probe, setProbe] = useState(null);       // what RealScout's own answer looks like
  const [probing, setProbing] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState(null);
  const [view, setView] = useState('table'); // table | map
  const [geocoding, setGeocoding] = useState(false);
  const [geoProgress, setGeoProgress] = useState(null);

  // ---- sorted, paged, selected ----
  //
  // All three are derived, not stored. The list the API sent is the single
  // source of truth; sorting re-orders a copy, the page is a slice of that,
  // and the selection is a set of ids that survives both.
  // Counted off the whole synced list, not off what is on screen: a pill that
  // says how many it would add has to count them whether or not it is on.
  const counts = useMemo(() => nurtureCounts(contacts), [contacts]);

  // Narrowed by nurture state, then by the Real Geeks filter.
  //
  // No pill on means every status rather than none: turning the last one off
  // should widen the list, not empty the page.
  const byNurture = useMemo(
    () => (nurture.size ? contacts.filter((c) => nurture.has(nurtureOf(c))) : contacts),
    [contacts, nurture],
  );
  const visible = useMemo(() => {
    let out = onRealGeeks
      ? byNurture.filter((c) => c.on_realgeeks === (onRealGeeks === 'yes'))
      : byNurture;
    if (mailableOnly) out = out.filter(hasMailingAddress);
    if (activeWindow) out = out.filter((c) => activeWithin(c, activeWindow));
    if (anyMetricMinimum(mins)) out = out.filter((c) => passesMetrics(c, mins));
    return out;
  }, [byNurture, onRealGeeks, mailableOnly, activeWindow, mins]);

  // Built from the data, never from a list of field names here: whatever
  // RealScout sends is what can be filtered on.
  // Which time frames there are counts for, and which counts within the one
  // being looked at. Both read off the data, so a window that arrives in an
  // import shows up on its own.
  const windows = useMemo(() => metricWindows(contacts), [contacts]);
  const [countWindow, setCountWindow] = useState('');
  const window_ = countWindow && windows.includes(countWindow) ? countWindow : (windows[0] || '');
  const metrics = useMemo(() => metricsInWindow(contacts, window_), [contacts, window_]);

  // Counts are a snapshot, not a feed: they are only as current as the export
  // they came from. Saying how old they are is the difference between a mailer
  // list built on last week and one built on last spring without noticing.
  const countsAge = useMemo(() => {
    const times = contacts.map((c) => c.metrics_synced_at).filter(Boolean)
      .map((v) => new Date(v).getTime()).filter(Number.isFinite);
    if (!times.length) return null;
    const days = Math.floor((Date.now() - Math.max(...times)) / 86400000);
    return { days, at: new Date(Math.max(...times)) };
  }, [contacts]);
  // Counted on the nurture-filtered list, so the pill says how many of the
  // ones in view could actually be posted something.
  const mailableCount = useMemo(() => byNurture.filter(hasMailingAddress).length, [byNurture]);
  // How many of the ones in view are also Real Geeks leads. Counted here
  // rather than taken from the server's figure, which is for every synced
  // contact: with a nurture filter on, that number would offer to narrow the
  // list to more leads than the list holds.
  const rgInView = useMemo(() => byNurture.filter((c) => c.on_realgeeks).length, [byNurture]);
  const sorted = useMemo(
    () => (SORT_KEYS[sort] ? [...visible].sort(compareBy(sort, dir)) : visible),
    [visible, sort, dir],
  );
  const matched = visible.length;
  const lastPage = Math.max(Math.ceil(sorted.length / pageSize) - 1, 0);
  const pageRows = useMemo(
    () => sorted.slice(page * pageSize, page * pageSize + pageSize),
    [sorted, page, pageSize],
  );

  // A different slice of the list means the page you were on and the rows you
  // had ticked no longer describe anything.
  const applyRealGeeks = (v) => { setOnRealGeeks(v); setPage(0); setSelected(new Set()); };
  const toggleMailable = () => { setMailableOnly((v) => !v); setPage(0); setSelected(new Set()); };
  const pickWindow = (v) => { setActiveWindow(v); setPage(0); setSelected(new Set()); };
  const setMin = (key, v) => {
    setMins((m) => ({ ...m, [key]: v }));
    setPage(0); setSelected(new Set());
  };
  const pickCountWindow = (v) => { setCountWindow(v); setMins({}); setPage(0); setSelected(new Set()); };
  const clearActivity = () => { setActiveWindow(''); setMins({}); setPage(0); setSelected(new Set()); };
  const toggleNurture = (v) => {
    setNurture((prev) => {
      const next = new Set(prev);
      if (next.has(v)) next.delete(v); else next.add(v);
      return next;
    });
    setPage(0);
    setSelected(new Set());
  };

  const setSorting = (key) => {
    if (key === sort) setDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else { setSort(key); setDir(SORT_ASC_FIRST.has(key) ? 'asc' : 'desc'); }
    setPage(0);
  };

  const toggleOne = (id) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  // The header checkbox acts on this page, not on all 2,594 matches. "Select
  // every match" is its own button next to the count, so the two can never be
  // confused with each other.
  const pageAllSelected = pageRows.length > 0 && pageRows.every((c) => selected.has(c.id));
  const togglePage = () => setSelected((prev) => {
    const next = new Set(prev);
    if (pageAllSelected) for (const c of pageRows) next.delete(c.id);
    else for (const c of pageRows) next.add(c.id);
    return next;
  });
  const selectAllMatches = () => setSelected(new Set(sorted.map((c) => c.id)));
  const clearSelection = () => setSelected(new Set());

  // What an export writes out: the selection if there is one, otherwise
  // everything the filters matched. Never just the page -- a page is where
  // you are looking, not what you picked.
  const exportSet = () => (selected.size ? sorted.filter((c) => selected.has(c.id)) : sorted);

  const [actBusy, setActBusy] = useState('');
  const [actNote, setActNote] = useState(null);
  const [tagName, setTagName] = useState('');
  const [tagBusy, setTagBusy] = useState('');
  const [tagNote, setTagNote] = useState(null);

  const download = (text, type, name) => {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = document.createElement('a');
    a.href = url; a.download = name; a.click();
    URL.revokeObjectURL(url);
  };
  const stamp = () => new Date().toISOString().slice(0, 10);

  // The mailing list: the same six columns the Main Database exports, so one
  // mail drop can be built from both lists without reconciling two shapes.
  const exportMailing = () => {
    const rows = exportSet().map(realscoutMailingRow).filter(isMailable);
    download(mailingCsv(rows), 'text/csv;charset=utf-8', `realscout-mailing-${stamp()}.csv`);
    setExportNote(`${rows.length} mailable address${rows.length === 1 ? '' : 'es'} of ${exportSet().length} selected.`);
  };

  // The same list, cut in two by ZIP, because a 92130 card and a card for
  // everywhere else do not say the same thing. Two files, one click, from
  // whatever is on screen -- the filters above decide who is in them.
  const exportMailingSplit = (zip = '92130') => {
    const all = exportSet().filter((c) => hasMailingAddress(c));
    const digits = (v) => String(v || '').replace(/\D/g, '').slice(0, 5);
    const here = all.filter((c) => digits(c.zipcode) === zip);
    const rest = all.filter((c) => digits(c.zipcode) !== zip);
    if (here.length) {
      download(mailingCsv(here.map(realscoutMailingRow)), 'text/csv;charset=utf-8', `realscout-mailing-${zip}-${stamp()}.csv`);
    }
    if (rest.length) {
      download(mailingCsv(rest.map(realscoutMailingRow)), 'text/csv;charset=utf-8', `realscout-mailing-not-${zip}-${stamp()}.csv`);
    }
    setExportNote(`${here.length} in ${zip}, ${rest.length} elsewhere — ${here.length && rest.length ? 'two files' : 'one file'}, of ${exportSet().length} selected.`);
  };

  // Everything on screen, for a spreadsheet rather than a mail house.
  const exportFull = () => {
    const cols = ['first_name', 'last_name', 'email', 'primary_mobile_phone', 'street', 'city', 'state',
      'zipcode', 'contact_type', 'status', 'lead_source', 'scout_score', 'on_realgeeks', 'tags',
      'hv_schedules', 'hv_alert_count', 'hv_active_count', 'hv_manual_count',
      'hv_last_sent_at', 'hv_next_send_at',
      'last_active_at', 'rs_created_at', 'realscout_url'];
    const esc = (v) => '"' + (v == null ? '' : String(Array.isArray(v) ? v.join('; ') : v).replace(/"/g, '""')) + '"';
    const rows = exportSet();
    const body = [cols.join(',')].concat(rows.map((c) => cols.map((k) => esc(c[k])).join(',')));
    download(body.join('\r\n') + '\r\n', 'text/csv;charset=utf-8', `realscout-contacts-${stamp()}.csv`);
    setExportNote(`${rows.length} contact${rows.length === 1 ? '' : 's'} exported.`);
  };

  // The same leads the table is showing. Before the nurture filter existed the
  // map could use the raw list without disagreeing with anything; now that the
  // page opens on one slice of it, a map still showing all 2,607 would be
  // pinning leads the table says are not there.
  const mappable = useMemo(() => visible.filter((c) => c.lat && c.lng), [visible]);
  const needsGeocode = useMemo(() => contacts.filter((c) => c.lat == null && c.street).length, [contacts]);

  // Google's geocoder is rate-limited and charged per call, so this runs in
  // bounded batches the same way the listings backfill does.
  const runGeocode = async () => {
    setGeocoding(true); setGeoProgress({ done: 0 });
    let done = 0;
    try {
      while (true) {
        const res = await fetch('/api/realscout', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
          body: JSON.stringify({ action: 'geocode_batch', limit: 25 }),
        });
        const j = await res.json();
        if (!j.ok) { setError(j); break; }
        done += j.processed;
        setGeoProgress({ done, remaining: j.remaining });
        if (j.remaining <= 0 || j.processed === 0) break;
      }
    } catch { setError({ error: 'network_error' }); }
    setGeocoding(false);
    await loadContacts();
  };

  const loadAccount = async () => {
    setAccountLoading(true);
    try {
      const res = await fetch('/api/realscout?action=me', { headers: { Authorization: 'Bearer ' + token() } });
      setAccount(await res.json());
    } catch { setAccount({ ok: false, error: 'network_error' }); }
    setAccountLoading(false);
  };
  useEffect(() => { loadAccount(); }, []);

  // The tag list comes from the synced contacts, so it's reloaded after a sync
  // as well — a new sync can introduce tags that didn't exist before.
  const loadTagOptions = async () => {
    try {
      const res = await fetch('/api/realscout?action=tags', { headers: { Authorization: 'Bearer ' + token() } });
      const j = await res.json();
      if (j.ok) setTagOptions(j.tags);
    } catch { /* the filter just stays empty */ }
  };

  const loadContacts = async () => {
    setLoading(true); setError(null);
    try {
      // The server's sort is only the order the rows arrive in; the headers
      // re-sort them here. It still goes in because paging through 5,000
      // rows server-side needs a stable order to page by.
      const params = new URLSearchParams({ action: 'synced', sort: 'last_active_at' });
      if (name.trim()) params.set('name', name.trim());
      if (address.trim()) params.set('address', address.trim());
      if (zip.trim()) params.set('zip', zip.trim());
      if (contactType) params.set('contact_type', contactType);
      if (minScore) params.set('min_score', minScore);
      // The first two choices ask whether an alert exists, the last two ask
      // what state it is in; the server reads them as two params.
      if (hvAlert === 'yes' || hvAlert === 'no') params.set('hv_alert', hvAlert);
      if (hvAlert === 'active' || hvAlert === 'manual') params.set('hv_state', hvAlert);
      for (const v of hvSchedules) params.append('hv_schedule', v);
      // Deliberately NOT sent to the server. The flag rides on every row, so
      // this one narrows in the browser -- see `visible` below. Sending it
      // would mean a refetch to answer a question the page can already answer.
      for (const t of tags) params.append('tag', t);
      if (tags.length > 1) params.set('tag_mode', tagMode);
      const res = await fetch('/api/realscout?' + params.toString(), { headers: { Authorization: 'Bearer ' + token() } });
      const j = await res.json();
      if (!j.ok) { setError(j); setContacts([]); setLoading(false); return; }
      setContacts(j.contacts);
      setTotal(j.total);
      setLastSyncedAt(j.lastSyncedAt);
      // A new result set makes the old selection meaningless — the ids in it
      // may not even be on the list any more.
      setSelected(new Set());
      setPage(0);
    } catch { setError({ error: 'network_error' }); }
    setLoading(false);
  };

  useEffect(() => {
    if (account?.ok) loadContacts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account?.ok]);

  useEffect(() => {
    if (account?.ok) loadTagOptions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account?.ok]);

  // Pages through RealScout one request at a time — a full sync is dozens of
  // calls, far more than one serverless invocation can hold open.
  // Asks RealScout for three contacts and reports the SHAPE of the answer:
  // which fields it sends, which of them the sync keeps, and the value of
  // anything that is plainly a count. No name, email, phone or address comes
  // back, so this is safe to read and safe to paste.
  const runProbe = async () => {
    setProbing(true); setProbe(null);
    try {
      const res = await fetch('/api/realscout?action=probe_fields', { headers: { Authorization: 'Bearer ' + token() } });
      setProbe(await res.json());
    } catch { setProbe({ ok: false, error: 'The request failed.' }); }
    setProbing(false);
  };

  const readActivityFile = async (file) => {
    setImpResult(null);
    if (!file) { setImp(null); return; }
    const text = await file.text();
    setImp({ name: file.name, ...parseActivityCsv(text) });
  };

  // The export is matched here rather than on the server: every contact is
  // already on this page, so the browser knows which row is which, and what
  // goes up is an id and a handful of numbers. Sent a few hundred at a time,
  // because one request carrying two and a half thousand rows is the request
  // that times out.
  const effectiveWindow = impWindow === 'custom'
    ? (Number(customDays) > 0 ? `${Math.round(Number(customDays))}d` : '')
    : impWindow;

  const runActivityImport = async () => {
    if (!imp || !imp.rows.length || !effectiveWindow) return;
    setImporting(true); setImpResult(null); setImpProgress(null);

    // Match on RealScout's id when the export carries one, on email otherwise.
    const byId = new Map(contacts.map((c) => [c.id, c]));
    const byEmail = new Map();
    for (const c of contacts) {
      const e = (c.email || '').trim().toLowerCase();
      if (e && !byEmail.has(e)) byEmail.set(e, c);
    }
    const ready = [];
    let unmatched = 0;
    for (const r of imp.rows) {
      const hit = (r.id && byId.get(r.id)) || (r.email && byEmail.get(r.email));
      if (!hit) { unmatched += 1; continue; }
      ready.push({ id: hit.id, counts: r.counts });
    }
    if (!ready.length) {
      setImporting(false);
      setImpResult({ ok: false, error: `None of the ${imp.rows.length.toLocaleString()} rows matched a contact here. Sync from RealScout first, then try again.` });
      return;
    }

    const CHUNK = 400;
    let matched = 0;
    const counts = new Set();
    try {
      for (let i = 0; i < ready.length; i += CHUNK) {
        const slice = ready.slice(i, i + CHUNK);
        setImpProgress({ done: i, total: ready.length });
        const res = await fetch('/api/realscout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
          body: JSON.stringify({ action: 'import_activity', window: effectiveWindow, rows: slice }),
        });
        const j = await res.json();
        if (!j.ok) { setImpResult(j); setImporting(false); setImpProgress(null); return; }
        matched += j.matched || 0;
        for (const k of j.counts || []) counts.add(k);
      }
      setImpResult({ ok: true, window: effectiveWindow, matched, unmatched, counts: [...counts] });
      setImp(null); load();
    } catch {
      setImpResult({ ok: false, error: 'The upload failed part way through. The contacts it had already written keep their counts, so running it again is safe.' });
    }
    setImporting(false); setImpProgress(null);
  };

  // One click that goes looking for the counts in RealScout's API, so they
  // might never need exporting by hand again.
  const runHunt = async () => {
    setProbing(true); setProbe(null);
    try {
      const res = await fetch('/api/realscout?action=probe_activity', { headers: { Authorization: 'Bearer ' + token() } });
      setProbe({ hunt: true, ...(await res.json()) });
    } catch { setProbe({ hunt: true, ok: false, error: 'The request failed.' }); }
    setProbing(false);
  };

  // RealScout counts alert emails sent, opened and clicked over a look-back
  // window of up to 90 days, and sends them only when the call asks with
  // include=activity. One pass covers one window, so this makes three: the
  // 30-, 60- and 90-day numbers end up side by side on every contact, which
  // is what "opened it three times in the last 90 days" needs to be a filter
  // rather than a question.
  //
  // The fourth pass, window 1, is not for the contact row at all: it is the
  // day-by-day record (realscout_contact_daily). RealScout caps its window at
  // 90 and serves no history, so a window longer than 90 days can only ever
  // be answered by summing days we captured ourselves, and the first day we
  // can capture is the first day we ask. It costs one more pass; the 429
  // pacing below already handles the budget.
  const SYNC_WINDOWS = [90, 60, 30, 1];
  const runSync = async () => {
    setSyncing(true); setSyncProgress({ synced: 0 });
    const sessionId = 'sync-' + Date.now().toString(36);
    let synced = 0, guard = 0;
    try {
      outer: for (const window of SYNC_WINDOWS) {
        let cursor = null;
        for (;;) {
          if (guard++ > 600) { setError({ error: 'Stopped after 600 requests — something is looping.' }); break outer; }
          const res = await fetch('/api/realscout', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
            body: JSON.stringify({ action: 'sync_contacts', cursor, window, sessionId }),
          });
          const j = await res.json();
          if (!j.ok) {
            // The list budget is 60 calls a minute and three passes is more
            // than that, so being paced is expected rather than a failure.
            if (res.status === 429 || j.status === 429) {
              const wait = Math.min(Number(j.retryAfter) || 30, 60);
              setSyncProgress({ synced, window, waiting: wait });
              await new Promise((r) => setTimeout(r, wait * 1000));
              continue;
            }
            setError(j); break outer;
          }
          synced += j.synced;
          setSyncProgress({ synced, window });
          if (!j.hasMore || !j.nextCursor) break;
          cursor = j.nextCursor;
        }
      }
    } catch { setError({ error: 'network_error' }); }
    setSyncing(false);
    await Promise.all([loadContacts(), loadTagOptions()]);
  };

  // Reads RealScout's /activity feed, which is where listing views, saves,
  // showing requests and home value report views live, with their dates.
  // The route hands back a cursor every ten pages so nothing times out.
  // Reads every home value report alert and stores it against its contact.
  // Paged the same way as the activity sync, because the same serverless
  // timeout applies: ten pages a request, and the cursor comes back.
  const runHvSync = async () => {
    setHvBusy('Reading home value reports…'); setHvNote(null);
    const sessionId = 'hva-' + Date.now().toString(36);
    let cursor = '', stored = 0, read = 0, placed = 0, unplaceable = 0, guard = 0, totals = null;
    const notes = [];
    try {
      for (;;) {
        if (guard++ > 400) { setHvNote({ bad: true, text: 'Stopped after 400 requests — something is looping.' }); break; }
        const res = await fetch('/api/realscout', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
          body: JSON.stringify({ action: 'sync_home_value_alerts', cursor, sessionId }),
        });
        const j = await res.json();
        if (!j.ok) {
          setHvNote({ bad: true, text: j.error === 'hv_alert_table_missing'
            ? 'Run add_realscout_home_value_alerts.sql in Supabase first.'
            : (j.error || 'The home value report sync failed.') });
          setHvBusy(''); return;
        }
        stored += j.stored || 0; read += j.read || 0;
        placed += j.placed || 0; unplaceable += j.unplaceable || 0;
        if (j.totals) totals = j.totals;
        for (const n of j.notes || []) if (!notes.includes(n)) notes.push(n);
        setHvBusy(`Read ${read.toLocaleString()} report${read === 1 ? '' : 's'}…`);
        if (j.paused === 'rate_limited') {
          setHvBusy(`RealScout is pacing us — waiting ${j.retryAfter}s…`);
          await new Promise((r) => setTimeout(r, Math.min(Number(j.retryAfter) || 30, 60) * 1000));
        }
        if (j.done) break;
        cursor = j.cursor || '';
      }
      // Said as RealScout's own screen says it, so the two can be held
      // against each other: its Active and Manual counts are this one field.
      const parts = [`${stored.toLocaleString()} report${stored === 1 ? '' : 's'} stored`];
      if (totals) {
        parts.push(`${totals.active.toLocaleString()} sending`);
        parts.push(`${totals.manual.toLocaleString()} paused (manual)`);
      }
      if (unplaceable) parts.push(`${unplaceable.toLocaleString()} whose address did not match a parcel`);
      setHvNote({ text: parts.join(' · ') + '.' + (notes.length ? ' ' + notes.join(' ') : '') });
    } catch { setHvNote({ bad: true, text: 'The connection dropped part way through.' }); }
    setHvBusy('');
    await loadContacts();
  };

  const runActivitySync = async () => {
    setActBusy('Reading activity…'); setActNote(null);
    const sessionId = 'act-' + Date.now().toString(36);
    let cursor = '', from = '', stored = 0, read = 0, guard = 0;
    try {
      for (;;) {
        if (guard++ > 400) { setActNote({ bad: true, text: 'Stopped after 400 requests — something is looping.' }); break; }
        const res = await fetch('/api/realscout', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
          body: JSON.stringify({ action: 'sync_activity', cursor, from, sessionId }),
        });
        const j = await res.json();
        if (!j.ok) {
          setActNote({ bad: true, text: j.error === 'activity_table_missing'
            ? 'Run add_realscout_activity.sql in Supabase first.'
            : (j.error || 'The activity sync failed.') });
          setActBusy(''); return;
        }
        stored += j.stored || 0; read += j.read || 0;
        setActBusy(`Read ${read.toLocaleString()} events…`);
        if (j.paused === 'rate_limited') {
          setActBusy(`RealScout is pacing us — waiting ${j.retryAfter}s…`);
          await new Promise((r) => setTimeout(r, Math.min(Number(j.retryAfter) || 30, 60) * 1000));
        }
        if (j.done) break;
        cursor = j.cursor || ''; from = j.from || '';
      }

      setActBusy('Counting…');
      const res2 = await fetch('/api/realscout', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'rollup_activity' }),
      });
      const j2 = await res2.json();
      if (!j2.ok) { setActNote({ bad: true, text: j2.error || 'The counts could not be worked out.' }); setActBusy(''); return; }
      setActNote({ text: `${stored.toLocaleString()} event${stored === 1 ? '' : 's'} stored · counts set on ${j2.updated.toLocaleString()} contact${j2.updated === 1 ? '' : 's'}${j2.cleared ? `, cleared on ${j2.cleared}` : ''}.` });
    } catch { setActNote({ bad: true, text: 'The connection dropped part way through.' }); }
    setActBusy('');
    await loadContacts();
  };

  // Writes a tag onto these same contacts inside RealScout, 100 at a time,
  // so a list chosen here can be worked there too.
  const pushTags = async (mode) => {
    const set = exportSet();
    const name = tagName.trim();
    if (!name) { setTagNote({ bad: true, text: 'Type a tag name first.' }); return; }
    if (!set.length) { setTagNote({ bad: true, text: 'No contacts selected.' }); return; }
    const verb = mode === 'remove' ? 'Remove' : 'Add';
    if (!window.confirm(`${verb} the tag "${name}" ${mode === 'remove' ? 'from' : 'on'} ${set.length} contact${set.length === 1 ? '' : 's'} in RealScout?\n\nThis changes your RealScout account, not just this page.`)) return;

    setTagBusy(`${verb === 'Add' ? 'Tagging' : 'Untagging'}…`); setTagNote(null);
    const sessionId = 'tag-' + Date.now().toString(36);
    const CHUNK = 100;
    let changed = 0, missing = 0;
    try {
      for (let i = 0; i < set.length; i += CHUNK) {
        const part = set.slice(i, i + CHUNK);
        const res = await fetch('/api/realscout', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
          body: JSON.stringify({ action: 'push_tags', mode, tags: [name], ids: part.map((c) => c.id),
            sessionId, idempotencyKey: `${sessionId}-${i}` }),
        });
        const j = await res.json();
        if (!j.ok) { setTagNote({ bad: true, text: j.error || 'RealScout refused the change.' }); setTagBusy(''); await loadContacts(); return; }
        changed += j.changed || 0; missing += j.missing || 0;
        setTagBusy(`${Math.min(i + CHUNK, set.length)} of ${set.length}…`);
      }
      setTagNote({ text: `"${name}" ${mode === 'remove' ? 'removed from' : 'added to'} ${changed.toLocaleString()} contact${changed === 1 ? '' : 's'} in RealScout${missing ? ` · ${missing} not found there` : ''}.` });
    } catch { setTagNote({ bad: true, text: 'The connection dropped part way through.' }); }
    setTagBusy('');
    await Promise.all([loadContacts(), loadTagOptions()]);
  };

  const runSearch = (e) => { if (e) e.preventDefault(); loadContacts(); };

  if (accountLoading) return <p className="r-dim">Checking RealScout connection…</p>;

  if (!account?.ok) {
    const code = account?.error;
    return (
      <div className="r-connectbox">
        {code === 'not_configured' ? (
          <>
            <h2>Not connected yet</h2>
            <p>
              Create a token on RealScout's Integrations page with the <code>account:read</code> and <code>contacts:read</code> scopes,
              then add it to this project's <code>.env.local</code> file (never paste it here in chat):
            </p>
            <pre>REALSCOUT_API_TOKEN=your-token-here</pre>
            <p className="r-dim">Restart the dev server (or redeploy) after saving, then reload this page.</p>
          </>
        ) : account?.status === 401 ? (
          <>
            <h2>Token rejected</h2>
            <p>RealScout says this token is invalid or expired. Create a new one on the Integrations page and update <code>.env.local</code>.</p>
          </>
        ) : account?.status === 403 ? (
          <>
            <h2>Missing scope</h2>
            <p>This token doesn't have the scopes this page needs (<code>account:read</code>, <code>contacts:read</code>). Edit the token's scopes on RealScout's Integrations page.</p>
          </>
        ) : account?.status === 429 ? (
          <>
            <h2>Rate limited</h2>
            <p>RealScout asked to wait before trying again. Reload this page in a minute.</p>
          </>
        ) : (
          <>
            <h2>Couldn't connect</h2>
            <p className="r-dim">{JSON.stringify(account?.error)}</p>
          </>
        )}
      </div>
    );
  }

  const acct = account.account;
  return (
    <div className="r-contacts">
      <div className="r-connected">
        Connected as <b>{acct.full_name || acct.email}</b>
        {acct.cached_client_count != null && <> · {acct.cached_client_count} contacts in RealScout</>}
      </div>

      <div className="r-syncbar">
        <button className="r-syncbtn" onClick={runSync} disabled={syncing}>
          {syncing ? 'Syncing…' : 'Sync from RealScout'}
        </button>
        {syncing && syncProgress && (
          <span className="r-dim">
            {syncProgress.waiting
              ? `RealScout is pacing us — waiting ${syncProgress.waiting}s…`
              : `${syncProgress.synced.toLocaleString()} pulled${syncProgress.window ? ` · ${syncProgress.window}-day counts` : ''}…`}
          </span>
        )}
        {!syncing && (
          <span className="r-dim">
            {total > 0
              ? <>{total} synced{lastSyncedAt && <> · last synced {new Date(lastSyncedAt).toLocaleString()}</>}</>
              : 'Nothing synced yet — hit Sync to pull your contacts in.'}
          </span>
        )}
        <span className="r-spacer" />
        <button type="button" className="r-textbtn" onClick={runProbe} disabled={probing}
          title="Ask RealScout which fields it sends, and see which of them the sync keeps. Field names and counts only — no contact details.">
          {probing ? 'Asking RealScout…' : 'What does RealScout send?'}
        </button>
        <button type="button" className="r-textbtn" onClick={runHunt} disabled={probing}
          title="Tries RealScout's other endpoints and timeframe parameters, looking for the opens and clicks its own screen shows. Read-only.">
          Look for the activity counts
        </button>
      </div>

      <div className="r-import">
        <div className="r-importhead">
          <b>Activity from RealScout</b>
          <span className="r-dim">
            Reads the activity feed: listing views, saves, ratings, showing requests and
            <b>home value report views</b>, each with its date, going back a year. Alert
            emails received, opened and clicked come down with <b>Sync contacts</b> instead,
            for the last 30, 60 and 90 days. Both land in the filters above.
          </span>
        </div>

        <div className="r-importrow">
          <button type="button" className="r-syncbtn" onClick={runActivitySync} disabled={!!actBusy}>
            {actBusy || 'Sync activity from RealScout'}
          </button>
          <span className="r-dim">Picks up where the last run stopped.</span>
        </div>
        {actNote && (
          <div className={'r-importnote ' + (actNote.bad ? 'r-warn' : 'r-good')}>{actNote.text}</div>
        )}

        <div className="r-importhead">
          <b>Home value reports</b>
          <span className="r-dim">
            Which contacts are signed up for a home value report and how often it sends —
            monthly, quarterly, twice a year, yearly, or <b>manual</b>, which is RealScout&rsquo;s
            word for paused. Lands in the two filters above, next to the opens, so
            &ldquo;gets a monthly report and never opens anything&rdquo; is one search.
            Read-only: changing a schedule is still done in RealScout.
          </span>
        </div>

        <div className="r-importrow">
          <button type="button" className="r-syncbtn" onClick={runHvSync} disabled={!!hvBusy}>
            {hvBusy || 'Sync home value reports'}
          </button>
          <span className="r-dim">Reads them all; a re-run updates rather than duplicates.</span>
        </div>
        {hvNote && (
          <div className={'r-importnote ' + (hvNote.bad ? 'r-warn' : 'r-good')}>{hvNote.text}</div>
        )}

        <div className="r-tagpush">
          <div className="r-importhead">
            <b>Tag these contacts in RealScout</b>
            <span className="r-dim">
              Writes the tag onto {selected.size ? `the ${selected.size} selected` : `all ${matched.toLocaleString()} matching`} contact{(selected.size || matched) === 1 ? '' : 's'} in
              RealScout itself, so the same list can be worked there. Needs the token's
              <code>contacts:write</code> scope.
            </span>
          </div>
          <div className="r-importrow">
            <input placeholder="Tag name, e.g. Mail-Seller" value={tagName} maxLength={60}
              onChange={(e) => setTagName(e.target.value)} className="r-taginput" />
            <button type="button" className="r-syncbtn" onClick={() => pushTags('add')} disabled={!!tagBusy || !tagName.trim()}>
              {tagBusy || 'Add in RealScout'}
            </button>
            <button type="button" className="r-textbtn" onClick={() => pushTags('remove')} disabled={!!tagBusy || !tagName.trim()}>
              Remove it instead
            </button>
          </div>
          {tagNote && (
            <div className={'r-importnote ' + (tagNote.bad ? 'r-warn' : 'r-good')}>{tagNote.text}</div>
          )}
        </div>

        <div className="r-importhead r-importsplit">
          <b>Or upload counts from an export</b>
          <span className="r-dim">
            Rarely needed now: <b>Sync contacts</b> brings down alert emails received, opened
            and clicked for the last 30, 60 and 90 days. Use this only for a window RealScout's
            API will not count — it caps the look-back at 90 days — by setting
            <b>Activity Timeframe</b>, showing the Email Opens / Clicks columns, exporting,
            and uploading under that same time frame.
          </span>
        </div>

        <div className="r-importrow">
          <input type="file" accept=".csv,.tsv,.txt,text/csv" className="r-file"
            onChange={(e) => readActivityFile(e.target.files && e.target.files[0])} />
          <label className="r-minilabel">
            This export covers
            <select value={impWindow} onChange={(e) => setImpWindow(e.target.value)}>
              {IMPORT_WINDOWS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
              <option value="custom">Another number of days…</option>
            </select>
          </label>
          {impWindow === 'custom' && (
            <label className="r-minilabel">
              <input type="number" min="1" max="3650" step="1" className="r-min" placeholder="300"
                value={customDays} onChange={(e) => setCustomDays(e.target.value)} />
              days
            </label>
          )}
          <button type="button" className="r-syncbtn" disabled={!imp || !imp.rows.length || importing || !effectiveWindow}
            onClick={runActivityImport}>
            {importing
              ? (impProgress ? `Importing ${impProgress.done.toLocaleString()} of ${impProgress.total.toLocaleString()}…` : 'Importing…')
              : 'Import counts'}
          </button>
        </div>

        {imp && (
          <div className="r-importnote">
            <b>{imp.name}</b> — {imp.rows.length.toLocaleString()} contact
            {imp.rows.length === 1 ? '' : 's'} of {imp.totalDataRows.toLocaleString()} row
            {imp.totalDataRows === 1 ? '' : 's'}.
            {imp.countColumns.length
              ? <> Counts found: {imp.countColumns.map((c) => c.header).join(', ')}. These will be
                  stored as <b>{effectiveWindow ? windowLabel(effectiveWindow).toLowerCase() : '…'}</b> figures.</>
              : <> No count columns were found.</>}
            {imp.problems.map((t, i) => <div key={i} className="r-warn">{t}</div>)}
          </div>
        )}

        {impResult && (
          impResult.ok ? (
            <div className="r-importnote r-good">
              Imported {impResult.matched.toLocaleString()} contact
              {impResult.matched === 1 ? '' : 's'} for {windowLabel(impResult.window).toLowerCase()}
              {impResult.unmatched ? <> · {impResult.unmatched.toLocaleString()} row(s) matched no
                contact here — sync first if they are new in RealScout.</> : null}
              {impResult.counts?.length ? <> · {impResult.counts.length} count
                {impResult.counts.length === 1 ? '' : 's'} per contact.</> : null}
            </div>
          ) : (
            <div className="r-importnote r-warn">
              {impResult.error === 'metrics_missing'
                ? <>The database has no place to put these yet — run <code>add_realscout_metrics.sql</code> and <code>fix_realscout_view.sql</code> first.</>
                : impResult.error === 'table_missing'
                  ? 'The contacts table is missing — run add_realscout_contacts.sql first.'
                  : String(impResult.error || 'The import failed.')}
            </div>
          )
        )}
      </div>

      {probe && (
        <div className="r-probe">
          <div className="r-probehead">
            <b>What RealScout sends on a contact</b>
            <button type="button" className="r-textbtn" onClick={() => setProbe(null)}>Close</button>
          </div>
          {probe.hunt && probe.ok ? (
            <>
              <p className={Object.keys(probe.tried.find((t) => Object.keys(t.newNumbers || {}).length) || {}).length ? 'r-good' : 'r-dim'}>
                {probe.verdict}
              </p>
              <table className="r-probetable">
                <thead><tr><th>Tried</th><th>Path</th><th>Status</th><th>Numbers it gave that /contacts does not</th></tr></thead>
                <tbody>
                  {probe.tried.map((t, i) => {
                    const found = Object.keys(t.newNumbers || {});
                    return (
                      <tr key={i} className={found.length ? 'r-probewin' : undefined}>
                        <td>{t.what}</td>
                        <td><code>{t.path}</code></td>
                        <td>{t.ok ? t.status : <span className="r-dim">{t.status || 'failed'}</span>}</td>
                        <td>{found.length
                          ? found.map((k) => `${k}=${t.newNumbers[k]}`).join(', ')
                          : <span className="r-dim">—</span>}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </>
          ) : !probe.ok ? (
            <p className="r-err">
              {typeof probe.error === 'string' ? probe.error
                : probe.error?.message || 'RealScout would not answer.'}
              {probe.status ? ` (HTTP ${probe.status})` : ''}
            </p>
          ) : (
            <>
              <p className="r-dim">
                From {probe.contactsLookedAt} contact{probe.contactsLookedAt === 1 ? '' : 's'}.
                Top level: {probe.topLevel.join(', ')}.
                {' '}<b>{probe.dropped.length}</b> of {probe.fields.length} fields are not being stored.
              </p>
              <table className="r-probetable">
                <thead><tr><th>Field</th><th>Type</th><th>Sample</th><th>Stored?</th></tr></thead>
                <tbody>
                  {probe.fields.map((f) => (
                    <tr key={f.name} className={f.stored ? undefined : 'r-probedrop'}>
                      <td><code>{f.name}</code></td>
                      <td>{f.type}{f.keys ? ` {${f.keys.join(', ')}}` : ''}</td>
                      <td>{f.value === undefined ? <span className="r-dim">—</span> : String(f.value)}</td>
                      <td>{f.stored ? 'kept' : <b>dropped</b>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="r-dim">
                A sample is shown only where the field is a plain count, so nothing here
                identifies anyone.
              </p>
            </>
          )}
        </div>
      )}

      <form className="r-filters" onSubmit={runSearch}>
        <input placeholder="Name or email…" value={name} onChange={(e) => setName(e.target.value)} />
        <input placeholder="Street or city…" value={address} onChange={(e) => setAddress(e.target.value)} />
        <input placeholder="Zip(s)…" value={zip} onChange={(e) => setZip(e.target.value)}
          title="One or more ZIPs, separated by commas or spaces. Put a minus in front to leave one out: -92130 means everywhere else. ZIP+4 is matched on the first five digits." />
        <select value={minScore} onChange={(e) => setMinScore(e.target.value)}>
          <option value="">Any score</option>
          <option value="1">Score 1+ (any activity)</option>
          <option value="20">Score 20+</option>
          <option value="40">Score 40+</option>
          <option value="60">Score 60+ (most active)</option>
        </select>
        {/* Matched on the email address: it is the only field a person types
            the same way into both systems, and Real Geeks' second email
            (usually a spouse's) counts as the same lead. */}
        <select value={onRealGeeks} onChange={(e) => applyRealGeeks(e.target.value)}
          title="This page is always your RealScout leads. This narrows them to the ones that are also Real Geeks leads, or the ones that are not — matched on email address.">
          {RG_OPTIONS.map(([v, label]) => <option key={v || 'any'} value={v}>{label}</option>)}
        </select>
        {/* The home value report each contact is signed up for, read from
            RealScout. Sez's use for it, in his words: a lead who "is not
            opening emails and they receive monthly reports" gets moved to
            quarterly -- so this sits next to the activity filters, and the
            two together are the question. Changing a schedule is still done
            in RealScout; nothing here writes back to it. */}
        <select value={hvAlert} onChange={(e) => setHvAlert(e.target.value)}
          title="Whether this contact gets a home value report from RealScout, and whether it is sending or paused. RealScout calls a paused one Manual.">
          {HV_OPTIONS.map(([v, label]) => <option key={v || 'any'} value={v}>{label}</option>)}
        </select>
        <MultiSelect
          placeholder="Any report schedule"
          options={HV_SCHEDULES.map(([v, label]) => ({ value: v, label }))}
          selected={hvSchedules}
          onChange={setHvSchedules}
        />
        <select value={contactType} onChange={(e) => setContactType(e.target.value)}>
          <option value="">Any type</option>
          <option value="SELLER">Seller</option>
          <option value="BUYER">Buyer</option>
          <option value="BUYER_SELLER">Buyer &amp; Seller</option>
          <option value="OTHER">Other</option>
        </select>
        <MultiSelect
          placeholder="Any tag"
          options={tagOptions.map((t) => ({ value: t.tag, label: `${tagLabel(t.tag)} (${t.count})` }))}
          selected={tags}
          onChange={setTags}
        />
        {tags.length > 1 && (
          <select value={tagMode} onChange={(e) => setTagMode(e.target.value)} title="How to combine the selected tags">
            <option value="any">Any of these tags</option>
            <option value="all">All of these tags</option>
          </select>
        )}
        <button type="submit" className="r-searchbtn" disabled={loading}>{loading ? 'Searching…' : 'Search'}</button>
      </form>

      {/* Nurture state, on its own row rather than in the bar above: it is the
          one filter the page arrives with already set, so it has to be
          obvious why the count is 1,895 and not 2,607. */}
      <div className="r-nurture">
        <span className="r-nurturelabel">Nurture</span>
        {NURTURE_OPTIONS.map(([v, label, why]) => (
          <button key={v} type="button" title={why} aria-pressed={nurture.has(v)}
            className={'r-chip' + (nurture.has(v) ? ' on' : '')}
            onClick={() => toggleNurture(v)}>
            {label}
            <span className="r-chipcount">{(counts[v] || 0).toLocaleString()}</span>
          </button>
        ))}
        {nurture.size === 0 && <span className="r-dim">every status</span>}

        <span className="r-nurturedivider" />
        <span className="r-nurturelabel">Mailer</span>
        <button type="button" aria-pressed={mailableOnly} onClick={toggleMailable}
          className={'r-chip' + (mailableOnly ? ' on' : '')}
          title="Only the ones with a street address, city and ZIP — the ones a letter can actually reach. RealScout itself cannot filter on this.">
          Has a mailing address
          <span className="r-chipcount">{mailableCount.toLocaleString()}</span>
        </button>
      </div>

      <div className="r-activity">
        <span className="r-nurturelabel">Activity</span>
        <label className="r-minilabel">
          Last active
          <select value={activeWindow} onChange={(e) => pickWindow(e.target.value)}>
            {ACTIVE_WINDOWS.map(([v, label]) => <option key={v || 'any'} value={v}>{label}</option>)}
          </select>
        </label>

        {windows.length > 0 && (
          <>
            <span className="r-nurturedivider" />
            <label className="r-minilabel" title="Which export these counts came from. RealScout scopes them with its own Activity Timeframe, so each upload covers one window.">
              Counts from
              <select value={window_} onChange={(e) => pickCountWindow(e.target.value)}>
                {windows.map((w) => <option key={w} value={w}>{windowLabel(w)}</option>)}
              </select>
            </label>
            {countsAge && (
              <span className={countsAge.days > 30 ? 'r-warn' : 'r-dim'}
                title={`Counts last read ${countsAge.at.toLocaleString()}`}>
                {countsAge.days === 0 ? 'read today'
                  : countsAge.days === 1 ? 'read yesterday'
                  : `read ${countsAge.days} days ago`}
                {countsAge.days > 30 ? ' — export again' : ''}
              </span>
            )}
          </>
        )}

        {metrics.map((key) => (
          <label key={key} className="r-minilabel" title={`At least this many ${metricLabel(key).toLowerCase()}`}>
            {metricLabel(key)} ≥
            <input type="number" min="0" step="1" placeholder="any" className="r-min"
              value={mins[key] ?? ''} onChange={(e) => setMin(key, e.target.value)} />
          </label>
        ))}

        {!metrics.length && (
          <span className="r-dim">
            No counts synced yet — run <code>add_realscout_metrics.sql</code>, then Sync, and
            RealScout's opens, clicks and views appear here as filters.
          </span>
        )}

        {(activeWindow || anyMetricMinimum(mins)) && (
          <button type="button" className="r-textbtn" onClick={clearActivity}>Clear activity</button>
        )}
      </div>

      {error?.error === 'table_missing' ? (
        <div className="r-connectbox">
          <h2>One migration left to run</h2>
          <p>The <code>realscout_contacts</code> table doesn't exist yet. Run <code>add_realscout_contacts.sql</code> in the Supabase SQL editor, then hit Sync.</p>
        </div>
      ) : error ? (
        <p className="r-err">
          {error.error === 'realgeeks_unavailable'
            ? 'Could not read the Real Geeks list, so that filter could not be applied. Clear it to see the rest.'
            : error.status === 429 ? 'Rate limited — try again shortly.'
            : 'Could not load contacts.'}
        </p>
      ) : null}

      <div className="r-resultbar">
        <span>
          <b>{matched.toLocaleString()}</b> lead{matched === 1 ? '' : 's'} match
          {total > matched && <span className="r-dim"> of {total.toLocaleString()} synced</span>}
        </span>
        {onRealGeeks && (
          <button type="button" className="r-chip on" onClick={() => applyRealGeeks('')}
            title="Clear the Real Geeks filter">
            {onRealGeeks === 'yes' ? 'Also on Real Geeks' : 'Not on Real Geeks'} ✕
          </button>
        )}
        {rgInView > 0 && !onRealGeeks && (
          <button type="button" className="r-chip" onClick={() => applyRealGeeks('yes')}
            title="Show only the ones that are also Real Geeks leads">
            {rgInView.toLocaleString()} also on Real Geeks
          </button>
        )}
        {selected.size > 0 ? (
          <>
            <span className="r-selcount">{selected.size.toLocaleString()} selected</span>
            {selected.size < sorted.length && (
              <button type="button" className="r-textbtn" onClick={selectAllMatches}>
                Select all {sorted.length.toLocaleString()}
              </button>
            )}
            <button type="button" className="r-textbtn" onClick={clearSelection}>Clear</button>
          </>
        ) : matched > 0 && (
          <button type="button" className="r-textbtn" onClick={selectAllMatches}>Select all</button>
        )}
        <span className="r-spacer" />
        {matched > 0 && (
          <>
            <button type="button" className="r-exportbtn" onClick={exportMailing}
              title="Name, Address1, Address2, city, state, zip — the shape a mail house merges against">
              Export mailing list
            </button>
            <button type="button" className="r-exportbtn" onClick={() => exportMailingSplit('92130')}
              title="Two files from this same list: one for 92130, one for everywhere else, so each can carry its own card">
              Split 92130 / elsewhere
            </button>
            <button type="button" className="r-exportbtn" onClick={exportFull}
              title="Every column on screen, for a spreadsheet">
              Export all columns
            </button>
          </>
        )}
      </div>
      {exportNote && <p className="r-exportnote">{exportNote}</p>}

      <div className="r-viewbar">
        <div className="r-toggle">
          <button className={'r-togglebtn' + (view === 'table' ? ' on' : '')} onClick={() => setView('table')}>Table</button>
          <button className={'r-togglebtn' + (view === 'map' ? ' on' : '')} onClick={() => setView('map')}>Map</button>
        </div>
        {view === 'map' && (
          <>
            <span className="r-dim">{mappable.length} of {contacts.length} mapped</span>
            {needsGeocode > 0 && (
              <button className="r-syncbtn" onClick={runGeocode} disabled={geocoding}>
                {geocoding ? 'Geocoding…' : `Geocode ${needsGeocode} address${needsGeocode === 1 ? '' : 'es'}`}
              </button>
            )}
            {geocoding && geoProgress && <span className="r-dim">{geoProgress.done} done{geoProgress.remaining != null && `, ${geoProgress.remaining} left`}</span>}
          </>
        )}
      </div>

      {view === 'map' ? (
        <LeadsMap contacts={mappable} />
      ) : (
      <div className="r-tablewrap">
        <table className="r-table">
          <thead>
            <tr>
              <th className="r-check">
                <input type="checkbox" checked={pageAllSelected} onChange={togglePage}
                  aria-label="Select every lead on this page"
                  title="Select every lead on this page" />
              </th>
              <Th sortKey="name" label="Name" cls="r-name" sort={sort} dir={dir} onSort={setSorting} />
              <Th sortKey="address" label="Address" sort={sort} dir={dir} onSort={setSorting} />
              <Th sortKey="type" label="Type" sort={sort} dir={dir} onSort={setSorting} />
              <Th sortKey="email" label="Email" sort={sort} dir={dir} onSort={setSorting} />
              <Th sortKey="phone" label="Phone" sort={sort} dir={dir} onSort={setSorting} />
              <RealGeeksTh sort={sort} dir={dir} onSort={setSorting}
                value={onRealGeeks} onFilter={applyRealGeeks} />
              <Th sortKey="tags" label="Tags" sort={sort} dir={dir} onSort={setSorting} />
              <Th sortKey="hv" label="Home value report" sort={sort} dir={dir} onSort={setSorting} />
              <Th sortKey="scout_score" label="Scout Score" cls="r-r" sort={sort} dir={dir} onSort={setSorting} />
              <Th sortKey="last_active_at" label="Last active" sort={sort} dir={dir} onSort={setSorting} />
              <Th sortKey="rs_created_at" label="Created" sort={sort} dir={dir} onSort={setSorting} />
              <th />
            </tr>
          </thead>
          <tbody>
            {pageRows.map((c) => (
              <tr key={c.id} className={selected.has(c.id) ? 'r-on' : undefined}>
                <td className="r-check">
                  <input type="checkbox" checked={selected.has(c.id)} onChange={() => toggleOne(c.id)}
                    aria-label={'Select ' + ([c.first_name, c.last_name].filter(Boolean).join(' ') || 'this lead')} />
                </td>
                <td className="r-name">{[c.first_name, c.last_name].filter(Boolean).join(' ') || '—'}</td>
                <td className="r-addr">
                  {c.street || cityLine(c) ? (
                    <>
                      {c.street && <div>{c.street}</div>}
                      {cityLine(c) && <div className="r-addr2">{cityLine(c)}</div>}
                    </>
                  ) : '—'}
                </td>
                <td>{TYPE_LABEL[c.contact_type] || '—'}</td>
                <td>{c.email || '—'}</td>
                <td>{c.primary_mobile_phone || '—'}</td>
                <td>{c.on_realgeeks ? <span className="r-pill">Yes</span> : <span className="r-dim">—</span>}</td>
                <td className="r-tags" title={(c.tags || []).join(', ')}>
                  {(c.tags || []).length === 0 ? '—' : (
                    <>
                      {(c.tags || []).slice(0, SHOWN_TAGS).map(tagLabel).join(', ')}
                      {(c.tags || []).length > SHOWN_TAGS && <span className="r-more"> +{c.tags.length - SHOWN_TAGS}</span>}
                    </>
                  )}
                </td>
                {/* A contact can watch more than one home, so this is every
                    schedule they are on, not one. Paused ones are marked,
                    because "Monthly" and "Monthly, paused" are opposite
                    answers to "is this person being sent anything". */}
                <td title={c.hv_alert_count
                  ? `${c.hv_alert_count} home${c.hv_alert_count === 1 ? '' : 's'} watched`
                    + (c.hv_next_send_at ? `, next ${fmtDate(c.hv_next_send_at)}` : '')
                    + (c.hv_last_sent_at ? `, last sent ${fmtDate(c.hv_last_sent_at)}` : ', never sent')
                  : 'No home value report'}>
                  {!c.hv_alert_count ? <span className="r-dim">—</span> : (
                    <>
                      {(c.hv_schedules || []).map((v) => HV_LABELS[v] || v).join(', ') || '—'}
                      {c.hv_alert_count > 1 && <span className="r-more"> ×{c.hv_alert_count}</span>}
                      {c.hv_active_count === 0 && <span className="r-dim"> (paused)</span>}
                    </>
                  )}
                </td>
                <td className="r-r">{c.scout_score ?? '—'}</td>
                <td>{fmtDate(c.last_active_at)}</td>
                <td>{fmtDate(c.rs_created_at)}</td>
                <td>{c.realscout_url && <a className="r-link" href={c.realscout_url} target="_blank" rel="noopener">View ↗</a>}</td>
              </tr>
            ))}
            {!loading && contacts.length === 0 && !error && (
              <tr><td colSpan={13} className="r-dim">{total > 0 ? 'No contacts match those filters.' : 'Nothing synced yet.'}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      )}
      {view === 'table' && matched > 0 && (
        <div className="r-pager">
          <button onClick={() => setPage((n) => Math.max(n - 1, 0))} disabled={page === 0}>← Previous</button>
          <span className="r-dim">
            {(page * pageSize + 1).toLocaleString()}–{Math.min((page + 1) * pageSize, sorted.length).toLocaleString()}
            {' of '}{sorted.length.toLocaleString()}
          </span>
          <button onClick={() => setPage((n) => n + 1)} disabled={page >= lastPage}>Next →</button>
          <label className="r-pagesize">
            Rows
            <select value={pageSize} onChange={(e) => { setPageSize(Number(e.target.value)); setPage(0); }}>
              {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
        </div>
      )}
      {contacts.length >= 5000 && <p className="r-dim">Showing the first 5,000 matches — narrow the filters to see the rest.</p>}
    </div>
  );
}

// Checkbox dropdown for picking several tags at once. There are hundreds of
// RealScout tags, so the panel gets a type-to-search box.
function MultiSelect({ placeholder, options, selected, onChange }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const ref = useRef(null);
  const searchRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    setSearch('');
    const t = setTimeout(() => searchRef.current?.focus(), 0);
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => { document.removeEventListener('mousedown', onDoc); clearTimeout(t); };
  }, [open]);

  const toggle = (val) => {
    const next = new Set(selected);
    if (next.has(val)) next.delete(val); else next.add(val);
    onChange(Array.from(next));
  };

  const label = selected.length === 0 ? placeholder
    : selected.length === 1 ? (options.find((o) => o.value === selected[0])?.label || selected[0])
    : `${selected.length} tags`;

  const q = search.trim().toLowerCase();
  const filteredOptions = q ? options.filter((o) => o.label.toLowerCase().includes(q)) : options;

  return (
    <div className="r-multiselect" ref={ref}>
      <button type="button" className={'r-multiselectbtn' + (selected.length ? ' on' : '')} onClick={() => setOpen((o) => !o)}>
        {label}<span className="r-multiselectcaret">▾</span>
      </button>
      {open && (
        <div className="r-multiselectpanel">
          {options.length === 0 && <div className="r-multiselectempty">No tags yet — sync first.</div>}
          {options.length > 5 && (
            <input ref={searchRef} type="text" className="r-multiselectsearch" placeholder="Type to search…"
              value={search} onChange={(e) => setSearch(e.target.value)} onClick={(e) => e.stopPropagation()} />
          )}
          {selected.length > 0 && <button type="button" className="r-multiselectclear" onClick={() => onChange([])}>Clear</button>}
          {filteredOptions.length === 0 && options.length > 0 && <div className="r-multiselectempty">No matches.</div>}
          {filteredOptions.map((o) => (
            <label key={o.value} className="r-multiselectopt">
              <input type="checkbox" checked={selected.includes(o.value)} onChange={() => toggle(o.value)} />
              {o.label}
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

function LeadsMap({ contacts }) {
  const ref = useRef(null);
  const [status, setStatus] = useState('loading'); // loading | ok | noauth
  const builtRef = useRef(false);
  const mapRef = useRef(null);
  const infoRef = useRef(null);
  const markersRef = useRef([]);

  // Contacts in the same building geocode to one point and stack invisibly —
  // fan any such group into a small ring so every lead gets its own pin.
  const pts = useMemo(() => {
    const groups = new Map();
    for (const c of contacts) {
      const key = `${Number(c.lat).toFixed(5)},${Number(c.lng).toFixed(5)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
    const out = [];
    for (const group of groups.values()) {
      if (group.length === 1) {
        out.push({ ...group[0], _lat: Number(group[0].lat), _lng: Number(group[0].lng) });
        continue;
      }
      const baseLat = Number(group[0].lat), baseLng = Number(group[0].lng);
      const metersPerDegLat = 111320;
      const metersPerDegLng = 111320 * Math.cos((baseLat * Math.PI) / 180);
      const radius = 9 + Math.min(group.length, 14);
      group.forEach((c, i) => {
        const angle = (2 * Math.PI * i) / group.length;
        out.push({
          ...c,
          _lat: baseLat + (radius * Math.sin(angle)) / metersPerDegLat,
          _lng: baseLng + (radius * Math.cos(angle)) / metersPerDegLng,
        });
      });
    }
    return out;
  }, [contacts]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!MAPS_KEY) { setStatus('noauth'); return; }
    let cancelled = false;
    window.gm_authFailure = () => { if (!cancelled) setStatus('noauth'); };

    const ensureLoader = () => new Promise((resolve, reject) => {
      if (window.google?.maps?.importLibrary) { resolve(); return; }
      const existing = document.getElementById('gmaps-js');
      if (existing) { existing.addEventListener('load', () => resolve()); existing.addEventListener('error', reject); return; }
      const s = document.createElement('script');
      s.id = 'gmaps-js';
      s.src = `https://maps.googleapis.com/maps/api/js?key=${MAPS_KEY}&libraries=marker`;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => reject(Error('Google Maps could not load.'));
      document.head.append(s);
    });

    (async () => {
      try {
        await ensureLoader();
        if (cancelled || !ref.current || builtRef.current) return;
        builtRef.current = true;
        const g = window.google.maps;
        mapRef.current = new g.Map(ref.current, {
          mapTypeId: 'roadmap', mapTypeControl: true, streetViewControl: false, fullscreenControl: true,
          center: DEFAULT_CENTER, zoom: 11,
        });
        infoRef.current = new g.InfoWindow();
        if (!cancelled) setStatus('ok');
      } catch {
        if (!cancelled) setStatus('noauth');
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Markers live in their own pass so changing a filter actually redraws them.
  // Building them inside the map-creation effect meant the first set stuck
  // around forever: the filter updated the counts while the pins underneath
  // still showed everyone.
  useEffect(() => {
    if (status !== 'ok' || !mapRef.current) return;
    const g = window.google.maps;
    const map = mapRef.current;
    const info = infoRef.current;

    info?.close();
    for (const m of markersRef.current) m.setMap(null);
    markersRef.current = [];

    const bounds = new g.LatLngBounds();
    for (const c of pts) {
      const pos = { lat: c._lat, lng: c._lng };
      bounds.extend(pos);
      const { color, scale } = scoreStyle(c.scout_score);
      const marker = new g.Marker({
        position: pos, map,
        title: [c.first_name, c.last_name].filter(Boolean).join(' '),
        icon: { path: g.SymbolPath.CIRCLE, scale, fillColor: color, fillOpacity: 0.9, strokeColor: '#fff', strokeWeight: 2 },
      });
      marker.addListener('mouseover', () => {
        const name = [c.first_name, c.last_name].filter(Boolean).join(' ') || c.email || 'Contact';
        info.setContent(
          '<div style="font-family:sans-serif;max-width:230px;color:#1c2b33">' +
          '<div style="font-weight:700;font-size:14px">' + name + '</div>' +
          (c.street ? '<div style="font-size:12px;margin-top:2px">' + c.street + '</div>' : '') +
          (cityLine(c) ? '<div style="font-size:12px;color:#6a7a82">' + cityLine(c) + '</div>' : '') +
          '<div style="font-size:12px;margin-top:4px">Scout Score: <b>' + (c.scout_score ?? '—') + '</b></div>' +
          (c.contact_type ? '<div style="font-size:11.5px;color:#296190;margin-top:3px">' + (TYPE_LABEL[c.contact_type] || c.contact_type) + '</div>' : '') +
          '</div>'
        );
        info.open(map, marker);
      });
      if (c.realscout_url) marker.addListener('click', () => window.open(c.realscout_url, '_blank', 'noopener'));
      markersRef.current.push(marker);
    }
    if (pts.length) map.fitBounds(bounds, 48);
  }, [pts, status]);

  return (
    <div>
      {status === 'noauth' && <p className="r-err">Map couldn't load — check NEXT_PUBLIC_GOOGLE_MAPS_KEY.</p>}
      <div ref={ref} className="r-map" />
      <div className="r-legend">
        <span className="r-legendlabel">Scout Score</span>
        {SCORE_BANDS.map((b) => (
          <span key={b.label}><i style={{ background: b.color }} /> {b.label}</span>
        ))}
      </div>
    </div>
  );
}

const css = `
  .r-wrap { max-width: 1100px; margin: 0 auto; padding: 24px 16px 60px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a2630; }
  .r-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 20px; }
  .r-head h1 { font-size: 26px; margin: 0; }
  .r-headright { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
  .r-link { color: #296190; text-decoration: none; font-size: 14px; }
  .r-link:hover { text-decoration: underline; }
  .r-link.on { color: #1a2630; font-weight: 700; cursor: default; }
  .r-link.on:hover { text-decoration: none; }
  .r-me { font-size: 13px; color: #6a7a82; }
  .r-dim { color: #6a7a82; font-size: 14px; }
  .r-err { color: #8a2020; font-size: 14px; }

  .r-connectbox { background: #fbf6e9; border: 1px solid #e0cf8f; border-radius: 10px; padding: 20px 24px; max-width: 620px; }
  .r-connectbox h2 { margin: 0 0 8px; font-size: 18px; }
  .r-connectbox p { font-size: 14px; line-height: 1.5; }
  .r-connectbox code { background: #f1e9d2; padding: 1px 5px; border-radius: 4px; font-size: 13px; }
  .r-connectbox pre { background: #1a2630; color: #e7eef2; padding: 10px 14px; border-radius: 8px; font-size: 13px; overflow-x: auto; }

  .r-connected { font-size: 14px; margin-bottom: 14px; color: #2d4f36; }
  .r-filters { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 16px; }
  .r-filters input, .r-filters select { padding: 8px 10px; border: 1px solid #d3dade; border-radius: 8px; font-size: 14px; }
  .r-multiselect { position: relative; }
  .r-multiselectbtn { display: flex; align-items: center; gap: 6px; max-width: 240px; padding: 8px 10px; border: 1px solid #d3dade; border-radius: 8px; font-family: inherit; font-size: 14px; background: #fff; color: #1c2b33; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .r-multiselectbtn.on { border-color: #296190; color: #296190; background: #eaf2fa; }
  .r-multiselectcaret { margin-left: auto; font-size: 10px; color: #9aa4ab; }
  .r-multiselectpanel { position: absolute; top: calc(100% + 4px); left: 0; z-index: 20; min-width: 260px; max-height: 300px; overflow-y: auto; background: #fff; border: 1px solid #d3dade; border-radius: 8px; box-shadow: 0 8px 24px rgba(20,40,60,.14); padding: 6px; display: flex; flex-direction: column; }
  .r-multiselectopt { display: flex; align-items: center; gap: 8px; padding: 7px 8px; font-size: 13px; color: #1c2b33; cursor: pointer; border-radius: 5px; white-space: nowrap; }
  .r-multiselectopt:hover { background: #f5f9fc; }
  .r-multiselectopt input { cursor: pointer; }
  .r-multiselectclear { align-self: flex-end; background: none; border: 0; color: #296190; font-family: inherit; font-size: 11.5px; font-weight: 600; cursor: pointer; padding: 2px 6px; margin-bottom: 2px; }
  .r-multiselectsearch { position: sticky; top: 0; z-index: 1; width: 100%; box-sizing: border-box; padding: 7px 8px; margin-bottom: 4px; border: 1px solid #d3dade; border-radius: 6px; font-family: inherit; font-size: 13px; background: #fff; }
  .r-multiselectempty { padding: 8px; font-size: 12.5px; color: #9aa4ab; }
  .r-searchbtn { padding: 8px 18px; border: none; border-radius: 8px; background: #296190; color: #fff; font-size: 14px; cursor: pointer; }
  .r-searchbtn:disabled { opacity: .6; cursor: default; }

  .r-tablewrap { overflow-x: auto; border: 1px solid #e3e8ea; border-radius: 10px; }
  .r-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .r-table th, .r-table td { padding: 9px 12px; border-bottom: 1px solid #eef1f2; text-align: left; white-space: nowrap; }
  .r-table th { background: #f7f9fa; font-weight: 600; color: #46535a; }
  .r-table .r-r { text-align: right; }
  /* Tags are long, auto-generated and many — cap and wrap them so they can't
     push name/email/phone off the side of the table. */
  /* min-width, not max: the table layout squeezes these two wrapping columns
     to almost nothing otherwise, breaking a street address over four lines. */
  .r-table td.r-tags { white-space: normal; min-width: 190px; max-width: 260px; color: #46535a; }
  .r-table td.r-addr { white-space: normal; min-width: 190px; }
  .r-addr2 { color: #6a7a82; font-size: 12px; }
  .r-more { color: #8b979d; }
  /* Keep the person visible while scrolling the rest sideways. */
  /* The checkbox column is now the one pinned to the left edge, so the name
     column is pinned just past it rather than underneath it. */
  .r-table .r-check { width: 44px; padding-right: 0; position: sticky; left: 0; z-index: 1; background: #fff; }
  .r-table th.r-check { background: #f7f9fa; z-index: 2; }
  .r-table .r-check input { cursor: pointer; margin: 0; }
  .r-table .r-name { position: sticky; left: 44px; z-index: 1; background: #fff; }
  .r-table th.r-name { background: #f7f9fa; z-index: 2; }
  .r-table tr.r-on td { background: #f2f8fc; }
  .r-table tr.r-on td.r-name, .r-table tr.r-on td.r-check { background: #f2f8fc; }

  /* Sortable headers: a button that looks like the header text it replaces. */
  .r-table th.r-sortable { padding: 0; }
  .r-sortbtn { width: 100%; padding: 9px 12px; border: 0; background: none; font: inherit; font-weight: 600;
    color: #46535a; text-align: inherit; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; }
  .r-sortbtn:hover { color: #296190; }
  .r-sortbtn.on { color: #296190; }
  .r-arrow { font-size: 9px; }
  .r-table th.r-r .r-sortbtn { justify-content: flex-end; }

  /* The Real Geeks header carries its own filter, so the sort button and the
     chevron sit side by side and the menu hangs off the pair. */
  .r-table th.r-rgth { padding: 0; position: relative; }
  .r-rgwrap { display: inline-flex; align-items: center; }
  .r-rgwrap .r-sortbtn { width: auto; padding-right: 4px; }
  .r-filtbtn { border: 0; background: none; padding: 9px 10px 9px 2px; font-size: 10px; line-height: 1;
    color: #8b979d; font-family: inherit; cursor: pointer; }
  .r-filtbtn:hover { color: #296190; }
  .r-filtbtn.on { color: #296190; }
  .r-filtmenu { position: absolute; top: 100%; left: 0; z-index: 20; min-width: 200px; padding: 4px;
    border: 1px solid #d3dade; border-radius: 8px; background: #fff; box-shadow: 0 6px 20px rgba(20,40,55,.14); }
  .r-filtopt { display: flex; align-items: center; gap: 6px; width: 100%; padding: 7px 8px; border: 0;
    border-radius: 6px; background: none; font: inherit; font-weight: 400; font-size: 13px; color: #46535a;
    text-align: left; white-space: nowrap; cursor: pointer; }
  .r-filtopt:hover { background: #f1f5f8; }
  .r-filtopt.on { color: #296190; font-weight: 600; }
  .r-tick { width: 12px; color: #296190; }
  .r-chip.on { background: #296190; border-color: #296190; color: #fff; }
  .r-nurture { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 0 0 14px; }
  .r-nurturelabel { font-size: 13px; font-weight: 600; color: #5a6a72; }
  .r-nurturedivider { width: 1px; align-self: stretch; background: #e3e9ec; margin: 0 4px; }
  .r-activity { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin: 0 0 16px; }
  .r-minilabel { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: #5a6a72; }
  .r-minilabel select { font-size: 13px; padding: 4px 6px; border: 1px solid #d7dfe3; border-radius: 6px; background: #fff; }
  .r-min { width: 62px; font-size: 13px; padding: 4px 6px; border: 1px solid #d7dfe3; border-radius: 6px; }
  .r-activity code { background: #eef2f4; border-radius: 4px; padding: 1px 5px; font-size: 12px; }
  .r-import { border: 1px solid #e3e9ec; border-radius: 10px; padding: 12px 14px; margin: 0 0 16px; background: #fbfcfd; }
  .r-importhead { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; }
  .r-importhead .r-dim { font-size: 12.5px; line-height: 1.5; }
  .r-importrow { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
  .r-file { font-size: 13px; }
  .r-importnote { font-size: 13px; color: #44535b; margin-top: 10px; line-height: 1.5; }
  .r-importnote code { background: #eef2f4; border-radius: 4px; padding: 1px 5px; font-size: 12px; }
  .r-importhead code { background: #eef2f4; border-radius: 4px; padding: 1px 5px; font-size: 12px; }
  .r-tagpush { border-top: 1px solid #e3e9ec; margin-top: 14px; padding-top: 14px; }
  .r-importsplit { border-top: 1px solid #e3e9ec; margin-top: 14px; padding-top: 14px; }
  .r-taginput { padding: 7px 10px; border: 1px solid #ccd6da; border-radius: 7px; font-size: 14px; min-width: 220px; }
  .r-good { color: #1f6b43; }
  .r-warn { color: #8a5a12; margin-top: 4px; }
  .r-probe { border: 1px solid #e3e9ec; border-radius: 10px; padding: 12px 14px; margin: 0 0 16px; background: #fbfcfd; }
  .r-probehead { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
  .r-probetable { border-collapse: collapse; width: 100%; font-size: 13px; margin: 8px 0; }
  .r-probetable th, .r-probetable td { text-align: left; padding: 5px 10px; border-bottom: 1px solid #eef2f4; }
  .r-probetable th { color: #5a6a72; font-size: 12.5px; }
  .r-probetable code { background: #eef2f4; border-radius: 4px; padding: 1px 5px; }
  .r-probedrop td { background: #fdf7ec; }
  .r-probewin td { background: #edf7f0; }
  .r-chipcount { margin-left: 6px; opacity: .72; font-variant-numeric: tabular-nums; }

  .r-resultbar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin: 4px 0 12px;
    font-size: 14px; color: #46535a; }
  .r-resultbar .r-spacer { flex: 1; }
  .r-selcount { padding: 3px 10px; border-radius: 999px; background: #296190; color: #fff; font-size: 13px; }
  .r-chip { padding: 3px 10px; border: 1px solid #cfe0ec; border-radius: 999px; background: #eef5fa;
    color: #28526f; font-size: 13px; font-family: inherit; cursor: pointer; }
  .r-chip:hover { border-color: #296190; }
  .r-textbtn { border: 0; background: none; padding: 0; color: #296190; font-size: 13px; font-family: inherit;
    cursor: pointer; text-decoration: underline; }
  .r-exportbtn { padding: 7px 14px; border: 1px solid #d3dade; border-radius: 8px; background: #fff;
    color: #296190; font-size: 13px; font-family: inherit; cursor: pointer; }
  .r-exportbtn:hover { border-color: #296190; }
  .r-exportnote { margin: 0 0 12px; padding: 8px 12px; border-radius: 8px; background: #eef5fa;
    color: #28526f; font-size: 13px; }
  .r-pill { display: inline-block; padding: 2px 8px; border-radius: 999px; background: #e8f3ea;
    color: #2d6a3d; font-size: 12px; }

  .r-pager { display: flex; align-items: center; gap: 12px; margin-top: 14px; }
  .r-pager button { padding: 7px 14px; border: 1px solid #d3dade; border-radius: 8px; background: #fff;
    color: #46535a; font-size: 13px; font-family: inherit; cursor: pointer; }
  .r-pager button:disabled { opacity: .45; cursor: default; }
  .r-pagesize { display: inline-flex; align-items: center; gap: 6px; margin-left: 4px; color: #69757c; font-size: 13px; }
  .r-pagesize select { padding: 4px 6px; border: 1px solid #d3dade; border-radius: 6px; background: #fff;
    color: #46535a; font-size: 13px; font-family: inherit; }

  .r-viewbar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
  .r-toggle { display: inline-flex; border: 1px solid #d3dade; border-radius: 8px; overflow: hidden; }
  .r-togglebtn { padding: 7px 16px; border: none; background: #fff; cursor: pointer; font-size: 14px; color: #46535a; }
  .r-togglebtn.on { background: #296190; color: #fff; }
  .r-map { height: 560px; width: 100%; border: 1px solid #e3e8ea; border-radius: 10px; }
  .r-legend { display: flex; gap: 14px; flex-wrap: wrap; align-items: center; margin-top: 10px; font-size: 12px; color: #6a7a82; }
  .r-legendlabel { font-weight: 600; color: #46535a; }
  .r-legend span { display: inline-flex; align-items: center; gap: 6px; }
  .r-legend i { width: 10px; height: 10px; border-radius: 50%; display: inline-block; }

  .r-syncbar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
  .r-syncbtn { padding: 8px 16px; border: 1px solid #d3dade; border-radius: 8px; background: #fff; cursor: pointer; font-size: 14px; }
  .r-syncbtn:disabled { opacity: .6; cursor: default; }
`;
