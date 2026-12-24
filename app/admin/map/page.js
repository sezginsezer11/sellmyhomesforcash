'use client';

import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { supabaseBrowser } from '../../../lib/supabase-browser';
// The same profile the Parcels page opens. Sez asked for a pin's profile to
// open over the map rather than sending him to Parcels to find the home again.
import { ParcelDetail, ParcelProfileStyle } from '../../../components/admin/ParcelProfile';
import CommunityMapPicker, { CommunityPickerStyle } from '../../../components/admin/CommunityMapPicker';
import { fmtApn } from '../../../lib/admin-format';

// ===== Map view =====
//
// Every home in the farm as a pin, coloured by which list it is on, with the
// switches and filters down the left and the home's own profile one click away.
//
// HOW IT STAYS FAST WITH 31,163 PINS
//
// Two decisions, and they are the whole trick:
//
//  1. The points arrive in ONE request and never again. /api/farm?map=1 reads
//     public.parcel_map_points -- a stored list built for exactly this -- and
//     sends about 2 MB of arrays. Every filter on this page is then applied in
//     the browser over that array, so ticking a box redraws in a frame instead
//     of waiting on a query. Nothing here refetches except the Reload button.
//
//  2. Only what is in view is drawn, and near neighbours are drawn as one.
//     On every map idle the points inside the viewport are bucketed into a
//     grid of 54-pixel cells; a cell with more than one home becomes a numbered
//     cluster. That keeps the number of live Google markers in the low
//     hundreds whatever the zoom, which is what the browser actually cares
//     about -- 31,163 markers is a locked tab.
//
// Markers are pooled and reassigned rather than created and thrown away: a pan
// reuses the same objects, so panning does not allocate.
//
// WHEN THIS NEEDS REPLACING: at roughly 200,000 homes the single payload stops
// being reasonable. The endpoint already takes ?zip= and ?community= to narrow
// it in the database; the real answer at that size is to load by viewport.
// Both are noted beside MAP_CAP in app/api/farm/route.js.

const MAPS_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY;

// Carmel Valley, with Del Mar, Rancho Santa Fe and Fairbanks Ranch around it.
const DEFAULT_CENTER = { lat: 32.9595, lng: -117.2265 };
const DEFAULT_ZOOM = 12;

// The four lists a home can be on, in the order the stored list ranks them --
// see the CASE in add_parcel_map_points.sql. A home gets ONE of these, the
// highest it qualifies for, so the four counts add up to the number of homes
// and turning a switch off can never leave a pin behind under a colour it was
// not counted in.
const BUCKETS = [
  {
    key: 'optout',
    label: 'Opted out or bounced',
    color: '#8a2020',
    hint: 'Archived in RealScout, or unsubscribed or bounced in Mailchimp. Blocked per home, not per address: one archived person blocks the house. Untick it and these homes go, whichever other box matches them -- the one thing this map must not do is show a blocked home as free to work.',
  },
  {
    key: 'realscout',
    label: 'RealScout',
    color: '#296190',
    hint: 'A RealScout contact points at this home, or the home is in the RealScout upload. Matched by lib/leadmatch.js, the same match the Main Database shows.',
  },
  {
    key: 'realgeeks',
    label: 'Real Geeks',
    color: '#6b3fa0',
    hint: 'A Real Geeks lead points at this home.',
  },
  {
    key: 'mailchimp',
    label: 'Mailchimp',
    color: '#b45309',
    hint: 'Someone at this home is in the Mailchimp audience.',
  },
  {
    key: 'none',
    label: 'Not in our systems',
    color: '#1c5b34',
    hint: 'Not in RealScout, Real Geeks or Mailchimp, and not in the RealScout upload. The bulk of the farm: homes nobody has been contacted at yet.',
  },
];

const BUCKET_BY_KEY = Object.fromEntries(BUCKETS.map((b) => [b.key, b]));

// The order the panel LISTS them in, which is deliberately not the order of
// the array above. Each pin carries its bucket as an INDEX into that array,
// assigned by BUCKETS in app/api/farm/route.js: reordering it would silently
// recolour and rename every pin on the map. Sez asked on 2026-12-23 for
// "Opted out or bounced" at the bottom of the list, so the list is reordered
// here and the wire format is left alone.
const BUCKET_ROWS = ['realscout', 'realgeeks', 'mailchimp', 'none', 'optout']
  .map((k) => BUCKET_BY_KEY[k]);

// How the panel opens. Sez asked for the four systems on and "Opted out or
// bounced" off, so a blocked home is out of the way until it is asked for.
// This is also what the reset button goes back to -- the page's starting
// state, not "everything on", which was never a state the page opened in.
const START_SYSTEMS = { realscout: true, realgeeks: true, mailchimp: true, none: true, optout: false };
const START_ZIPS = ['92130'];

// Which bit of the flags integer is which. Must stay in step with flagsOf() in
// app/api/farm/route.js -- they are two halves of one wire format.
// The farm is these four ZIPs and has been since it was built. They are a
// fixed list rather than something read from the data, so the ticks are the
// same four in the same order however the pins come back.
const FARM_ZIPS = ['92130', '92067', '92014', '92091'];

// Our own labels. The property types are the three the pin list actually
// holds, read from the data rather than guessed, and they arrive as a
// dictionary index.
const CONTACT_OPTIONS = [
  ['has_owner',          'A name on title'],
  ['has_phone',          'A phone number'],
  ['has_callable_phone', 'A number you may call'],
  ['has_email',          'An email address'],
];
// A key beginning with "-" is an exclusion: the home must NOT have that flag.
// Sez asked for these on 2026-12-23 -- "not on realscout, not on realgeeks,
// not in mailchimp, ubsubscribed mailchimp, etc." The Main Database already
// had them, so the labels and the leading "-" are copied from its own list
// rather than invented, and the two pages now say the same words.
//
// The three do-not-add states are NOT opposites of anything above them, which
// is why they are their own ticks: a home with no Mailchimp contact is also
// not subscribed, and reading one as the other would sweep 12,185 homes in
// 92130 into an answer about 204.
const LEAD_OPTIONS = [
  ['has_realscout',            'A RealScout contact'],
  ['-has_realscout',           'Not in RealScout'],
  ['has_realgeeks',            'In Real Geeks'],
  ['-has_realgeeks',           'Not in Real Geeks'],
  ['has_mailchimp',            'In Mailchimp'],
  ['-has_mailchimp',           'Not in Mailchimp'],
  ['has_mailchimp_open',       'Opened a Mailchimp email'],
  ['has_mailchimp_subscribed', 'Subscribed in Mailchimp'],
  ['has_realgeeks_subscribed', 'Subscribed in Real Geeks'],
  ['rs_archived',              'Archived on RealScout'],
  ['mc_unsubscribed',          'Unsubscribed in Mailchimp'],
  ['mc_bounced',               'Mailchimp address bounced'],
  ['has_value_interest',       'Asked what it is worth'],
  ['failed_to_sell',           'Listed and did not sell'],
  ['sold',                     'Listed and sold'],
  ['sold_still_mc',            'Sold, still on Mailchimp'],
];

// The three that only ever describe a blocked home. Ticking one while the
// "Opted out or bounced" layer is off asks for homes that layer is hiding,
// and the answer would be an empty map with nothing saying why. Checked: of
// the 204 homes unsubscribed in Mailchimp in 92130, every single one is in
// that layer, so the answer really would be nothing.
const BLOCKED_ONLY = ['rs_archived', 'mc_unsubscribed', 'mc_bounced'];

// Sez asked on 2026-12-23 to type a number of days for opens and clicks
// "instead of 30-60-90 so i can pick as long as i want", the way visits
// already works.
//
// Visits can honour that because every visit is a dated row, so any window is
// a real count. Opens and clicks cannot: they are RealScout's own running
// totals on the contact, and the sync stores three snapshots of them, at 30,
// 60 and 90 days. RealScout's API would answer any window from 1 to 90 -- see
// clampWindow in lib/realscout/activity.js -- but only when asked at sync
// time, one call per contact, so nothing beyond those three snapshots is in
// the database to filter on. Over 90 days nothing can answer at all: 90 is
// RealScout's own cap, and we keep no day-by-day history to add up.
//
// So the box takes any number and the page says which snapshot answered it,
// rather than relabelling a 90-day count as 300 days. Nearest wins, and a tie
// goes to the longer window.
const ALERT_SNAPSHOTS = [30, 60, 90];
function snapshotFor(days) {
  const n = Math.round(Number(days));
  if (!Number.isFinite(n) || n <= 0) return 90;
  let best = ALERT_SNAPSHOTS[0];
  for (const w of ALERT_SNAPSHOTS) {
    if (Math.abs(w - n) <= Math.abs(best - n)) best = w;
  }
  return best;
}

// Ticking a thing drops its opposite, the way the Main Database's own list
// does. Holding both is not a narrower question, it is an impossible one --
// the positive says the home must have the flag and the exclusion says it
// must not -- and the map would simply empty with nothing saying why.
function dropOpposite(prev, next) {
  let out = next;
  for (const added of next.filter((v) => !prev.includes(v))) {
    const opposite = added[0] === '-' ? added.slice(1) : '-' + added;
    out = out.filter((v) => v !== opposite);
  }
  return out;
}
// RealScout's own score, 0 to 80 on 1,417 homes. "No score" is its own answer
// and is NOT a score of nought -- 719 homes are scored exactly nought, so the
// two have to be asked for separately or half the scored homes get lost in the
// unscored ones.
const RS_SCORE_BANDS = [
  ['', 'Any RealScout score'],
  ['has', 'Has a RealScout score'],
  ['none', 'No RealScout score'],
  ['1', 'RealScout 1 or more'],
  ['20', 'RealScout 20 or more'],
  ['40', 'RealScout 40 or more'],
  ['60', 'RealScout 60 or more'],
];

const OCCUPANCY_OPTIONS = [
  ['',          'Any'],
  ['elsewhere', 'Owner lives elsewhere'],
  ['here',      'Owner lives there'],
  ['unknown',   'Not known'],
];

const FLAG = {
  has_owner: 1,
  has_phone: 2,
  has_email: 4,
  has_realscout: 8,
  has_realgeeks: 16,
  has_mailchimp: 32,
  has_mailchimp_open: 64,
  rs_archived: 128,
  mc_unsubscribed: 256,
  mc_bounced: 512,
  nb_valid: 1024,
  nb_invalid: 2048,
  nb_catchall: 4096,
  nb_unknown: 8192,
  nb_disposable: 16384,
  nb_unchecked: 32768,
  has_callable_phone: 65536,
  has_mailchimp_subscribed: 131072,
  has_realgeeks_subscribed: 262144,
  has_value_interest: 524288,
  failed_to_sell: 1048576,
  // Occupancy needs two bits because it has three answers. occ_known says the
  // MLS has one, occ_elsewhere says what it is. Neither set means nobody
  // knows, which is not the same as "the owner lives there" -- 12,406 of
  // 29,902 homes are in that state and must not filter as owner-occupied.
  occ_known: 2097152,
  occ_elsewhere: 4194304,
  in_rs_upload: 8388608,
  sold: 16777216,
  // The contact who was at this address before it sold is still subscribed.
  sold_still_mc: 33554432,
  // ...and that same person opened an email. Its own bit because the pair of
  // ticks below must mean the seller opened, not anyone at the address.
  sold_still_mc_opened: 67108864,
};

// Which of Sez's systems a home is in. Membership, not colour: a home in both
// RealScout and Mailchimp is in both, and ticking either shows it.
//
// RealScout counts the upload as well as a matched contact -- a home that has
// been sent to RealScout is in RealScout whether or not a contact has come
// back pointing at it yet.
const SYSTEM = {
  realscout: (f) => (f & (FLAG.has_realscout | FLAG.in_rs_upload)) !== 0,
  realgeeks: (f) => (f & FLAG.has_realgeeks) !== 0,
  mailchimp: (f) => (f & FLAG.has_mailchimp) !== 0,
};
// Blocked per home, not per address: one archived person blocks the house.
const isBlocked = (f) => (f & (FLAG.rs_archived | FLAG.mc_unsubscribed | FLAG.mc_bounced)) !== 0;
// In none of them, and not in the upload either -- which SYSTEM.realscout
// already covers, so this is simply "none of the three".
const inNoSystem = (f) => !SYSTEM.realscout(f) && !SYSTEM.realgeeks(f) && !SYSTEM.mailchimp(f);

// The same words NeverBounce's verdicts go by everywhere else in the admin, in
// the same order the Parcels filter lists them.
const NB_OPTIONS = [
  ['nb_valid', 'Valid'],
  ['nb_invalid', 'Invalid'],
  ['nb_catchall', 'Catch-all'],
  ['nb_unknown', 'Unknown'],
  ['nb_disposable', 'Disposable'],
  ['nb_unchecked', 'Not checked'],
];

// Matches the Parcels tab's own bands, so a score filter means the same thing
// on both screens: a minimum, no ceiling -- "80+" has to keep matching a 93
// the day a rescore produces one.
const SCORE_BANDS = [
  ['', 'Any score'],
  ...Array.from({ length: 9 }, (_, i) => [String((i + 1) * 10), `${(i + 1) * 10}+`]),
  ['none', 'No score'],
];

const fmtMoney = (v) => (v == null ? null : '$' + Number(v).toLocaleString());
const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Where a pin goes when it is clicked. The Parcels tab holds the home profile
// -- owners, phones, emails, the PropStream record -- so the map does not
// rebuild it; ?q= finds the one home and ?open= tells that page to open its
// panel straight away.
//
// 256 homes in the farm have no APN, and their key is a short malformed one the
// export carried ("03716153"). Searching for that finds nothing -- it matches
// neither an APN nor an address -- so those are searched for by address
// instead, while ?open= still carries the key, which is what the Parcels row
// is keyed on either way.
const profileHref = (key, address) => {
  const q = /^\d{10}$/.test(key || '') ? key : (address || key || '');
  return '/admin/farm?q=' + encodeURIComponent(q) + '&open=' + encodeURIComponent(key || '');
};

export default function MapPage() {
  const [session, setSession] = useState(null);
  const [checking, setChecking] = useState(true);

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

  if (checking) return <div className="mp-boot"><p>Loading…</p><style>{css}</style></div>;
  if (!session) return (
    <div className="mp-boot"><p>Please <a href="/admin">sign in</a> first.</p><style>{css}</style></div>
  );
  return <MapView token={session.access_token} email={session.user.email} />;
}

function MapView({ token, email }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');

  // ---- what is switched on ----
  const [on, setOn] = useState(START_SYSTEMS);
  const [communities, setCommunities] = useState([]);   // chosen names
  const [scoreBand, setScoreBand] = useState('');
  const [nb, setNb] = useState([]);                     // chosen verdict keys, ORed
  const [opener, setOpener] = useState('');             // '' | 'yes' | 'no'
  const [menuOpen, setMenuOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  // The boundary rings, fetched once and kept. Only the chosen communities are
  // drawn, so this is the whole set and the drawing picks from it.
  const [shapes, setShapes] = useState(null);
  // Which group card is open: one at a time, since a column of everything at
  // once is the thing this panel is fixing.
  const [openGroup, setOpenGroup] = useState('');
  // The Filters switch. Off suspends every filter below it WITHOUT clearing
  // them, so "show me everything for a moment" is one tap and one tap back.
  // Clearing is the button at the bottom, and is a different intention.
  const [filtersLive, setFiltersLive] = useState(true);
  const [subTypes, setSubTypes] = useState([]);
  const [sqftMin, setSqftMin] = useState('');
  const [sqftMax, setSqftMax] = useState('');
  const [builtFrom, setBuiltFrom] = useState('');
  const [builtTo, setBuiltTo] = useState('');
  const [beds, setBeds] = useState('');
  const [baths, setBaths] = useState('');
  const [priceMin, setPriceMin] = useState('');
  const [priceMax, setPriceMax] = useState('');
  const [offFrom, setOffFrom] = useState('');
  const [offTo, setOffTo] = useState('');
  const [contacts, setContacts] = useState([]);
  const [leads, setLeads] = useState([]);
  const [occupancy, setOccupancy] = useState('');
  const [rsScore, setRsScore] = useState('');
  // Opens and clicks come as a total over a window RealScout chooses, so the
  // window is a choice. Visits are dated, so their window is typed.
  const [opensMin, setOpensMin] = useState('');
  const [opensWin, setOpensWin] = useState('90');
  const [clicksMin, setClicksMin] = useState('');
  const [clicksWin, setClicksWin] = useState('90');
  const [visitsMin, setVisitsMin] = useState('');
  const [visitsDays, setVisitsDays] = useState('90');
  // Mailers. 0 is a real answer and the common one, so an empty box and a
  // typed 0 are not the same thing.
  const [mailMin, setMailMin] = useState('');
  const [mailMax, setMailMax] = useState('');
  const [mailCampaign, setMailCampaign] = useState('');
  const [mailedFrom, setMailedFrom] = useState('');
  const [mailedTo, setMailedTo] = useState('');
  // 92130 alone to begin with, as Sez asked. The other three are a tick away,
  // and the pins for all four are already loaded, so ticking one costs nothing.
  const [zipsOn, setZipsOn] = useState(START_ZIPS);
  const [selected, setSelected] = useState(null);       // the home whose card is open
  // The home profile, opened over the map. The map holds only eight fields a
  // pin needs, so the row the profile wants is fetched when it opens -- the
  // same row the Parcels page would have handed it, from the same endpoint.
  const [profile, setProfile] = useState(null);         // { key, address, row, loading, err }

  const flyToRef = useRef(null);   // set by the map, called by the search and the list

  const load = useCallback(async () => {
    setLoading(true); setErr('');
    try {
      const res = await fetch('/api/farm?map=1', { headers: { Authorization: 'Bearer ' + token } });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not load the map.');
      setData(json);
    } catch (e) {
      setErr(e.message || 'Could not load the map.');
      setData(null);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const points = data?.points || null;
  const communityNames = data?.communities || [];
  const zipNames = data?.zips || [];
  const subTypeNames = data?.sub_types || [];

  // ---- the filters, applied over the loaded array ----
  //
  // ONE predicate, built once and used three times, rather than the same test
  // written out beside each count: the switches, the community counts and the
  // pins have to agree about what a filter means, and three copies of a test
  // is three chances for them to stop agreeing.
  //
  // `skip` leaves one dimension out, which is what makes the counts honest.
  // The number beside a switch is how many homes it would put on the map under
  // everything else that is ticked, so it is counted with the switches
  // themselves skipped; a community's count is counted with the community
  // choice skipped, for the same reason.
  //
  // All of it is a loop over plain numbers -- 31,163 points cost well under a
  // millisecond -- which is why every control on this page is instant and
  // nothing here goes back to the server.
  const test = useCallback((skip) => {
    const live = filtersLive;
    // The five boxes. Opted out is a gate rather than an includer: ticked it
    // lets those homes through, unticked it removes them whatever else matches.
    // The other four are ORed -- a home in two systems shows if either is
    // ticked, because it really is in both.
    const showBlocked = on.optout !== false;
    const sysOn = { realscout: on.realscout !== false, realgeeks: on.realgeeks !== false,
      mailchimp: on.mailchimp !== false, none: on.none !== false };
    let commSet = null;
    if (communities.length) {
      // Communities as an index set, so the test is an integer lookup rather
      // than a string compare per point.
      commSet = new Set();
      for (const name of communities) {
        const i = communityNames.indexOf(name);
        if (i >= 0) commSet.add(i);
      }
    }
    // The same index trick as communities: the ticked ZIPs become a set of
    // indexes into the payload's ZIP list, so the test is an integer lookup.
    // An empty set would hide every pin, which is why none ticked means all.
    let zipSet = null;
    if (zipsOn.length && zipsOn.length < FARM_ZIPS.length) {
      zipSet = new Set();
      for (const z of zipsOn) {
        const i = zipNames.indexOf(z);
        if (i >= 0) zipSet.add(i);
      }
    }
    const nbMask = nb.reduce((m, k) => m | (FLAG[k] || 0), 0);
    // Contacts and leads are masks too. Contacts are ANDed -- "a phone AND an
    // email" is the list you can both ring and write to -- and leads are ORed,
    // matching how the Main Database treats each.
    const contactMask = contacts.reduce((m, k) => m | (FLAG[k] || 0), 0);
    // Positives keep their OR, which is what this list has always done and
    // what its note says. An exclusion cannot join that OR -- "not on
    // RealScout" OR "not in Mailchimp" is very nearly the whole farm, which
    // is not what anyone ticking both means. So exclusions are ANDed on top:
    // match any of the positives, and have none of the excluded flags.
    // "Sold, still on Mailchimp" with "Opened a Mailchimp email" beside it is
    // one question, not two: did the person who sold open an email. That is
    // 214 homes. Left as two ticks on an OR list it would read as "sold and
    // still subscribed, OR anyone here opened", which is thousands; ANDed as
    // plain bits it would be 232, counting 18 homes where the NEW owner is
    // the one opening. So the pair resolves to the single bit that asks the
    // real question, and both originals drop out.
    const pairAsked = leads.includes('sold_still_mc') && leads.includes('has_mailchimp_open');
    const asked = pairAsked
      ? [...leads.filter((k) => k !== 'sold_still_mc' && k !== 'has_mailchimp_open'),
         'sold_still_mc_opened']
      : leads;
    const leadMask = asked.reduce((m, k) => (k[0] === '-' ? m : m | (FLAG[k] || 0)), 0);
    const leadNotMask = asked.reduce((m, k) => (k[0] === '-' ? m | (FLAG[k.slice(1)] || 0) : m), 0);
    const subSet = subTypes.length ? new Set(subTypes.map((t) => subTypeNames.indexOf(t))) : null;
    const num = (v) => (v === '' || v == null ? null : Number(v));
    const sqLo = num(sqftMin), sqHi = num(sqftMax);
    const ybLo = num(builtFrom), ybHi = num(builtTo);
    const bdLo = num(beds), baLo = num(baths);
    const prLo = num(priceMin), prHi = num(priceMax);
    // The dates come over as whole days since 1970, so the box's date is
    // turned the same way once here rather than per pin.
    const day = (v) => { if (!v) return null; const t = Date.parse(v + 'T00:00:00Z');
      return Number.isNaN(t) ? null : Math.round(t / 86400000); };
    const offLo = day(offFrom), offHi = day(offTo);

    // RealScout engagement. The window picks which of the six numbers to read;
    // the visit cutoff is worked out once rather than per pin.
    const engagement = data?.engagement || {};
    const visits = data?.visits || {};
    const WIN = { 30: 0, 60: 1, 90: 2 };
    const opensIdx = WIN[snapshotFor(opensWin)] ?? 2;
    const clicksIdx = 3 + (WIN[snapshotFor(clicksWin)] ?? 2);
    const oMin = opensMin === '' ? null : Number(opensMin);
    const cMin = clicksMin === '' ? null : Number(clicksMin);
    const vMin = visitsMin === '' ? null : Number(visitsMin);
    const vDays = visitsDays === '' ? 90 : Number(visitsDays);
    const vCut = Math.floor(Date.now() / 86400000) - vDays;

    // Mailers. A home that has never been mailed is absent from the dictionary
    // entirely, and that absence IS a count of nought here -- unlike a missing
    // RealScout score, which is "not scored" and not a zero. The difference is
    // that a mailer either went out or it did not.
    const mailers = data?.mailers || {};
    const mMin = mailMin === '' ? null : Number(mailMin);
    const mMax = mailMax === '' ? null : Number(mailMax);
    const mailedLo = day(mailedFrom), mailedHi = day(mailedTo);
    // Which mailer, as its index in the list the payload carries.
    const campList = data?.campaigns || [];
    const campIdx = mailCampaign ? campList.findIndex((c) => c.id === mailCampaign) : -1;
    const wantNoScore = scoreBand === 'none';
    const scoreMin = wantNoScore || !scoreBand ? null : Number(scoreBand);
    return (p) => {
      if (skip !== 'bucket') {
        const f = p[6];
        if (isBlocked(f) && !showBlocked) return false;
        if (!((sysOn.realscout && SYSTEM.realscout(f))
          || (sysOn.realgeeks && SYSTEM.realgeeks(f))
          || (sysOn.mailchimp && SYSTEM.mailchimp(f))
          || (sysOn.none && inNoSystem(f)))) return false;
      }
      if (skip !== 'community' && commSet && !commSet.has(p[5])) return false;
      if (skip !== 'zip' && zipSet && !zipSet.has(p[8])) return false;
      // A score of 0 is a judgement and no score is the absence of one, so
      // "No score" is its own answer and is never swept into a band.
      if (wantNoScore) { if (p[4] != null) return false; }
      else if (scoreMin != null) { if (p[4] == null || p[4] < scoreMin) return false; }
      // ORed, like the Parcels tab: a home qualifies if ANY address on it came
      // back any of the ticked verdicts.
      if (nbMask && !(p[6] & nbMask)) return false;
      if (opener === 'yes' && !(p[6] & FLAG.has_mailchimp_open)) return false;
      // "Never opened one" is a statement about a Mailchimp contact, so it
      // only covers homes that have one. It used to mean "no open flag",
      // which in 92130 is 14,938 homes -- but 12,185 of those are not in
      // Mailchimp at all and have never been sent anything. The honest answer
      // is the 2,753 who were sent something and did not open it.
      if (opener === 'no'
        && (!(p[6] & FLAG.has_mailchimp) || (p[6] & FLAG.has_mailchimp_open))) return false;

      // Everything below the Filters switch. Off, they are skipped rather than
      // cleared, so the boxes still hold what was typed.
      if (live) {
        if (contactMask && (p[6] & contactMask) !== contactMask) return false;
        if (leadMask && !(p[6] & leadMask)) return false;
        // Inside the Filters switch with the mask it belongs to: both come
        // from the same tick list, so suspending the filters must suspend
        // the exclusions too, or half the control would stay live.
        if (leadNotMask && (p[6] & leadNotMask)) return false;

        if (occupancy === 'elsewhere' && !(p[6] & FLAG.occ_elsewhere)) return false;
        if (occupancy === 'here'
          && (!(p[6] & FLAG.occ_known) || (p[6] & FLAG.occ_elsewhere))) return false;
        if (occupancy === 'unknown' && (p[6] & FLAG.occ_known)) return false;

        // A home with no RealScout contact has no count at all, so a minimum
        // cannot be met by it. Absent is not nought: 28,425 homes have no
        // contact, and a contact that has opened nothing is a real nought.
        if (oMin != null) {
          const e = engagement[p[0]];
          if (!e || e[opensIdx] < oMin) return false;
        }
        if (cMin != null) {
          const e = engagement[p[0]];
          if (!e || e[clicksIdx] < cMin) return false;
        }
        if (vMin != null) {
          const days = visits[p[0]];
          if (!days) return false;
          // The list is newest first, so this stops at the first visit older
          // than the cutoff rather than walking every visit of the home.
          let n = 0;
          for (const d of days) { if (d < vCut) break; n += 1; }
          if (n < vMin) return false;
        }

        if (campIdx >= 0) {
          const m = mailers[p[0]];
          if (!m || !m[2] || !m[2].includes(campIdx)) return false;
        }
        if (mMin != null || mMax != null || mailedLo != null || mailedHi != null) {
          const m = mailers[p[0]];
          const n = m ? m[0] : 0;
          if (mMin != null && n < mMin) return false;
          if (mMax != null && n > mMax) return false;
          if (mailedLo != null || mailedHi != null) {
            const last = m ? m[1] : null;
            if (last == null) return false;
            if (mailedLo != null && last < mailedLo) return false;
            if (mailedHi != null && last > mailedHi) return false;
          }
        }

        if (rsScore) {
          const v = p[16];
          if (rsScore === 'has' && v == null) return false;
          if (rsScore === 'none' && v != null) return false;
          if (rsScore !== 'has' && rsScore !== 'none'
            && (v == null || v < Number(rsScore))) return false;
        }

        if (subSet && !subSet.has(p[9])) return false;

        // A home with no figure is not nought. Asking for 2,000 sqft and up
        // cannot answer with a home whose size nobody has recorded, so a null
        // is excluded by a bound rather than counted as under it. Most of the
        // farm is in that position: these come from the MLS, which has sizes
        // for 14,565 of 29,656 pins.
        if (sqLo != null && (p[10] == null || p[10] < sqLo)) return false;
        if (sqHi != null && (p[10] == null || p[10] > sqHi)) return false;
        if (ybLo != null && (p[11] == null || p[11] < ybLo)) return false;
        if (ybHi != null && (p[11] == null || p[11] > ybHi)) return false;
        if (bdLo != null && (p[12] == null || p[12] < bdLo)) return false;
        if (baLo != null && (p[13] == null || p[13] < baLo)) return false;
        if (prLo != null && (p[14] == null || p[14] < prLo)) return false;
        if (prHi != null && (p[14] == null || p[14] > prHi)) return false;
        if (offLo != null && (p[15] == null || p[15] < offLo)) return false;
        if (offHi != null && (p[15] == null || p[15] > offHi)) return false;
      }
      return true;
    };
  }, [communityNames, on, communities, zipsOn, zipNames, scoreBand, nb, opener,
    filtersLive, contacts, leads, occupancy, rsScore, subTypes, subTypeNames,
    data, opensMin, opensWin, clicksMin, clicksWin, visitsMin, visitsDays,
    mailMin, mailMax, mailCampaign, mailedFrom, mailedTo,
    sqftMin, sqftMax, builtFrom, builtTo, beds, baths,
    priceMin, priceMax, offFrom, offTo]);

  const filtered = useMemo(() => {
    if (!points) return [];
    const ok = test(null);
    const out = [];
    for (let i = 0; i < points.length; i++) if (ok(points[i])) out.push(points[i]);
    return out;
  }, [points, test]);

  // Counted by MEMBERSHIP, not by colour. A home in RealScout and Mailchimp
  // adds one to each, so these five do not add up to the farm -- which is the
  // honest answer to "how many homes are in Mailchimp" and the reason the old
  // one-colour-each counting could not be reused.
  const bucketCounts = useMemo(() => {
    const counts = { optout: 0, realscout: 0, realgeeks: 0, mailchimp: 0, none: 0 };
    if (!points) return counts;
    const ok = test('bucket');
    for (const p of points) {
      if (!ok(p)) continue;
      const f = p[6];
      if (isBlocked(f)) counts.optout += 1;
      if (SYSTEM.realscout(f)) counts.realscout += 1;
      if (SYSTEM.realgeeks(f)) counts.realgeeks += 1;
      if (SYSTEM.mailchimp(f)) counts.mailchimp += 1;
      if (inNoSystem(f)) counts.none += 1;
    }
    return counts;
  }, [points, test]);

  // The community pick-list, with how many homes each holds under everything
  // else that is ticked. An option that matches nothing says 0 rather than
  // disappearing: a count of none is an answer.
  const communityOptions = useMemo(() => {
    if (!points) return [];
    const ok = test('community');
    const counts = new Map();
    for (const p of points) {
      if (p[5] < 0 || !ok(p)) continue;
      const name = communityNames[p[5]];
      if (!name) continue;
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    return communityNames
      .map((name) => ({ name, count: counts.get(name) || 0 }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [points, communityNames, test]);

  // Anything standing away from the state the page opens in. Measured against
  // START_SYSTEMS rather than "every box ticked", because the page no longer
  // opens with every box ticked: with 'Opted out or bounced' off by default,
  // a test for "all on" would have called a freshly opened map filtered and
  // offered to reset it to the state it was already in.
  const systemsMoved = BUCKETS.some((b) => (on[b.key] !== false) !== (START_SYSTEMS[b.key] !== false));
  const zipsMoved = zipsOn.length !== START_ZIPS.length
    || START_ZIPS.some((z) => !zipsOn.includes(z));

  // Opening the full profile, over the map, without leaving it.
  //
  // A pin carries an APN and an address and nothing else, so the row has to be
  // fetched. ?q= takes either -- it matches resolved_apn for a 10-digit APN and
  // the address text otherwise -- which is what lets the 256 homes with no APN
  // open at all.
  const openProfile = useCallback(async (key, address) => {
    const term = /^\d{10}$/.test(key || '') ? key : (address || key || '');
    if (!term) return;
    if (typeof document !== 'undefined' && document.fullscreenElement) {
      try { await document.exitFullscreen(); } catch {}
    }
    setProfile({ key, address, row: null, loading: true, err: '' });
    try {
      const res = await fetch('/api/farm?limit=1&q=' + encodeURIComponent(term),
        { headers: { Authorization: 'Bearer ' + token } });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.error || 'Could not load that home.');
      const row = (body?.rows || [])[0];
      if (!row) throw new Error('That home is in the map\u2019s parcel list but not in the farm search.');
      setProfile({ key, address, row, loading: false, err: '' });
    } catch (e) {
      setProfile({ key, address, row: null, loading: false, err: e.message });
    }
  }, [token]);

  // Only the chosen communities, and in Google's {lat, lng} rather than the
  // [lat, lng] the endpoint sends for Leaflet. A community can be several
  // rings: 11 of the 162 are drawn as two or three polygons in My Maps, split
  // by a park or a road. So this is a flat list of rings rather than one per
  // name -- keyed by name, every ring after the first would be dropped, and
  // those eleven would each lose a piece of themselves.
  const rings = useMemo(() => {
    if (!shapes || !communities.length) return [];
    const want = new Set(communities);
    return shapes
      .filter((sh) => want.has(sh.name))
      .map((sh) => ({ name: sh.name, path: sh.ring.map((p) => ({ lat: p[0], lng: p[1] })) }));
  }, [shapes, communities]);

  const n = (v) => (v === '' || v == null ? 0 : 1);
  const groupCounts = {
    community: communities.length,
    property: subTypes.length + n(sqftMin) + n(sqftMax) + n(builtFrom) + n(builtTo)
      + n(beds) + n(baths),
    sale: n(priceMin) + n(priceMax) + n(offFrom) + n(offTo),
    contact: contacts.length + nb.length,
    lead: leads.length + n(opener) + n(scoreBand) + n(rsScore)
      + n(opensMin) + n(clicksMin) + n(visitsMin),
    mailers: n(mailMin) + n(mailMax) + n(mailCampaign) + n(mailedFrom) + n(mailedTo),
    occupancy: n(occupancy),
  };
  const filterCount = Object.values(groupCounts).reduce((a, b) => a + b, 0);

  // Asking for blocked homes while the layer holding them is off. Every one
  // of the three ticks below describes a home that is opted out or bounced,
  // and that layer removes its homes whatever else matches, so the map would
  // go blank with nothing saying why.
  const blockedAsked = leads.filter((k) => BLOCKED_ONLY.includes(k));
  const blockedHidden = blockedAsked.length > 0 && on.optout === false;

  const clearFilters = () => {
    setCommunities([]); setSubTypes([]);
    setSqftMin(''); setSqftMax(''); setBuiltFrom(''); setBuiltTo('');
    setBeds(''); setBaths(''); setPriceMin(''); setPriceMax('');
    setOffFrom(''); setOffTo(''); setContacts([]); setLeads([]);
    setOccupancy(''); setNb([]); setOpener(''); setScoreBand(''); setRsScore('');
    setOpensMin(''); setClicksMin(''); setVisitsMin('');
    setMailMin(''); setMailMax(''); setMailCampaign(''); setMailedFrom(''); setMailedTo('');
    setOpensWin('90'); setClicksWin('90'); setVisitsDays('90');
    setFiltersLive(true);
  };

  // Sez asked for one reset button at the top of the panel. It puts the page
  // back where it opens: the four systems on with opted out off, 92130 alone,
  // and every filter cleared. There is one of these rather than the two there
  // used to be -- a link by the count that cleared the system boxes and four
  // lead fields, and a button at the bottom that cleared the filter groups but
  // not the boxes. Two buttons both saying "clear" that cleared different
  // things is worse than one that clears everything.
  const resetAll = () => {
    clearFilters();
    setOn(START_SYSTEMS);
    setZipsOn(START_ZIPS);
    setSelected(null);
  };
  const anyFilter = filterCount > 0 || systemsMoved || zipsMoved;

  // The address of the table view for exactly these homes. Written in the
  // table's spelling, because the two pages encode two of these differently:
  // the map's NeverBounce keys carry an nb_ prefix the table does not use,
  // and the map's score band is the minimum itself where the table wants a
  // named band -- 'custom' with a number under it.
  //
  // WHAT DOES NOT CROSS, and is said on the link rather than left to be
  // noticed: the five system boxes. 'RealScout', 'Real Geeks', 'Mailchimp',
  // 'Not in our systems' and 'Opted out or bounced' are read off the flags on
  // each pin and ORed; the table has no equivalent. Opted out is the clearest
  // case -- here it is archived OR unsubscribed OR bounced, and the table ANDs
  // its lead filters, so there is no way to ask it the same question. 'Opener:
  // no' is the other one: the table offers "has opened" and no inverse.
  const tableHref = useMemo(() => {
    const p = new URLSearchParams();
    p.set('from', 'map');
    if (zipsOn.length) p.set('zip', zipsOn.join(','));
    if (communities.length) p.set('mapped', communities.join(','));
    if (nb.length) p.set('nb', nb.map((k) => k.replace(/^nb_/, '')).join(','));
    // The lead ticks now use the Main Database's own vocabulary, so most of
    // them carry across as they stand. Its names differ from the flag names
    // this page uses, hence the map; anything not in it has no equivalent
    // there and is left behind rather than guessed at.
    const TABLE_LEAD = {
      has_realscout: 'realscout', '-has_realscout': '-realscout',
      has_realgeeks: 'realgeeks', '-has_realgeeks': '-realgeeks',
      has_mailchimp: 'mailchimp', '-has_mailchimp': '-mailchimp',
      has_mailchimp_open: 'mailchimp_open',
      has_mailchimp_subscribed: 'mailchimp_subscribed',
      has_realgeeks_subscribed: 'realgeeks_subscribed',
      rs_archived: 'rs_archived', mc_unsubscribed: 'mc_unsubscribed',
      mc_bounced: 'mc_bounced',
      has_value_interest: 'value_interest', failed_to_sell: 'failed_listing',
      sold: 'sold',
      sold_still_mc: 'sold_still_mc',
    };
    const carried = leads.map((k) => TABLE_LEAD[k]).filter(Boolean);
    if (opener === 'yes') carried.push('mailchimp_open');
    if (carried.length) p.set('leads', [...new Set(carried)].join(','));
    if (scoreBand === 'none') p.set('scoreBand', 'none');
    else if (scoreBand) p.set('scoreMin', scoreBand);
    return '/admin/farm?' + p.toString();
  }, [zipsOn, communities, nb, opener, scoreBand, leads]);

  // Fetched when they are first wanted rather than on every load: the rings
  // are a few hundred KB and most of the time nothing is picked.
  useEffect(() => {
    if (shapes || (!communities.length && !pickerOpen)) return;
    let gone = false;
    (async () => {
      try {
        const res = await fetch('/api/farm?boundaries=1',
          { headers: { Authorization: 'Bearer ' + token } });
        const body = await res.json().catch(() => null);
        if (!gone && res.ok) setShapes(body?.shapes || []);
      } catch { /* the pins still work without the outlines */ }
    })();
    return () => { gone = true; };
  }, [communities.length, pickerOpen, shapes, token]);

  const toggleZip = (z) => setZipsOn((cur) => (
    cur.includes(z) ? cur.filter((x) => x !== z) : [...cur, z]
  ));

  // Opening a home from the search box or the list: centre on it and show its
  // card. A home with no coordinates cannot be centred on, and says so rather
  // than silently doing nothing.
  const openHome = useCallback((apn) => {
    if (!points) return;
    const p = points.find((x) => x[0] === apn);
    if (!p) {
      const gone = (data?.missing || []).find((m) => m.apn === apn || m.key === apn);
      setSelected(gone
        ? { apn: gone.apn, address: gone.address, community: gone.community, noCoords: true }
        : { apn, address: null, notHere: true });
      return;
    }
    setSelected(pointToHome(p, communityNames, zipNames, subTypeNames));
    if (flyToRef.current) flyToRef.current(p[1], p[2]);
  }, [points, communityNames, data]);

  // Whether the chosen home is one the filters are currently hiding, worked
  // out on each render rather than stored on the selection: stored, it would
  // still claim the home was hidden after the filters were cleared.
  const selectedHidden = useMemo(() => {
    if (!selected || selected.lat == null) return false;
    return !filtered.some((p) => p[0] === selected.apn);
  }, [selected, filtered]);

  return (
    <div className="mp-shell">
      <aside className="mp-side">
        <div className="mp-head">
          <button className={'mp-burger' + (menuOpen ? ' on' : '')} id="mp-burger"
            aria-expanded={menuOpen} aria-controls="mp-menu"
            aria-label={menuOpen ? 'Close the menu' : 'Open the menu'}
            onClick={() => setMenuOpen((o) => !o)}>
            <span /><span /><span />
          </button>
          {/* Sez asked on 2026-12-23 for the count to sit up here beside the
              menu button, and for this line to stay in view while the filters
              scroll. It is the one line that says what the whole panel below
              it is doing, and it used to scroll away at the first open group. */}
          {data && (
            <span className="mp-headcount">
              <b>{filtered.length.toLocaleString()}</b>
              <span className="mp-headof"> of {(data.plotted || 0).toLocaleString()} homes</span>
            </span>
          )}
          <span className="mp-headbtns">
            {data && (
              <button className={'mp-resetbtn' + (anyFilter ? ' on' : '')} onClick={resetAll}
                disabled={!anyFilter}
                title="Back to how the map opens: the four systems on with opted out off, 92130 alone, every filter cleared.">
                Reset
              </button>
            )}
            <button className="mp-reload" onClick={load} disabled={loading}
              title="Read the pins again. The stored list is rebuilt after every import; this re-reads it.">
              {loading ? '…' : '↻'}
            </button>
          </span>
        </div>

        {/* The links are the same seven as everywhere else, this page
            included, so the menu says where you are rather than leaving a
            gap where this page should be. */}
        {menuOpen && (
          <nav className="mp-nav" id="mp-menu">
            <a href="/admin/farm">Main Database</a>
            <a className="on" aria-current="page" href="/admin/map">MB Map</a>
            <a href="/admin/mailers">Mailers</a>
            <a href="/admin/market-data">Off Market</a>
            <a href="/admin/realscout">RealScout</a>
            <a href="/admin/realgeeks">Real Geeks</a>
            <a href="/admin/comps">Comps</a>
            <a href="/admin">Leads</a>
            <span className="mp-menume">{email}</span>
          </nav>
        )}

        {/* Under the menu button, as asked. The pins for all four ZIPs are
            already in the browser, so a tick filters rather than refetches. */}
        <div className="mp-chips">
          {FARM_ZIPS.map((z) => {
            const ticked = zipsOn.includes(z);
            return (
              <button key={z} type="button" aria-pressed={ticked}
                className={'mp-chip' + (ticked ? ' on' : '')}
                onClick={() => toggleZip(z)}>
                {z}
              </button>
            );
          })}
          {zipsOn.length === 0 && (
            <span className="mp-chipnote" title="No ZIP chosen, so none is narrowing the pins.">all four</span>
          )}
        </div>

        <SearchBox token={token} onPick={openHome} />

        {err && <p className="mp-err">{err}</p>}

        {/* A home the map cannot show. Without this the search box looks
            broken: it finds the house, and then nothing happens, because
            there is no pin to centre on. */}
        {selected?.noCoords && (
          <div className="mp-warn">
            <b>{selected.address || fmtApn(selected.apn)}</b> has no coordinates, so it has no pin.
            {' '}<button className="mp-linkbtn" onClick={() => openProfile(selected.apn, selected.address)}>Open its profile</button> — it is in the database either way.
            {' '}<button className="mp-clear" onClick={() => setSelected(null)}>Dismiss</button>
          </div>
        )}
        {selectedHidden && (
          <div className="mp-warn">
            <b>{selected.address || fmtApn(selected.apn)}</b> is hidden by the filters below
            {selected.bucket ? ` (${selected.bucket.label.toLowerCase()})` : ''}, so there is no pin
            under the card.
            {' '}<button className="mp-clear" onClick={resetAll}>Reset the filters</button>
          </div>
        )}
        {selected?.notHere && (
          <div className="mp-warn">
            That home is in the farm but not in this map&rsquo;s parcel list — it may have arrived since
            the pins were last built.
            {' '}<button className="mp-linkbtn" onClick={() => openProfile(selected.apn, selected.address)}>Open its profile</button>.
            {' '}<button className="mp-clear" onClick={() => setSelected(null)}>Dismiss</button>
          </div>
        )}

        {loading && !data && <p className="mp-dim">Loading the farm…</p>}

        {data && (
          <>

            {/* The "246 homes have no coordinates" box used to sit here. Sez asked
                for it off the screen on 2026-12-23: the homes are on his to-do
                list and he does not want to be told about them every time he
                opens the map. Taken off the SCREEN only -- the endpoint still
                returns missing and missing_count, nothing has been geocoded or
                changed, and a search for one of those homes still says the home
                has no pin. */}

            {data.capped && (
              <p className="mp-warn">
                This map is showing {data.capped.cap.toLocaleString()} of {data.capped.matched.toLocaleString()} homes.
                Narrow it by community, or switch the endpoint to loading by viewport.
              </p>
            )}

            {/* ---- the pin layers ---- */}
            <SectionHead label="Our systems"
              allOn={BUCKETS.every((b) => on[b.key] !== false)}
              allLabel="Show or hide every pin layer"
              info={'Tick any of these: a home shows if it matches one of them, and a home in two '
                + 'systems counts under both \u2014 so the counts do not add up to the farm. A pin '
                + 'takes one colour: opted out or bounced first, then RealScout, Real Geeks, '
                + 'Mailchimp, then not in our systems. Untick Opted out or bounced and those homes '
                + 'go, whichever other box matches them.'}
              onAll={(v) => setOn(Object.fromEntries(BUCKETS.map((b) => [b.key, v])))} />

            <div className="mp-card">
              {BUCKET_ROWS.map((b) => (
                <div key={b.key} className="mp-crow" title={b.hint}>
                  <i className="mp-sq" style={{ background: b.color }} />
                  <span className="mp-crowlabel">{b.label}</span>
                  <span className="mp-crowcount">{bucketCounts[b.key].toLocaleString()}</span>
                  <Toggle on={on[b.key] !== false} label={'Show ' + b.label}
                    onChange={(v) => setOn((prev) => ({ ...prev, [b.key]: v }))} />
                </div>
              ))}
            </div>

            {/* ---- the filter groups ---- */}
            <SectionHead label="Filters" allOn={filtersLive}
              allLabel="Apply the filters below, or suspend them without clearing"
              onAll={setFiltersLive} />
            {!filtersLive && filterCount > 0 && (
              <p className="mp-hint">
                {filterCount} filter{filterCount === 1 ? '' : 's'} suspended, not cleared. Turn
                Filters back on to use them again.
              </p>
            )}

            {/* Not a group that opens: Sez asked for one line that says
                "Community map" and opens the map screen on a click, with no
                list in between. The picked ones stay listed under it so they
                can be seen and taken off without opening the map again. */}
            <div className="mp-commbox">
              {/* This is the panel's main button: it is the one action on the
                  screen rather than a filter among filters, and now that a
                  click opens the map straight away it reads as one. */}
              <button type="button" className="mp-mainbtn" onClick={() => setPickerOpen(true)}>
                Community map
                {groupCounts.community > 0 && (
                  <span className="mp-mainbtncount">{groupCounts.community}</span>
                )}
              </button>
              {communities.length > 0 && (
                <div className="mp-picked">
                  {communities.map((c) => (
                    <button key={c} type="button" className="mp-pickedchip"
                      title={'Stop filtering by ' + c}
                      onClick={() => setCommunities(communities.filter((x) => x !== c))}>
                      {c} <span aria-hidden="true">&#10005;</span>
                    </button>
                  ))}
                  <button type="button" className="mp-pickedclear"
                    onClick={() => setCommunities([])}>Clear all</button>
                </div>
              )}
            </div>

            <GroupCard name="Property" count={groupCounts.property}
              info={<>All of this comes from the MLS, which covers about 14,600 of
                {' '}{(points || []).length.toLocaleString()} pins — a type is recorded for 14,775 homes and a
                size for 14,772. A home with no figure is left out by any bound here rather than
                counted as nought, so narrowing by size or type also drops every home the MLS has
                never listed.</>}
              open={openGroup === 'property'}
              onToggle={() => setOpenGroup((g) => (g === 'property' ? '' : 'property'))}>
              <TickList
                options={subTypeNames.map((t) => [t, t])}
                selected={subTypes}
                onChange={setSubTypes}
              />
              <Pair label="Size, sqft" a={sqftMin} setA={setSqftMin} b={sqftMax} setB={setSqftMax} />
              <Pair label="Year built" a={builtFrom} setA={setBuiltFrom} b={builtTo} setB={setBuiltTo} />
              <div className="mp-least">
                <label className="mp-field">
                  <span>Beds, at least</span>
                  <input type="number" value={beds} onChange={(e) => setBeds(e.target.value)} />
                </label>
                <label className="mp-field">
                  <span>Baths, at least</span>
                  <input type="number" value={baths} onChange={(e) => setBaths(e.target.value)} />
                </label>
              </div>
            </GroupCard>

            <GroupCard name="Sale and off-market" count={groupCounts.sale}
              open={openGroup === 'sale'}
              onToggle={() => setOpenGroup((g) => (g === 'sale' ? '' : 'sale'))}>
              <Pair label="Sale price" a={priceMin} setA={setPriceMin} b={priceMax} setB={setPriceMax} />
              <Pair label="Off-market date" type="date" a={offFrom} setA={setOffFrom}
                b={offTo} setB={setOffTo}
                hint="14,397 pins carry one. A home that never went off market through the MLS has none and is left out by either bound." />
            </GroupCard>

            <GroupCard name="Contact info" count={groupCounts.contact}
              open={openGroup === 'contact'}
              onToggle={() => setOpenGroup((g) => (g === 'contact' ? '' : 'contact'))}>
              <TickList options={CONTACT_OPTIONS} selected={contacts} onChange={setContacts}
                hint="Added together: a phone and an email is the list you can both ring and write to." />
              <MultiSelect
                label="NeverBounce result"
                placeholder="Any result"
                options={NB_OPTIONS.map(([key, label]) => ({ name: label, value: key }))}
                selected={nb}
                onChange={setNb}
                byValue
                note="Any address on the home that came back one of these."
              />
            </GroupCard>

            <GroupCard name="Mailers" count={groupCounts.mailers}
              info={<>569 homes have been mailed: 85 once, 25 twice, 31 three times and 428 all four.
                {' '}Nought is a real answer here and the common one, so leaving the boxes empty is
                not the same as typing 0 &mdash; 29,333 homes have never been mailed.
                {' '}The dates come from the mailer itself and are approximate, taken from
                print-shop emails and invoices; they can be corrected on the{' '}
                <a href="/admin/mailers">Mailers</a> screen.</>}
              open={openGroup === 'mailers'}
              onToggle={() => setOpenGroup((g) => (g === 'mailers' ? '' : 'mailers'))}>
              <div className="mp-engage">
                <span className="mp-pairlabel">Mailers sent</span>
                <div className="mp-pairboxes">
                  <input type="number" min="0" value={mailMin} placeholder="min"
                    onChange={(e) => setMailMin(e.target.value)} />
                  <span className="mp-pairto">to</span>
                  <input type="number" min="0" value={mailMax} placeholder="max"
                    onChange={(e) => setMailMax(e.target.value)} />
                </div>
              </div>
              <label className="mp-field">
                <span>Which mailer</span>
                <select value={mailCampaign} onChange={(e) => setMailCampaign(e.target.value)}>
                  <option value="">Any mailer</option>
                  {(data?.campaigns || []).map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </label>
              <div className="mp-engage">
                <span className="mp-pairlabel">Last mailed</span>
                <div className="mp-pairboxes">
                  <input type="date" value={mailedFrom} onChange={(e) => setMailedFrom(e.target.value)} />
                  <span className="mp-pairto">to</span>
                  <input type="date" value={mailedTo} onChange={(e) => setMailedTo(e.target.value)} />
                </div>
              </div>
            </GroupCard>

            <GroupCard name="Lead" count={groupCounts.lead}
              info={<>Opens and clicks are RealScout&apos;s own totals and come only for 30, 60 and 90
                days &mdash; its API caps the window at 90, so a longer one cannot be asked for or
                worked out. 670 homes opened an alert in the last 90 days and 189 clicked one.
                {' '}Visits are listing and home-value-report views, each with a date, so any number
                of days works; they go back to {data?.visits_since || '2025-12-16'}. 421 homes have
                one. A home with no RealScout contact has no count at all, which is not a count of
                nought.{' '}
                Two different scores from two different places, so they are asked for separately.
                RealScout&apos;s own runs 0&ndash;80 and 1,417 homes have one; the seller score is this
                site&apos;s 0&ndash;100 worked out from Mailchimp contacts, on 2,956. A home with no
                scored RealScout contact has no RealScout score, which is not a score of nought
                &mdash; 719 homes are scored exactly nought.{' '}
                Ticking more of the plain boxes widens the answer: a home counts if it matches any
                of them. A &ldquo;Not in&hellip;&rdquo; box narrows instead &mdash; it takes those
                homes out whatever else matches &mdash; so ticking Not in RealScout and Not in
                Mailchimp leaves the 11,677 homes in neither. Archived, unsubscribed and bounced
                are not the opposites of the boxes above them: a home with no Mailchimp contact is
                also not subscribed, and in 92130 that is 12,185 homes against 204 actually
                unsubscribed. The Main Database asks all of this too, though it joins its boxes
                with AND where this list uses OR.{' '}
                &ldquo;Sold, still on Mailchimp&rdquo; is the 414 homes where the person who was
                at the address before it sold is still subscribed &mdash; they sold and kept
                reading. Tick &ldquo;Opened a Mailchimp email&rdquo; beside it and the pair asks
                one question instead of two: did that same person open one, which is 214 homes.
                Not 232, which is how many of them have somebody who opened: on 18 of those it is
                the new owner, and their interest is not the seller&apos;s. It can only see sales
                the MLS recorded.</>}
              open={openGroup === 'lead'}
              onToggle={() => setOpenGroup((g) => (g === 'lead' ? '' : 'lead'))}>
              {blockedHidden && (
                <p className="mp-conflict">
                  {blockedAsked.length === 1 ? 'That tick asks' : 'Those ticks ask'} for homes that
                  are opted out or bounced, and that layer is off, so the map is empty.
                  {' '}<button type="button" className="mp-linkbtn"
                    onClick={() => setOn((prev) => ({ ...prev, optout: true }))}>
                    Turn the layer on
                  </button>
                </p>
              )}
              {leads.includes('sold_still_mc') && leads.includes('has_mailchimp_open') && (
                <p className="mp-pairnote">
                  Together these ask one question: did the person who sold open an email. 214
                  homes &mdash; not the 232 where anyone at the address did, because on 18 of
                  those it is the new owner.
                </p>
              )}
              <TickList options={LEAD_OPTIONS} selected={leads}
                onChange={(next) => setLeads(dropOpposite(leads, next))}
 />
              <label className="mp-field">
                <span>Mailchimp</span>
                <select value={opener} onChange={(e) => setOpener(e.target.value)}>
                  <option value="">Opener or not</option>
                  <option value="yes">Opened an email</option>
                  <option value="no">Never opened one</option>
                </select>
              </label>
              {/* Opens and clicks take a window from a list, because RealScout
                  only gives these as totals over 30, 60 or 90 days and caps
                  its own window_days at 90. Visits take a typed number of days,
                  because every visit carries a date. */}
              <div className="mp-engage">
                <span className="mp-pairlabel">RealScout opens, at least</span>
                <div className="mp-pairboxes">
                  <input type="number" min="0" value={opensMin} placeholder="any"
                    onChange={(e) => setOpensMin(e.target.value)} />
                  <span className="mp-pairto">in the last</span>
                  <input type="number" min="1" value={opensWin} placeholder="90"
                    onChange={(e) => setOpensWin(e.target.value)} />
                  <span className="mp-pairto">days</span>
                </div>
                <WindowNote asked={opensWin} history={data?.daily_history} />
              </div>
              <div className="mp-engage">
                <span className="mp-pairlabel">RealScout clicks, at least</span>
                <div className="mp-pairboxes">
                  <input type="number" min="0" value={clicksMin} placeholder="any"
                    onChange={(e) => setClicksMin(e.target.value)} />
                  <span className="mp-pairto">in the last</span>
                  <input type="number" min="1" value={clicksWin} placeholder="90"
                    onChange={(e) => setClicksWin(e.target.value)} />
                  <span className="mp-pairto">days</span>
                </div>
                <WindowNote asked={clicksWin} history={data?.daily_history} />
              </div>
              <div className="mp-engage">
                <span className="mp-pairlabel">RealScout visits, at least</span>
                <div className="mp-pairboxes">
                  <input type="number" min="0" value={visitsMin} placeholder="any"
                    onChange={(e) => setVisitsMin(e.target.value)} />
                  <span className="mp-pairto">in the last</span>
                  <input type="number" min="1" value={visitsDays} placeholder="90"
                    onChange={(e) => setVisitsDays(e.target.value)} />
                  <span className="mp-pairto">days</span>
                </div>
              </div>

              <label className="mp-field">
                <span>RealScout score</span>
                <select value={rsScore} onChange={(e) => setRsScore(e.target.value)}>
                  {RS_SCORE_BANDS.map(([v, l]) => <option key={v || 'any'} value={v}>{l}</option>)}
                </select>
              </label>
              <label className="mp-field">
                <span>Seller score</span>
                <select value={scoreBand} onChange={(e) => setScoreBand(e.target.value)}>
                  {SCORE_BANDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </label>
            </GroupCard>

            <GroupCard name="Occupancy" count={groupCounts.occupancy}
              info={<>Known for 17,496 homes, of which 3,464 live elsewhere. &ldquo;Not known&rdquo; is its
                own answer and is never counted as the owner living there.</>}
              open={openGroup === 'occupancy'}
              onToggle={() => setOpenGroup((g) => (g === 'occupancy' ? '' : 'occupancy'))}>
              <label className="mp-field">
                <span>Who lives there</span>
                <select value={occupancy} onChange={(e) => setOccupancy(e.target.value)}>
                  {OCCUPANCY_OPTIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </label>
            </GroupCard>

            <GroupCard name="Homes" count={0}
              open={openGroup === 'homes'}
              onToggle={() => setOpenGroup((g) => (g === 'homes' ? '' : 'homes'))}>
              <ResultList points={filtered} communityNames={communityNames} zipNames={zipNames}
                subTypeNames={subTypeNames}
                selectedApn={selected?.apn} onPick={openHome} />
            </GroupCard>

            <div className="mp-actions">
              <button type="button" className="mp-clearbtn" onClick={resetAll}
                disabled={!anyFilter}
                title="Back to how the map opens: the four systems on with opted out off, 92130 alone, every filter cleared.">
                Reset the filters
              </button>
              <a className="mp-tablebtn" href={tableHref} target="_blank" rel="noopener noreferrer"
                title="Opens the Main Database in a new tab, filtered to these homes. The pin layers and 'never opened one' do not carry over — the table has no equivalent.">
                Open in table view
              </a>
            </div>

            <p className="mp-built">
              Pins built {data.built_at ? new Date(data.built_at).toLocaleString() : 'unknown'}.
              Rebuilt with the flags after every import.
            </p>
          </>
        )}
      </aside>

      <main className="mp-mapwrap">
        <GoogleMap points={filtered} communityNames={communityNames} zipNames={zipNames}
          subTypeNames={subTypeNames} rings={rings} onOpenProfile={openProfile} token={token}
          selected={selected} onSelect={setSelected} flyToRef={flyToRef} />
      </main>

      {/* The profile, over the map. It is its own overlay with its own
          backdrop, so the map keeps its view and its filters behind it: closing
          puts him back exactly where he was, which is the whole point of not
          sending him to Parcels. */}
      {profile && (
        profile.row
          ? <ParcelDetail token={token} row={profile.row} onClose={() => setProfile(null)} />
          : (
            <div className="mp-profileboot" onClick={(e) => { if (e.target === e.currentTarget) setProfile(null); }}>
              <div className="mp-profilecard">
                {profile.loading
                  ? <p>Opening {profile.address || fmtApn(profile.key)}…</p>
                  : <>
                      <p className="mp-profileerr">{profile.err}</p>
                      <p>
                        <a href={profileHref(profile.key, profile.address)}>Open it on the Parcels page</a>
                        {' '}instead.
                      </p>
                    </>}
                <button className="mp-clear" onClick={() => setProfile(null)}>Close</button>
              </div>
            </div>
          )
      )}

      <style>{css}</style>
      <CommunityMapPicker open={pickerOpen} onClose={() => setPickerOpen(false)}
        selected={communities} onChange={setCommunities} token={token} />
      <CommunityPickerStyle />
      <ParcelProfileStyle />
    </div>
  );
}

// A point array as the card and the list want it.
function pointToHome(p, communityNames, zipNames, subTypeNames) {
  return {
    apn: p[0],
    lat: p[1],
    lng: p[2],
    bucket: BUCKETS[p[3]],
    seller_score: p[4],
    community: p[5] >= 0 ? communityNames[p[5]] : null,
    flags: p[6],
    address: p[7],
    zip: p[8] >= 0 ? (zipNames || [])[p[8]] : null,
    // RealScout's own 0-80, not the site's 0-100 seller score above. null is
    // "no scored contact" and is not the same as a score of 0, which 719 homes
    // genuinely have.
    realscout_score: p[16] == null ? null : p[16],
    // The pin already carries the home's facts, so the card can show them
    // before the fetch lands; farm.properties fills in what the MLS lacks when
    // it does. 15,127 homes have no MLS property type at all.
    sub_type: p[9] >= 0 ? (subTypeNames || [])[p[9]] : null,
    living_area: p[10],
    year_built: p[11],
    beds: p[12],
    baths: p[13],
  };
}

// ===== the search box =====
//
// Reuses /api/farm?suggest=, which already answers an address, an APN, an
// owner's name and a phone number from the one box -- and says which of them
// matched. Rebuilding any of that here would have meant two different answers
// to "where is the Vrabel house".
function SearchBox({ token, onPick }) {
  const [q, setQ] = useState('');
  const [matches, setMatches] = useState([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const boxRef = useRef(null);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 3) { setMatches([]); return; }
    let cancelled = false;
    setBusy(true);
    const t = setTimeout(async () => {
      try {
        const res = await fetch('/api/farm?suggest=' + encodeURIComponent(term), {
          headers: { Authorization: 'Bearer ' + token },
        });
        const json = await res.json();
        if (!cancelled) { setMatches(json.matches || []); setOpen(true); }
      } catch {
        if (!cancelled) setMatches([]);
      } finally {
        if (!cancelled) setBusy(false);
      }
    }, 220);
    return () => { cancelled = true; clearTimeout(t); setBusy(false); };
  }, [q, token]);

  useEffect(() => {
    const away = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, []);

  return (
    <div className="mp-search" ref={boxRef}>
      <input
        value={q}
        placeholder="Jump to an address or owner"
        onChange={(e) => setQ(e.target.value)}
        onFocus={() => matches.length && setOpen(true)}
      />
      {busy && <span className="mp-searchbusy">…</span>}
      {open && matches.length > 0 && (
        <ul className="mp-suggest">
          {matches.map((m) => (
            <li key={m.key}>
              <button onClick={() => { onPick(m.apn || m.key); setOpen(false); }}>
                <span className="mp-suggestaddr">{m.address || fmtApn(m.apn)}</span>
                <span className="mp-suggestmeta">
                  {[m.matched, m.community, m.zip].filter(Boolean).join(' · ')}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {open && q.trim().length >= 3 && !busy && matches.length === 0 && (
        <ul className="mp-suggest"><li className="mp-dim mp-suggestnone">No home, owner or number matches that.</li></ul>
      )}
    </div>
  );
}

// ===== the list beside the map =====
//
// Shows the first 300 of whatever is filtered. Not a scroll of 31,163 rows:
// the list is for reading what a filter selected and stepping through it, and
// a browser asked to lay out thirty thousand rows stops being a browser.
function ResultList({ points, communityNames, zipNames, subTypeNames, selectedApn, onPick }) {
  const CAP = 10;
  const shown = points.slice(0, CAP);
  return (
    <>
      {points.length === 0 && <p className="mp-dim">Nothing matches these filters.</p>}
      <ul className="mp-list">
        {shown.map((p) => {
          const h = pointToHome(p, communityNames, zipNames, subTypeNames);
          return (
            <li key={h.apn} className={h.apn === selectedApn ? 'on' : ''}>
              <button onClick={() => onPick(h.apn)}>
                <i className="mp-dot" style={{ background: h.bucket.color }} />
                <span className="mp-listaddr">{h.address || fmtApn(h.apn)}</span>
                <span className="mp-listmeta">
                  {h.community || 'no community'}
                  {h.realscout_score != null ? ' · RS ' + h.realscout_score : ''}
                  {h.seller_score != null ? ' · seller ' + h.seller_score : ''}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {points.length > CAP && (
        <p className="mp-dim mp-listmore">
          The first {CAP} of {points.length.toLocaleString()}. Find one by name in the box above,
          or read them all in the table.
        </p>
      )}
    </>
  );
}

// ===== the panel's furniture =====

// An iOS-style switch. A real button with role="switch", not a styled
// checkbox, so a screen reader says "on"/"off" and the whole 48x28 is the
// target rather than a 13px box beside a label.
function Toggle({ on, onChange, label }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label}
      className={'mp-toggle' + (on ? ' on' : '')}
      onClick={() => onChange(!on)}>
      <i />
    </button>
  );
}

// The small info sign Sez asked for on 2026-12-23: the standing explanations
// move off the panel and show when the sign is hovered.
//
// It answers to a click and the keyboard as well as the pointer. Hover alone
// would have put the explanation out of reach of anyone on a tablet, where
// there is no hovering, and of anyone moving through the panel by keyboard --
// and the panel is a column of switches and numbers whose explanations are
// the only thing saying what they count.
function Info({ text, label }) {
  // Positioned against the viewport, not against the sign's own box.
  //
  // The first version was position:absolute inside the sign, and Sez found it
  // cut off: "info card is hidden not showing". Three ancestors clip it. The
  // group card is overflow:hidden so its rounded corners hold, the pin-layer
  // card likewise, and the panel itself is overflow-y:auto -- so a card drawn
  // inside any of them is trimmed at the white box's edge, and the signs sit
  // at the right-hand edge of that box, which is why nearly all of it went.
  //
  // So it is measured off the sign and drawn position:fixed, which no
  // overflow:hidden can clip (nothing above it has a transform or filter,
  // which would have made a containing block of it and brought the clipping
  // back). Then it is kept inside the window by hand: pulled left when it
  // would run off the right, flipped above the sign when there is more room
  // up than down, and capped in height with its own scroll.
  const [at, setAt] = useState(null);
  const btnRef = useRef(null);

  const place = useCallback(() => {
    const el = btnRef.current;
    if (!el || typeof window === 'undefined') return;
    const r = el.getBoundingClientRect();
    const gap = 8;
    const edge = 10;
    const width = Math.min(300, window.innerWidth - edge * 2);
    let left = r.left - 8;
    if (left + width > window.innerWidth - edge) left = window.innerWidth - edge - width;
    if (left < edge) left = edge;
    const below = window.innerHeight - r.bottom - gap - edge;
    const above = r.top - gap - edge;
    const up = below < 150 && above > below;
    setAt({
      left,
      width,
      top: up ? null : r.bottom + gap,
      bottom: up ? window.innerHeight - r.top + gap : null,
      max: Math.max(90, up ? above : below),
    });
  }, []);

  const show = useCallback(() => place(), [place]);
  const hide = useCallback(() => setAt(null), []);

  // Fixed means it cannot follow the sign, so it goes away as soon as anything
  // moves rather than hanging over the map on its own.
  useEffect(() => {
    if (!at) return undefined;
    const off = () => setAt(null);
    window.addEventListener('scroll', off, true);
    window.addEventListener('resize', off);
    return () => {
      window.removeEventListener('scroll', off, true);
      window.removeEventListener('resize', off);
    };
  }, [at]);

  return (
    <span className="mp-infowrap" onMouseEnter={show} onMouseLeave={hide}>
      <button type="button" className="mp-info" ref={btnRef} aria-expanded={!!at}
        aria-label={'What ' + label + ' counts'}
        onClick={() => (at ? hide() : show())}
        onFocus={show} onBlur={hide}>
        i
      </button>
      {at && (
        <span className="mp-infobox" role="note"
          style={{
            left: at.left,
            width: at.width,
            maxHeight: at.max,
            ...(at.top == null ? { bottom: at.bottom } : { top: at.top }),
          }}>
          {text}
        </span>
      )}
    </span>
  );
}

// Says which stored snapshot answered the number typed, whenever that is not
// the number itself. Silence would be the lie here: a 90-day count shown
// against "300 days" reads as three hundred days of quiet.
// How much day-by-day history there is, worded so it never claims more than
// it has. The record exists and grows; the counts still come from the stored
// 30/60/90 totals until summing days is wired up, and this says exactly that.
function historyLine(h) {
  if (!h || !h.days_captured) return '';
  const d = h.days_captured;
  const gap = h.days_spanned && h.days_spanned > d ? `, ${h.days_spanned - d} missed` : '';
  return ` A day-by-day record has been kept since ${h.since} (${d} day${d === 1 ? '' : 's'}${gap}); longer windows become answerable from it as it builds.`;
}

function WindowNote({ asked, history }) {
  const n = Math.round(Number(asked));
  if (!Number.isFinite(n) || n <= 0) return null;
  const used = snapshotFor(n);
  if (used === n) return null;
  const long = 'Counted over 90 days. RealScout counts no further back than that.'
    + (historyLine(history)
      || ' No day-by-day history is kept here yet to add up a longer one.');
  return (
    <p className="mp-winnote">
      {n > 90 ? long : `Counted over ${used} days: RealScout's opens and clicks are stored at 30, 60 and 90 only.`}
    </p>
  );
}

function SectionHead({ label, allOn, onAll, allLabel, info }) {
  return (
    <div className="mp-sechead">
      <span className="mp-seclabel">{label}</span>
      {info ? <Info text={info} label={label} /> : null}
      <span className="mp-secall">All</span>
      <Toggle on={allOn} onChange={onAll} label={allLabel} />
    </div>
  );
}

// One line that opens in place. The count is how many filters inside it are
// doing something, so a shut card still says whether it is narrowing the map.
function GroupCard({ name, count, open, onToggle, children, info }) {
  return (
    <div className={'mp-group' + (open ? ' open' : '')}>
      {/* The sign sits beside the button, not inside it: a button within a
          button is not something a browser or a screen reader can make sense
          of, and the row has to stay one thing you can click to open. */}
      <div className="mp-grouprow">
        <button type="button" className="mp-grouphead" onClick={onToggle} aria-expanded={open}>
          <span className="mp-groupname">{name}</span>
          {count > 0 && <span className="mp-groupcount">{count}</span>}
          <span className="mp-chev" aria-hidden="true">›</span>
        </button>
        {info ? <Info text={info} label={name} /> : null}
      </div>
      {open && <div className="mp-groupbody">{children}</div>}
    </div>
  );
}

// Two boxes that read as one range, rather than two numbers with nothing
// saying they belong together.
function Pair({ label, type, a, setA, b, setB, hint }) {
  return (
    <div className="mp-pair">
      <span className="mp-pairlabel">
        {label}
        {hint ? <Info text={hint} label={label} /> : null}
      </span>
      <div className="mp-pairboxes">
        <input type={type || 'number'} value={a} onChange={(e) => setA(e.target.value)}
          placeholder={type === 'date' ? '' : 'from'} />
        <span className="mp-pairto">to</span>
        <input type={type || 'number'} value={b} onChange={(e) => setB(e.target.value)}
          placeholder={type === 'date' ? '' : 'to'} />
      </div>
    </div>
  );
}

// A row of tick boxes that reads as a list of conditions.
function TickList({ options, selected, onChange, hint }) {
  const flip = (k) => onChange(selected.includes(k)
    ? selected.filter((x) => x !== k)
    : [...selected, k]);
  return (
    <>
      <div className="mp-ticks">
        {options.map(([key, label]) => (
          <label key={key} className={'mp-tick' + (selected.includes(key) ? ' on' : '')}>
            <input type="checkbox" checked={selected.includes(key)} onChange={() => flip(key)} />
            {label}
          </label>
        ))}
        {hint ? <Info text={hint} label="these ticks" /> : null}
      </div>
    </>
  );
}

// ===== the multi-select =====
function MultiSelect({ label, placeholder, options, selected, onChange, note, byValue }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef(null);
  useEffect(() => {
    const away = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, []);
  const keyOf = (o) => (byValue ? o.value : o.name);
  const list = q.trim()
    ? options.filter((o) => o.name.toLowerCase().includes(q.trim().toLowerCase()))
    : options;
  const toggle = (k) => onChange(selected.includes(k) ? selected.filter((v) => v !== k) : [...selected, k]);
  const names = selected.map((k) => {
    const o = options.find((x) => keyOf(x) === k);
    return o ? o.name : k;
  });
  return (
    <div className="mp-field mp-multi" ref={ref}>
      <span>{label}{note ? <Info text={note} label={label} /> : null}</span>
      <button type="button" className={'mp-multibtn' + (selected.length ? ' on' : '')}
        onClick={() => setOpen((v) => !v)}>
        <span className="mp-multitext">
          {selected.length === 0 ? placeholder
            : selected.length <= 2 ? names.join(', ')
            : selected.length + ' chosen'}
        </span>
        <span className="mp-multicaret">▾</span>
      </button>
      {open && (
        <div className="mp-multipanel">
          {options.length > 12 && (
            <input className="mp-multisearch" value={q} placeholder="Find…"
              onChange={(e) => setQ(e.target.value)} />
          )}
          {selected.length > 0 && (
            <button type="button" className="mp-multiclear" onClick={() => onChange([])}>Clear</button>
          )}
          {list.map((o) => {
            const k = keyOf(o);
            return (
              <label key={k} className="mp-multirow">
                <input type="checkbox" checked={selected.includes(k)} onChange={() => toggle(k)} />
                <span>{o.name}</span>
                {o.count != null && <span className="mp-multicount">{o.count.toLocaleString()}</span>}
              </label>
            );
          })}
          {list.length === 0 && <p className="mp-dim mp-multinone">No match.</p>}
        </div>
      )}
    </div>
  );
}

// ===== the map =====
function GoogleMap({ points, communityNames, zipNames, subTypeNames, rings, selected, onSelect, flyToRef, onOpenProfile, token }) {
  const hostRef = useRef(null);
  const mapRef = useRef(null);
  const infoRef = useRef(null);
  const poolRef = useRef([]);          // reused google.maps.Marker objects
  const ringsRef = useRef([]);         // google.maps.Polygon, one per ring
  const builtRef = useRef(false);
  // Which home the card is showing, read inside a fetch that may land after a
  // second pin has been clicked.
  const selectedRef = useRef(null);
  selectedRef.current = selected;
  const pointsRef = useRef(points);
  const [status, setStatus] = useState('loading');   // loading | ok | noauth
  const [pending, setPending] = useState(null);      // a fly-to asked for before the map was ready

  pointsRef.current = points;

  // ---- load the API, once ----
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!MAPS_KEY) { setStatus('noauth'); return; }
    let cancelled = false;
    window.gm_authFailure = () => { if (!cancelled) setStatus('noauth'); };

    const ensureLoader = () => new Promise((resolve, reject) => {
      if (window.google?.maps?.Map) { resolve(); return; }
      const existing = document.getElementById('gmaps-js');
      if (existing) {
        existing.addEventListener('load', () => resolve());
        existing.addEventListener('error', reject);
        return;
      }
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
        if (cancelled || !hostRef.current || builtRef.current) return;
        builtRef.current = true;
        const g = window.google.maps;
        mapRef.current = new g.Map(hostRef.current, {
          center: DEFAULT_CENTER,
          zoom: DEFAULT_ZOOM,
          mapTypeId: 'roadmap',
          mapTypeControl: true,
          streetViewControl: false,
          fullscreenControl: true,
          clickableIcons: false,
          // Google's own points of interest compete with the pins for
          // attention and for clicks, and none of them is a home.
          styles: [
            { featureType: 'poi', elementType: 'labels', stylers: [{ visibility: 'off' }] },
            { featureType: 'transit', elementType: 'labels', stylers: [{ visibility: 'off' }] },
          ],
        });
        infoRef.current = new g.InfoWindow();
        // Closing the card has to clear the selection as well as hide the
        // window: without this, clicking the same pin again sets state that is
        // already set, nothing re-renders, and the card appears to be broken.
        infoRef.current.addListener('closeclick', () => onSelect(null));
        if (!cancelled) setStatus('ok');
      } catch {
        if (!cancelled) setStatus('noauth');
      }
    })();
    return () => {
      cancelled = true;
      // Markers outlive React's tree unless they are taken off the map by
      // hand: leaving the pool behind on a route change is 31,163 overlays
      // nobody can reach.
      for (const m of poolRef.current) m.setMap(null);
      poolRef.current = [];
    };
    // onSelect is setState and never changes identity, so this runs once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- draw what is in view, clustering near neighbours ----
  //
  // Runs on every idle and whenever the filters change. Everything in here is
  // a loop over plain numbers, so it costs about a millisecond for the whole
  // farm; the expensive thing is Google markers, and the grid is what keeps
  // their number in the hundreds.
  const redraw = useCallback(() => {
    const map = mapRef.current;
    if (!map || status !== 'ok') return;
    const g = window.google.maps;
    const bounds = map.getBounds();
    if (!bounds) return;

    const ne = bounds.getNorthEast();
    const sw = bounds.getSouthWest();
    // A tenth of the viewport of slack, so a short pan does not pop pins in at
    // the edge.
    const padLat = (ne.lat() - sw.lat()) * 0.1;
    const padLng = (ne.lng() - sw.lng()) * 0.1;
    const north = ne.lat() + padLat, south = sw.lat() - padLat;
    const east = ne.lng() + padLng, west = sw.lng() - padLng;

    const zoom = map.getZoom();
    const worldPx = 256 * Math.pow(2, zoom);
    const CELL = 54;   // pixels; about a thumb, so a cluster is always tappable

    const cells = new Map();
    const all = pointsRef.current;
    for (let i = 0; i < all.length; i++) {
      const p = all[i];
      const lat = p[1], lng = p[2];
      if (lat > north || lat < south || lng > east || lng < west) continue;
      // Web Mercator, the projection the tiles are in: clustering in degrees
      // instead would draw tighter cells at the top of the screen than the
      // bottom.
      const wx = ((lng + 180) / 360) * worldPx;
      const siny = Math.min(Math.max(Math.sin((lat * Math.PI) / 180), -0.9999), 0.9999);
      const wy = (0.5 - Math.log((1 + siny) / (1 - siny)) / (4 * Math.PI)) * worldPx;
      // A string key, not two numbers packed into one. Packing them as
      // cx * 100000 + cy looked tidier and was wrong: at zoom 20 a cell index
      // runs to 4,971,027, so cells far apart shared a key and two homes
      // streets apart merged into one cluster drawn between them. The few
      // milliseconds this costs on a full-farm frame are worth a map that
      // never invents a cluster.
      const key = ((wx / CELL) | 0) + ',' + ((wy / CELL) | 0);
      let cell = cells.get(key);
      if (!cell) { cell = { n: 0, lat: 0, lng: 0, buckets: [0, 0, 0, 0], first: p }; cells.set(key, cell); }
      cell.n += 1;
      cell.lat += lat;
      cell.lng += lng;
      cell.buckets[p[3]] += 1;
    }

    const info = infoRef.current;
    const pool = poolRef.current;
    let used = 0;

    const take = () => {
      let m = pool[used];
      if (!m) {
        // optimized is deliberately left to Google's own judgement: forcing it
        // on draws the markers into one canvas, where a cluster's count label
        // is not reliably drawn, and the grid above has already cut the number
        // of live markers to the point where it makes little difference.
        m = new g.Marker({ map });
        // One listener per pooled marker, reading whatever that marker is
        // currently standing for. Re-adding listeners on every redraw leaked
        // them by the thousand.
        m.addListener('click', () => {
          const payload = m.get('payload');
          if (!payload) return;
          if (payload.kind === 'cluster') {
            // Zoom into the cluster rather than listing what is in it: the
            // next zoom breaks it apart, which is the answer to "what is in
            // there".
            map.setCenter({ lat: payload.lat, lng: payload.lng });
            map.setZoom(Math.min((map.getZoom() || DEFAULT_ZOOM) + 2, 20));
            return;
          }
          onSelect(payload.home);
        });
        // pool[used] is the slot this marker was asked for, so appending puts
        // it exactly there and the next frame finds it again.
        pool.push(m);
      }
      used += 1;
      return m;
    };

    for (const cell of cells.values()) {
      const m = take();
      if (cell.n === 1) {
        const p = cell.first;
        const bucket = BUCKETS[p[3]];
        m.setPosition({ lat: p[1], lng: p[2] });
        m.setIcon({
          path: g.SymbolPath.CIRCLE,
          scale: 6,
          fillColor: bucket.color,
          fillOpacity: 0.95,
          strokeColor: '#fff',
          strokeWeight: 1.5,
        });
        m.setLabel(null);
        m.setTitle(p[7] || fmtApn(p[0]));
        // Opted out is bucket 0, not 2. This read `=== 2`, which is Real Geeks,
      // so for every pin drawn since the buckets were introduced it was a Real
      // Geeks pin that was raised and a blocked home that could sit hidden
      // under a neighbour -- the one thing this map must not do.
      m.setZIndex(p[3] === 0 ? 3 : 2);   // an opt-out is never hidden under a neighbour
        m.set('payload', { kind: 'home', home: pointToHome(p, communityNames, zipNames, subTypeNames) });
      } else {
        // The colour of whichever list most of the cell's homes are on. Said
        // in the legend, because a cluster cannot be four colours at once.
        let top = 0;
        for (let b = 1; b < 4; b++) if (cell.buckets[b] > cell.buckets[top]) top = b;
        const bucket = BUCKETS[top];
        const scale = cell.n < 10 ? 11 : cell.n < 50 ? 14 : cell.n < 200 ? 17 : cell.n < 1000 ? 20 : 23;
        m.setPosition({ lat: cell.lat / cell.n, lng: cell.lng / cell.n });
        m.setIcon({
          path: g.SymbolPath.CIRCLE,
          scale,
          fillColor: bucket.color,
          fillOpacity: 0.82,
          strokeColor: '#fff',
          strokeWeight: 2,
        });
        m.setLabel({
          text: cell.n < 1000 ? String(cell.n) : (cell.n / 1000).toFixed(1) + 'k',
          color: '#fff',
          fontSize: cell.n < 1000 ? '11px' : '10px',
          fontWeight: '700',
        });
        m.setTitle(cell.n.toLocaleString() + ' homes — click to zoom in');
        m.setZIndex(1);
        m.set('payload', { kind: 'cluster', lat: cell.lat / cell.n, lng: cell.lng / cell.n });
      }
      if (!m.getMap()) m.setMap(map);
    }

    // Whatever the pool holds beyond what this frame needed is parked, not
    // destroyed: the next pan almost certainly wants it back.
    for (let i = used; i < pool.length; i++) {
      if (pool[i].getMap()) pool[i].setMap(null);
    }
    // Nothing on screen means nothing to point at.
    if (cells.size === 0) info?.close();
  }, [status, communityNames, onSelect]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || status !== 'ok') return;
    const g = window.google.maps;
    const l = map.addListener('idle', redraw);
    return () => g.event.removeListener(l);
  }, [status, redraw]);

  useEffect(() => { redraw(); }, [points, redraw]);

  // ---- centring on one home ----
  useEffect(() => {
    flyToRef.current = (lat, lng) => {
      const map = mapRef.current;
      if (!map) { setPending({ lat, lng }); return; }
      map.panTo({ lat, lng });
      if ((map.getZoom() || 0) < 17) map.setZoom(17);
    };
    return () => { flyToRef.current = null; };
  }, [flyToRef]);

  useEffect(() => {
    if (status === 'ok' && pending && mapRef.current) {
      mapRef.current.panTo(pending);
      mapRef.current.setZoom(17);
      setPending(null);
    }
  }, [status, pending]);

  // ---- the card on the chosen home ----
  // The chosen communities' outlines, over the base map and under the pins.
  // Rebuilt whenever the choice changes rather than restyled, because the set
  // is small -- a handful of rings, not thousands of markers -- and a polygon
  // whose path is replaced in place keeps its old bounds for a frame.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !window.google?.maps) return;
    for (const poly of ringsRef.current) poly.setMap(null);
    ringsRef.current = [];
    for (const r of rings || []) {
      ringsRef.current.push(new window.google.maps.Polygon({
        map,
        paths: r.path,
        // Outline, not a fill: a filled shape over the pins would hide the
        // thing the outline is meant to put in context. A trace of fill keeps
        // the inside readable as "this is the area".
        strokeColor: '#0b5c8a',
        strokeOpacity: 0.95,
        strokeWeight: 2,
        fillColor: '#0b5c8a',
        fillOpacity: 0.06,
        // Under the markers, and never swallowing a click meant for a pin.
        zIndex: 1,
        clickable: false,
      }));
    }
  }, [rings]);

  // Markers outlive a re-render; polygons must not outlive the component.
  useEffect(() => () => {
    for (const poly of ringsRef.current) poly.setMap(null);
    ringsRef.current = [];
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    const info = infoRef.current;
    if (!map || !info || status !== 'ok') return;
    if (!selected || selected.lat == null) { info.close(); return; }
    // The card opens straight away on what the pin already carries, then the
    // rest arrives. Fetched on the click and not with the map: 29,902 homes'
    // worth of history and room sizes is not something to carry up front.
    info.setContent(cardHtml(selected, null, true));
    info.setPosition({ lat: selected.lat, lng: selected.lng });
    info.open({ map });

    let dropped = false;
    const apnAsked = selected.apn;
    (async () => {
      try {
        const res = await fetch('/api/farm?detail=' + encodeURIComponent(apnAsked),
          { headers: { Authorization: 'Bearer ' + token } });
        if (!res.ok) throw new Error(String(res.status));
        const detail = await res.json();
        // A second pin can be clicked while this is in the air; its own fetch
        // owns the card by then.
        if (dropped || !infoRef.current || selectedRef.current?.apn !== apnAsked) return;
        infoRef.current.setContent(cardHtml(selected, detail, false));
      } catch {
        if (dropped || selectedRef.current?.apn !== apnAsked) return;
        infoRef.current?.setContent(cardHtml(selected, { failed: true }, false));
      }
    })();
    // The card is a string of HTML handed to Google, so its button cannot carry
    // a React handler. domready fires once Google has put that HTML in the
    // page; the listener is dropped straight after so it cannot pile up card
    // after card. Falling back to the href would navigate away, which is the
    // thing Sez asked to stop, so it is cancelled whether or not the handler
    // is there.
    const bind = info.addListener('domready', () => {
      const btn = document.getElementById('mp-openprofile');
      if (btn) btn.addEventListener('click', (e) => {
        e.preventDefault();
        onOpenProfile(selected.apn, selected.address);
      });
      bind.remove();
    });
    return () => { dropped = true; bind.remove(); };
  }, [selected, status, onOpenProfile, token]);

  return (
    <>
      {status === 'noauth' && (
        <div className="mp-mapfail">
          <p><b>The map could not load.</b></p>
          <p className="mp-dim">
            Google Maps refused the key. Check <code>NEXT_PUBLIC_GOOGLE_MAPS_KEY</code> — the same one the
            RealScout map uses — and that the Maps JavaScript API is enabled on it.
          </p>
        </div>
      )}
      <div ref={hostRef} className="mp-map" />
      {/* The card's own button has to be a real link so a middle-click opens the
          profile in a new tab; an InfoWindow cannot host a React handler, so it
          carries an anchor and this layer carries nothing. */}
    </>
  );
}

// The pin card. Plain HTML because an InfoWindow is not React's to render.
function cardHtml(h, detail, loading) {
  const badges = [];
  const bucketKey = h.bucket ? h.bucket.key : '';
  if (h.bucket) {
    badges.push(`<span style="background:${h.bucket.color};color:#fff;border-radius:4px;padding:1px 6px;font-size:11px">${esc(h.bucket.label)}</span>`);
  }
  const f = h.flags || 0;
  const chip = (text, color) =>
    `<span style="border:1px solid ${color};color:${color};border-radius:4px;padding:1px 5px;font-size:11px">${esc(text)}</span>`;
  if (f & FLAG.rs_archived) badges.push(chip('Archived in RealScout', '#8a2020'));
  if (f & FLAG.mc_unsubscribed) badges.push(chip('Unsubscribed', '#8a2020'));
  if (f & FLAG.mc_bounced) badges.push(chip('Bounced', '#8a2020'));
  // The coloured badge above already names the system the pin is coloured for,
  // so a home coloured Mailchimp was showing "Mailchimp" and "In Mailchimp"
  // side by side. Each system is named once: by the badge when the pin is its
  // colour, by a chip when the home is in it but coloured for something else.
  if (SYSTEM.realscout(f) && bucketKey !== 'realscout') badges.push(chip('RealScout contact', '#296190'));
  if ((f & FLAG.has_realgeeks) && bucketKey !== 'realgeeks') badges.push(chip('Real Geeks lead', '#296190'));
  if (f & FLAG.has_mailchimp_open) badges.push(chip('Opened an email', '#1c5b34'));
  else if ((f & FLAG.has_mailchimp) && bucketKey !== 'mailchimp') badges.push(chip('In Mailchimp', '#6a7a82'));
  else if ((f & FLAG.has_mailchimp) && bucketKey === 'mailchimp') badges.push(chip('Never opened one', '#6a7a82'));
  if (f & FLAG.has_mailchimp_subscribed) badges.push(chip('Subscribed in Mailchimp', '#1c5b34'));
  if (f & FLAG.has_realgeeks_subscribed) badges.push(chip('Subscribed in Real Geeks', '#1c5b34'));
  if (f & FLAG.has_value_interest) badges.push(chip('Asked what it is worth', '#b45309'));
  if (f & FLAG.failed_to_sell) badges.push(chip('Listed and did not sell', '#b45309'));
  if (f & FLAG.sold) badges.push(chip('Listed and sold', '#1c5b34'));
  if (f & FLAG.occ_known) {
    badges.push(chip(f & FLAG.occ_elsewhere ? 'Owner lives elsewhere' : 'Owner lives there', '#42535c'));
  }
  if (f & FLAG.nb_valid) badges.push(chip('Valid email', '#1c5b34'));
  if (f & FLAG.nb_invalid) badges.push(chip('Invalid email', '#8a2020'));

  const reach = [];
  if (f & FLAG.has_owner) reach.push('owner on file');
  if (f & FLAG.has_phone) reach.push('phone');
  if (f & FLAG.has_email) reach.push('email');

  return (
    // Scrolls inside itself: with history and the home's facts a well-worked
    // home has far more to say than a blank one, and it has to stay on screen.
    '<div style="font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;color:#1a2630;max-width:280px;max-height:60vh;overflow-y:auto">'
    + `<div style="font-weight:700;font-size:14px;line-height:1.3">${esc(h.address || fmtApn(h.apn))}</div>`
    + `<div style="font-size:12px;color:#6a7a82;margin-top:2px">${esc([h.community || 'no community', fmtApn(h.apn)].join(' · '))}</div>`
    // Both scores, each said by name. They come from different places and run
    // on different scales, so an unlabelled number would be unreadable -- and
    // "Not scored" is only true when NEITHER has a figure.
    + (h.realscout_score != null || h.seller_score != null
      ? '<div style="font-size:12.5px;margin-top:6px">'
        + (h.realscout_score != null
          ? `RealScout score <b>${h.realscout_score}</b>` : '')
        + (h.realscout_score != null && h.seller_score != null ? '<br>' : '')
        + (h.seller_score != null ? `Seller score <b>${h.seller_score}</b>` : '')
        + '</div>'
      : '<div style="font-size:12.5px;margin-top:6px;color:#6a7a82">Not scored</div>')
    + (reach.length
      ? `<div style="font-size:12px;color:#6a7a82;margin-top:3px">Have: ${esc(reach.join(', '))}</div>`
      : '<div style="font-size:12px;color:#6a7a82;margin-top:3px">No owner contact on file</div>')
    + (badges.length
      ? `<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:7px">${badges.join('')}</div>`
      : '')
    + engageHtml(detail)
    + factsHtml(h, detail)
    + historyHtml(detail, loading)
    + `<a id="mp-openprofile" href="${esc(profileHref(h.apn, h.address))}" style="display:inline-block;margin-top:9px;background:#296190;color:#fff;text-decoration:none;border-radius:6px;padding:6px 11px;font-size:13px;font-weight:600">Open home profile →</a>`
    + '</div>'
  );
}

const money = (v) => (v == null ? null : '$' + Number(v).toLocaleString('en-US'));
const niceDate = (d, yearOnly) => {
  if (!d) return '';
  if (yearOnly) return String(d).slice(0, 4);
  const t = Date.parse(String(d) + 'T00:00:00Z');
  return Number.isNaN(t) ? String(d) : new Date(t).toLocaleDateString('en-US',
    { month: 'short', year: 'numeric', timeZone: 'UTC' });
};

// What RealScout has seen them do, once the detail has landed. Each line only
// when the home has it, so nothing empty appears.
function engageHtml(detail) {
  const rs = detail?.realscout;
  if (!rs) return '';
  const bits = [];
  if (rs.opens && rs.opens[90]) bits.push(`${rs.opens[90]} open${rs.opens[90] === 1 ? '' : 's'}`);
  if (rs.clicks && rs.clicks[90]) bits.push(`${rs.clicks[90]} click${rs.clicks[90] === 1 ? '' : 's'}`);
  if (!bits.length && !(rs.visits || []).length) return '';
  const v = (rs.visits || []).length;
  return '<div style="font-size:12px;color:#42535c;margin-top:6px">'
    + (bits.length ? `RealScout, last 90 days: ${esc(bits.join(' · '))}` : '')
    + (bits.length && v ? '<br>' : '')
    + (v ? `${v} visit${v === 1 ? '' : 's'} on record` : '')
    + '</div>';
}

// Size, rooms, lot and age. The MLS has living area for about half the farm;
// farm.properties fills the rest in from the county, so a home with no listing
// still shows its facts.
function factsHtml(h, detail) {
  const p = detail?.property || null;
  const type = h.sub_type || p?.property_type || null;
  const sqft = h.living_area || p?.living_sqft || null;
  const beds = h.beds != null ? h.beds : (p?.beds != null ? Number(p.beds) : null);
  const baths = h.baths != null ? h.baths : (p?.baths != null ? Number(p.baths) : null);
  const lot = p?.lot_sqft || null;
  const built = h.year_built || p?.year_built || null;
  const bits = [];
  if (type) bits.push(esc(String(type).replace(/_/g, ' ')));
  if (beds != null || baths != null) {
    bits.push([beds != null ? beds + ' bd' : null, baths != null ? baths + ' ba' : null]
      .filter(Boolean).join(' / '));
  }
  if (sqft) bits.push(Number(sqft).toLocaleString('en-US') + ' sq ft');
  if (lot) bits.push(Number(lot).toLocaleString('en-US') + ' sq ft lot');
  if (built) bits.push('built ' + built);
  if (!bits.length) return '';
  return `<div style="font-size:12px;color:#42535c;margin-top:7px;padding-top:6px;border-top:1px solid #e6eaec">${bits.join(' · ')}</div>`;
}

// The last few things that happened, newest first, with a link to the rest.
function historyHtml(detail, loading) {
  if (loading) return '<div style="font-size:12px;color:#8a98a0;margin-top:7px">Loading history…</div>';
  if (detail?.failed) return '<div style="font-size:12px;color:#8a2020;margin-top:7px">Could not load this home\u2019s details.</div>';
  const all = detail?.history || [];
  if (!all.length) return '<div style="font-size:12px;color:#8a98a0;margin-top:7px">No listing or sale on record.</div>';
  const rows = all.slice(0, 4).map((e) => {
    const price = money(e.price);
    return '<div style="display:flex;justify-content:space-between;gap:8px;padding:2px 0">'
      + `<span>${esc(e.event)}${e.source === 'public record' ? ' <span style="color:#8a98a0">(public record)</span>' : ''}</span>`
      + `<span style="color:#6a7a82;white-space:nowrap">${esc(niceDate(e.date, e.year_only))}${price ? ' · ' + esc(price) : ''}</span>`
      + '</div>';
  }).join('');
  return '<div style="font-size:12px;color:#42535c;margin-top:7px;padding-top:6px;border-top:1px solid #e6eaec">'
    + '<div style="font-weight:600;margin-bottom:2px">History</div>'
    + rows
    + (all.length > 4
      ? `<div style="color:#8a98a0;margin-top:2px">and ${all.length - 4} more in the profile</div>` : '')
    + '</div>';
}

const css = `
  .mp-boot { max-width: 600px; margin: 60px auto; padding: 0 16px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a2630; }
  .mp-boot a { color: #296190; }

  .mp-shell { display: flex; height: 100vh; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a2630; }
  /* The panel sits over the map rather than beside it, so the map runs the
     full width behind it and the panel's own corners show. */
  .mp-side { position: absolute; top: 12px; left: 12px; bottom: 12px; width: 364px; z-index: 5;
    background: #d9f3fc; border-radius: 16px; padding: 12px; overflow-y: auto;
    color: #1c1c1e; box-shadow: 0 10px 34px rgba(16, 46, 62, .18);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
  .mp-side::-webkit-scrollbar { width: 8px; }
  .mp-side::-webkit-scrollbar-thumb { background: rgba(32, 72, 92, .22); border-radius: 8px; }
  .mp-mapwrap { flex: 1; position: relative; min-width: 0; }
  .mp-map { position: absolute; inset: 0; }
  .mp-mapfail { position: absolute; z-index: 5; inset: 0; display: flex; flex-direction: column; justify-content: center; align-items: center; gap: 6px; background: #fff; padding: 24px; text-align: center; }
  .mp-mapfail code { background: #eef2f4; padding: 1px 5px; border-radius: 4px; font-size: 12.5px; }

  /* Sticky, as Sez asked, so the count and the reset stay in view while the
     filters scroll under them. top is -12px and the margins are pulled out by
     the same 12px, because the panel's own padding would otherwise leave a
     band above this row for the filters to scroll through in full view. */
  .mp-head { display: flex; align-items: center; gap: 8px;
    position: sticky; top: -12px; z-index: 6;
    margin: -12px -12px 0; padding: 12px; background: #d9f3fc;
    border-radius: 16px 16px 0 0; }
  .mp-headcount { font-size: 13.5px; color: #42535c; margin-left: 2px;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .mp-headcount b { font-size: 15px; color: #1c1c1e; }
  .mp-headof { color: #6a7a82; }
  .mp-headbtns { display: flex; align-items: center; gap: 6px; margin-left: auto; }
  .mp-resetbtn { height: 34px; padding: 0 12px; border: 1px solid #cdd8dd; border-radius: 8px;
    background: #eef6fa; color: #8a98a0; font-size: 12.5px; font-weight: 600;
    font-family: inherit; cursor: pointer; white-space: nowrap; }
  .mp-resetbtn.on { background: #c2e4fa; border-color: #a8d4f2; color: #3478f6; }
  .mp-resetbtn:disabled { cursor: default; }

  /* The info sign and what it shows. The box is positioned against the sign
     and kept inside the panel's width, so a long explanation wraps rather
     than running off the side of a 364px column. */
  .mp-pairnote { font-size: 12px; line-height: 1.45; margin: 2px 2px 10px; padding: 9px 11px;
    background: #eef6ec; border: 1px solid #cfe3ca; border-radius: 8px; color: #3d5c38; }

  .mp-winnote { font-size: 11.5px; line-height: 1.4; color: #8a6d3b; margin: 4px 0 0; }

  .mp-conflict { font-size: 12px; line-height: 1.45; margin: 2px 2px 10px; padding: 9px 11px;
    background: #fdf2e6; border: 1px solid #f0d8b8; border-radius: 8px; color: #7a4b12; }
  .mp-conflict .mp-linkbtn { display: inline-block; margin-top: 6px; padding: 4px 9px;
    border: 1px solid #d9a441; border-radius: 7px; background: #fff; color: #7a4b12;
    font-size: 12px; font-weight: 600; text-decoration: none; }

  .mp-infowrap { position: relative; display: inline-flex; align-items: center;
    margin-left: 5px; vertical-align: middle; }
  .mp-info { width: 17px; height: 17px; padding: 0; border: 0; border-radius: 50%;
    background: #b4ccd6; color: #fff; font-size: 11.5px; font-weight: 700;
    font-family: Georgia, 'Times New Roman', serif; font-style: italic; line-height: 17px;
    cursor: pointer; flex: none; }
  .mp-info:hover, .mp-info[aria-expanded="true"] { background: #3478f6; }
  .mp-info:focus-visible { outline: 2px solid #3478f6; outline-offset: 2px; }
  /* left, top/bottom, width and max-height are set in JS from the sign's own
     position on screen; fixed is what gets it out of the three boxes that
     were clipping it. */
  .mp-infobox { position: fixed; z-index: 40; overflow-y: auto;
    padding: 9px 11px; background: #fff;
    border: 1px solid #d7e0e5; border-radius: 10px;
    box-shadow: 0 8px 22px rgba(16, 46, 62, .20);
    font-size: 12px; line-height: 1.5; color: #42535c; font-weight: 400; text-align: left;
    /* Named rather than inherited: the sign's own button is set in italic
       Georgia for the "i", and the box is a step away from the panel it used
       to sit inside. */
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
  .mp-infobox a { color: #296190; }

  /* The group's row: the button fills it and the sign sits at the end. */
  .mp-grouprow { display: flex; align-items: center; gap: 6px; padding-right: 10px; }
  .mp-grouprow .mp-grouphead { flex: 1; min-width: 0; }

  /* The three-line button. Three spans rather than an icon font or an SVG,
     so it needs nothing loaded and turns into a cross when the menu is open. */
  .mp-burger { display: inline-flex; flex-direction: column; justify-content: center; gap: 5px;
    width: 38px; height: 34px; padding: 0 8px; border: 1px solid #d3dade; border-radius: 8px;
    background: #fff; cursor: pointer; }
  .mp-burger span { display: block; height: 2px; background: #42535c; border-radius: 2px;
    transition: transform .15s ease, opacity .15s ease; }
  .mp-burger:hover { border-color: #aab6bc; }
  .mp-burger.on { background: #eef2f4; border-color: #aab6bc; }
  .mp-burger.on span:nth-child(1) { transform: translateY(7px) rotate(45deg); }
  .mp-burger.on span:nth-child(2) { opacity: 0; }
  .mp-burger.on span:nth-child(3) { transform: translateY(-7px) rotate(-45deg); }

  .mp-menume { font-size: 12px; color: #6a7a82; }

  /* The ZIP ticks sit right under the button. They read as one row of four
     rather than four loose checkboxes. */
  .mp-chips { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 10px 0 12px; }
  .mp-chip { height: 34px; padding: 0 16px; border: none; border-radius: 999px;
    background: #cde4ed; color: #1c1c1e; font-size: 14px; font-weight: 600; font-family: inherit;
    cursor: pointer; }
  .mp-chip:hover { background: #bfdce7; }
  /* Chosen has to be unmistakable, not a shade apart: these four decide what
     the whole map is showing. */
  .mp-chip.on { background: #2a497d; color: #fff; }
  .mp-chipnote { font-size: 12.5px; color: #7d8b92; }

  .mp-commbox { margin-bottom: 12px; }
  .mp-mainbtn { display: flex; align-items: center; justify-content: center; gap: 8px;
    width: 100%; height: 50px; border: none; border-radius: 12px;
    background: #2a497d; color: #fff; font-size: 15px; font-weight: 700; font-family: inherit;
    cursor: pointer; }
  .mp-mainbtn:hover { background: #24406e; }
  .mp-mainbtncount { min-width: 22px; height: 22px; padding: 0 7px; border-radius: 999px;
    background: rgba(255, 255, 255, .22); font-size: 12.5px; line-height: 22px; text-align: center; }

  /* ---- section headers ---- */
  .mp-sechead { display: flex; align-items: center; gap: 8px; margin: 16px 2px 8px; }
  .mp-seclabel { flex: 1; min-width: 0; font-size: 15px; font-weight: 600; color: #7d8b92; }
  .mp-secall { font-size: 13px; color: #7d8b92; }

  /* ---- the iOS-style switch ---- */
  .mp-toggle { width: 48px; height: 28px; flex: none; padding: 0; border: none; border-radius: 999px;
    background: #e2e5e8; cursor: pointer; position: relative; transition: background .16s ease; }
  .mp-toggle i { position: absolute; top: 2px; left: 2px; width: 24px; height: 24px; border-radius: 50%;
    background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.28); transition: transform .16s ease; }
  .mp-toggle.on { background: #3478f6; }
  .mp-toggle.on i { transform: translateX(20px); }

  /* ---- the pin-status card ---- */
  .mp-card { background: #fafdff; border-radius: 14px; overflow: hidden; }
  .mp-crow { display: flex; align-items: center; gap: 10px; height: 54px; padding: 0 12px;
    border-bottom: 1px solid #e3e5e8; }
  .mp-crow:last-child { border-bottom: none; }
  .mp-sq { width: 14px; height: 14px; flex: none; border-radius: 4px; }
  .mp-crowlabel { flex: 1; min-width: 0; font-size: 17px; overflow: hidden;
    text-overflow: ellipsis; white-space: nowrap; }
  .mp-crowcount { color: #7d8b92; font-size: 14px; font-variant-numeric: tabular-nums; }

  /* ---- the filter group cards ---- */
  .mp-group { background: #fafdff; border-radius: 14px; margin-bottom: 12px; overflow: hidden; }
  .mp-grouphead { display: flex; align-items: center; gap: 8px; width: 100%; height: 50px;
    padding: 0 12px; border: none; background: none; font-family: inherit; font-size: 17px;
    color: #1c1c1e; cursor: pointer; text-align: left; }
  .mp-groupname { flex: 1; min-width: 0; }
  .mp-groupcount { min-width: 22px; height: 22px; padding: 0 7px; border-radius: 999px;
    background: #3478f6; color: #fff; font-size: 12.5px; font-weight: 700; line-height: 22px;
    text-align: center; }
  .mp-chev { color: #9aa4ab; font-size: 20px; line-height: 1; transition: transform .16s ease; }
  .mp-group.open .mp-chev { transform: rotate(90deg); }
  .mp-groupbody { padding: 4px 12px 14px; border-top: 1px solid #e3e5e8; }

  .mp-engage { margin-bottom: 10px; }
  .mp-engage .mp-pairboxes select { flex: 1; min-width: 0; padding: 9px 10px;
    border: 1px solid #d8dde1; border-radius: 9px; font-size: 14px; font-family: inherit;
    background: #fff; color: #1c1c1e; }

  .mp-picked { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 8px; }
  .mp-pickedchip { padding: 5px 10px; border: none; border-radius: 999px; background: #e8eff7;
    color: #27486b; font-size: 12.5px; font-family: inherit; cursor: pointer; }
  .mp-pickedchip:hover { background: #d9e6f3; }
  .mp-pickedclear { padding: 5px 8px; border: none; background: none; color: #7d8b92;
    font-size: 12.5px; font-family: inherit; cursor: pointer; text-decoration: underline; }

  .mp-pair { margin-bottom: 12px; }
  .mp-pairlabel { display: block; font-size: 13px; color: #7d8b92; margin-bottom: 5px; }
  .mp-pairboxes { display: flex; align-items: center; gap: 7px; }
  .mp-pairboxes input { flex: 1; min-width: 0; padding: 9px 10px; border: 1px solid #d8dde1;
    border-radius: 9px; font-size: 14px; font-family: inherit; background: #fff; color: #1c1c1e; }
  .mp-pairto { font-size: 13px; color: #7d8b92; }
  .mp-least { display: flex; gap: 10px; }
  .mp-least > label { flex: 1; min-width: 0; }

  .mp-ticks { display: flex; flex-direction: column; gap: 2px; margin-bottom: 10px; }
  .mp-tick { display: flex; align-items: center; gap: 9px; padding: 7px 2px; font-size: 14.5px;
    cursor: pointer; }
  .mp-tick.on { font-weight: 600; }
  .mp-tick input { margin: 0; width: 17px; height: 17px; cursor: pointer; accent-color: #3478f6; }

  .mp-hint { font-size: 12.5px; color: #7d8b92; line-height: 1.45; margin: 6px 2px 10px; }

  /* ---- the two buttons at the foot ---- */
  .mp-actions { display: flex; gap: 10px; margin: 18px 0 8px; }
  .mp-clearbtn, .mp-tablebtn { flex: 1; min-width: 0; height: 50px; border: none; border-radius: 14px;
    font-size: 15px; font-weight: 600; font-family: inherit; cursor: pointer; text-align: center;
    display: flex; align-items: center; justify-content: center; text-decoration: none; }
  .mp-clearbtn { background: #c2e4fa; color: #3478f6; }
  .mp-clearbtn:disabled { opacity: .55; cursor: default; }
  .mp-tablebtn { background: #3478f6; color: #fff; }
  .mp-tablebtn:hover { background: #2767dd; }
  .mp-reload { border: 1px solid #d3dade; background: #fff; border-radius: 7px; width: 30px; height: 30px; font-size: 15px; cursor: pointer; color: #296190; }
  .mp-reload:disabled { opacity: .5; cursor: default; }
  .mp-nav { display: flex; flex-wrap: wrap; gap: 10px; align-items: center;
    margin-top: 8px; padding: 10px 12px; border: 1px solid #e3e8ea; border-radius: 10px;
    background: #fbfcfc; }
  .mp-nav a { color: #296190; text-decoration: none; font-size: 13px; }
  .mp-nav a:hover { text-decoration: underline; }
  .mp-nav a.on { color: #1a2630; font-weight: 700; cursor: default; }
  /* Buttons that read as links: these used to be anchors to the Parcels page
     and now open the profile here, but they should still look the same. */
  .mp-linkbtn { border: 0; background: none; padding: 0; font-family: inherit; font-size: inherit;
    color: #296190; text-decoration: none; cursor: pointer; text-align: left; }
  .mp-linkbtn:hover { text-decoration: underline; }
  /* While the row is being fetched, and if it cannot be. Same backdrop as the
     profile so the two do not jump about as one replaces the other. */
  .mp-profileboot { position: fixed; inset: 0; background: rgba(16,28,36,.46); z-index: 60;
    display: flex; align-items: center; justify-content: center; padding: 20px; }
  .mp-profilecard { background: #fff; border-radius: 12px; padding: 20px 22px; max-width: 420px;
    font-size: 14px; color: #1a2630; }
  .mp-profilecard p { margin: 0 0 10px; }
  .mp-profileerr { color: #8a2020; }
  .mp-nav a.on:hover { text-decoration: none; }

  .mp-dim { color: #6a7a82; font-size: 13px; }
  .mp-err { color: #8a2020; font-size: 13px; background: #fdf0f0; border: 1px solid #e6c4c4; border-radius: 8px; padding: 8px 10px; }
  .mp-warn { color: #7a5200; font-size: 12.5px; background: #fdf8e8; border: 1px solid #e6d8a8; border-radius: 8px; padding: 8px 10px; }

  .mp-search { position: relative; margin-bottom: 12px; }
  .mp-search input { width: 100%; box-sizing: border-box; padding: 9px 11px; border: 1px solid #d3dade; border-radius: 8px; font-size: 14px; font-family: inherit; }
  .mp-search input:focus { outline: none; border-color: #296190; }
  .mp-searchbusy { position: absolute; right: 10px; top: 9px; color: #9aa4ab; }
  .mp-suggest { position: absolute; z-index: 30; top: calc(100% + 3px); left: 0; right: 0; max-height: 300px; overflow-y: auto; list-style: none; margin: 0; padding: 4px; background: #fff; border: 1px solid #d3dade; border-radius: 8px; box-shadow: 0 8px 24px rgba(20,40,60,.14); }
  .mp-suggest button { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 6px 8px; border-radius: 6px; cursor: pointer; font-family: inherit; }
  .mp-suggest button:hover { background: #eaf2fa; }
  .mp-suggestaddr { display: block; font-size: 13.5px; color: #1c2b33; }
  .mp-suggestmeta { display: block; font-size: 11.5px; color: #6a7a82; }
  .mp-suggestnone { padding: 8px; }

  .mp-clear { border: 0; background: none; color: #296190; font-size: 12.5px; cursor: pointer; padding: 0; text-decoration: underline; font-family: inherit; }




  .mp-dot { width: 11px; height: 11px; border-radius: 50%; flex: none; box-shadow: 0 0 0 1.5px #fff inset; }

  .mp-field { display: block; margin-bottom: 10px; position: relative; }
  .mp-field > span { display: block; font-size: 13px; color: #7d8b92; margin-bottom: 5px; }
  .mp-field select, .mp-field input[type=number] { width: 100%; padding: 9px 10px;
    border: 1px solid #d8dde1; border-radius: 9px; font-size: 14px; font-family: inherit;
    background: #fff; color: #1c1c1e; }

  .mp-multibtn { display: flex; align-items: center; width: 100%; gap: 6px; padding: 8px 10px; border: 1px solid #d3dade; border-radius: 8px; font-family: inherit; font-size: 13.5px; background: #fff; color: #1c2b33; cursor: pointer; text-align: left; }
  .mp-multibtn.on { border-color: #296190; color: #296190; background: #eaf2fa; }
  .mp-multitext { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mp-multicaret { font-size: 10px; color: #9aa4ab; }
  .mp-multipanel { position: absolute; z-index: 25; top: calc(100% + 3px); left: 0; right: 0; max-height: 290px; overflow-y: auto; background: #fff; border: 1px solid #d3dade; border-radius: 8px; box-shadow: 0 8px 24px rgba(20,40,60,.14); padding: 6px; }
  .mp-multisearch { width: 100%; box-sizing: border-box; padding: 6px 8px; border: 1px solid #d3dade; border-radius: 6px; font-size: 13px; font-family: inherit; margin-bottom: 4px; }
  .mp-multiclear { border: 0; background: none; color: #296190; font-size: 12px; cursor: pointer; padding: 2px 6px; font-family: inherit; text-decoration: underline; }
  .mp-multirow { display: flex; align-items: center; gap: 7px; padding: 4px 6px; border-radius: 5px; cursor: pointer; font-size: 13px; }
  .mp-multirow:hover { background: #f1f5f8; }
  .mp-multirow span:first-of-type { flex: 1; min-width: 0; }
  .mp-multicount { color: #9aa4ab; font-size: 11.5px; font-variant-numeric: tabular-nums; }
  .mp-multinone { padding: 6px; }

  .mp-list { list-style: none; margin: 0; padding: 0; }
  .mp-list li { border-bottom: 1px solid #eef2f4; }
  .mp-list li.on { background: #eaf2fa; }
  .mp-list button { display: flex; align-items: center; gap: 7px; width: 100%; text-align: left; border: 0; background: none; padding: 7px 4px; cursor: pointer; font-family: inherit; }
  .mp-list button:hover { background: #f1f5f8; }
  .mp-listaddr { flex: 1; min-width: 0; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mp-listmeta { font-size: 11px; color: #6a7a82; white-space: nowrap; }
  .mp-listmore { margin-top: 8px; line-height: 1.45; }

  .mp-built { font-size: 11px; color: #9aa4ab; margin-top: 16px; line-height: 1.45; }

  /* A floating panel over a phone-width map would cover the map it is
     filtering, so below 860px it stops floating and stacks above it. */
  @media (max-width: 860px) {
    .mp-shell { flex-direction: column; height: auto; }
    .mp-side { position: static; width: auto; inset: auto; margin: 10px; box-shadow: none; }
    .mp-mapwrap { height: 70vh; }
  }
`;
