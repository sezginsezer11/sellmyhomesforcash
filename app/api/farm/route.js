import { NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../lib/supabase';
import { buildRoster, makeMatcher, pairByOrder } from '../../../lib/farm/people';
import { farmDb } from '../../../lib/farm/db';
import { refreshParcelFlags } from '../../../lib/parcel-universe';
// Shared with the lead matcher: the same address must resolve to the same
// parcel during an upload and on screen.
import { resolveApnsByAddress, apnKey, chunked } from '../../../lib/farm/resolve-apn';
import { parseFarmCsv, summarize, classifyOwner } from '../../../lib/farm/import';
import { mailingRow, mailingCsv, isMailable } from '../../../lib/mailing-csv';
import { buildNameIndex, buildExpansion, expand, mailingPersonName }
  from '../../../lib/farm/person-name';
// Finding a home by the person in it or the number that called: two stored
// lookups keyed by APN, resolved before the parcel query rather than joined
// into it. See the head of that file for why.
import { findParcelsByPerson, matchLabel } from '../../../lib/farm/person-search';

// ===== Main Database =====
// One row per parcel, keyed by APN and address. Two sources:
//
//   public.mls_parcels   every parcel ever seen in an MLS export, with its
//                        latest listing episode — ALL statuses. (Not
//                        mls_prospects, which filters to expired/canceled/
//                        withdrawn and so hides the ~21.6k sold parcels.)
//   farm.properties      the homeowner database from title/county imports —
//                        the system of record for owners and mailing addresses
//
// THE COMMUNITY RULE: the community and area of an address come from Sez's
// Google My Maps boundaries (public.parcel_communities, tagged by polygon), and
// from nothing else. The MLS ships its own community_name / subdivision /
// neighborhood / mls_area on every listing, and a title export ships its own
// "subdivision" column. All of that is KEPT -- it stays in mls_listings and in
// farm.import_rows -- but it is never shown as the community and never written
// into farm.properties.community. One listing of a home calls it "CARMEL
// VALLEY" and the next "Other (OTHR)"; the map says which of the 175 polygons
// the address actually sits in. A parcel the map doesn't cover shows no
// community, which is the truthful answer, not the MLS's.
//
// They live in different schemas, so PostgREST can't join them in one request.
// The parcel list is filtered, sorted and paged by the database; owner details
// are then fetched for just the APNs on the page. That keeps one page load to
// two requests regardless of how large the farm grows.

function isAdminEmail(email) {
  const list = (process.env.ADMIN_EMAILS || 'sez@carmelvalley.com')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return !!email && list.includes(email.toLowerCase());
}

async function requireAdmin(request) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data?.user || !isAdminEmail(data.user.email)) return null;
  return data.user;
}

// Sez's farm is Carmel Valley, Del Mar, Rancho Santa Fe and Fairbanks Ranch.
// Filter TO these rather than excluding Yorba Linda (92886) by name: postal
// codes arrive with +4 suffixes ("92886-5926"), which a name-based exclusion
// misses. `like` with a trailing * catches both "92130" and "92130-1234".
const ZIPS = ['92130', '92067', '92014', '92091'];
const zipFilter = ZIPS.map((z) => `postal_code.like.${z}*`).join(',');

// Digits only — farm.properties stores APNs that way (its check constraint
// enforces it) and so does mls_listings.apn_normalized.

const splitCsv = (v) => (v || '').trim().split(',').map((s) => s.trim()).filter(Boolean);
// Strip the characters that are special inside PostgREST's .or() mini-syntax,
// so a comma or paren typed into a search box can't break the filter apart or
// smuggle an extra clause into it.
const escLike = (s) => s.replace(/[,()]/g, '');

const PARCEL_FIELDS = [
  'group_key', 'apn_normalized', 'flagged', 'address', 'postal_code',
  'community_name', 'subdivision', 'neighborhood', 'property_sub_type',
  'beds_total', 'baths_total', 'living_area', 'lot_size_sqft', 'year_built',
  'last_status', 'last_off_market_date', 'last_list_price', 'last_current_price',
  'last_close_price', 'last_close_date', 'total_listings',
  'times_listed_without_selling', 'times_sold', 'lat', 'lng', 'tag',
  'hoa_fee', 'hoa_fee_frequency', 'mello_roos_annual',
].join(',');

// The same list plus what add_mls_parcels_mapped_view.sql attaches: the
// community and area from Sez's map, joined in the database so they can be
// filtered and sorted like any other column.
//
// resolved_apn is the parcel's APN with the county's address points filling in
// for exports that carried none. Those rows key on 'addr:<address_key>', so
// without it they join to neither the map nor the owner tables and arrive on
// screen with no community and no owner, which is what happened to 11 of the
// 25 parcels the MLS tagged Sterling.
const MAPPED_FIELDS = PARCEL_FIELDS +
  ',resolved_apn,map_community,map_area,map_tested,map_coord_source,best_lat,best_lng' +
  ',has_realscout,has_realgeeks,parcel_source' +
  ',in_homeowner_db,has_owner,has_phone,has_email,has_callable_phone';

// The seller score and the number of contacts it was worked out from, added
// to the view by add_parcel_seller_scores.sql. Asked for separately so that a
// view which predates that file costs a clear warning rather than dropping the
// page back to the unjoined parcel list, which would lose Community and Area
// too -- the 42703 the missing column raises is the same code that means
// "this view is too old", and the two want different answers.
const SCORE_FIELDS = ',seller_score,scored_contacts';

// The three signals the seller score is built out of, added to the view by
// add_mls_parcels_mapped_view.sql once add_parcel_mailchimp.sql has made the
// table the first of them reads. Asked for in the same breath as the score,
// because they arrive with it and go missing with it.
const SIGNAL_FIELDS = ',has_mailchimp,failed_to_sell,has_value_interest,has_mailchimp_open,has_mailchimp_subscribed,has_realgeeks_subscribed,owner_lives_elsewhere';

// The styles of email address on a parcel, as a set: ['gmail','company'] for a
// home where one owner uses Gmail and another writes from work. An array
// rather than a column per provider, because the question is "any of these"
// and the list of providers will keep growing -- a new one is a row in
// public.email_domain_styles, not another column here and another migration.
const EMAIL_FIELDS = ',email_kinds';

// The two do-not-add blocks: a home where someone archived on RealScout or
// unsubscribed in Mailchimp already lives. Added by add_do_not_add_blocks.sql
// and then add_mls_parcels_mapped_view.sql, so like the signals above they
// arrive together and go missing together -- asked for only when the rest of
// that group is, rather than failing the whole search on a view that predates
// them.
const BLOCK_FIELDS = ',rs_archived,mc_unsubscribed,mc_bounced'
  + ',has_verified_email,has_invalid_email,has_doubtful_email'
  + ',has_catchall_email,has_unknown_email,has_disposable_email,has_unchecked_email'
  + ',owner_1_is_person,owner_2_is_person,has_named_person';

// Which column each sortable header maps onto, and which way it should go when
// first clicked: names and places read naturally A–Z, while sizes, prices and
// dates are nearly always wanted largest or most recent first.
//
// Owner, mailing address and "in database" are deliberately absent. They come
// from the farm schema, which is fetched per page after the parcels are chosen,
// so ordering by them would sort only the hundred rows already on screen and
// silently lie about the other 14,900.
const SORTABLE = {
  address:      { col: 'address',              asc: true  },
  apn:          { col: 'apn_normalized',       asc: true  },
  community:    { col: 'map_community',        asc: true  },
  area:         { col: 'map_area',             asc: true  },
  zip:          { col: 'postal_code',          asc: true  },
  status:       { col: 'last_status',          asc: true  },
  beds:         { col: 'beds_total',           asc: false },
  baths:        { col: 'baths_total',          asc: false },
  sqft:         { col: 'living_area',          asc: false },
  lot:          { col: 'lot_size_sqft',        asc: false },
  built:        { col: 'year_built',           asc: false },
  sale_date:    { col: 'last_close_date',      asc: false },
  sale_price:   { col: 'last_close_price',     asc: false },
  off_market:   { col: 'last_off_market_date', asc: false },
  times_listed: { col: 'total_listings',       asc: false },
  // Highest first: the point of the score is who to call, and nobody opens
  // this column to find the least likely seller. Parcels with no score sort
  // last either way -- nullsFirst is false on every order below -- so an
  // unscored home never takes a place at the top it has not earned.
  seller_score: { col: 'seller_score',         asc: false },
};

// Read every parcel in the four ZIPs in pages, with a stable order. Without an
// order by, PostgREST is free to return rows in a different order on each page
// request, which repeats some rows and skips others — measured at 27 of 100 on
// this very view. The order matters even here, where only distinct values are
// wanted: a skipped page is a missing option in the filter list.
//
// Read from the stored list, not from mls_parcels. mls_parcels re-derives every
// parcel's latest listing with window functions, so building the pick-lists off
// it measured 14 to 31 seconds — long enough for the request to die on the way
// back, which is what an empty "No options." in the filter bar actually was.
// The same 15,017 rows come out of mls_parcel_universe in about a quarter of a
// second.
async function readAllParcels(fields, cap = 25000) {
  const pageSize = 1000;
  const { count, error: countErr } = await supabaseAdmin
    .from('mls_parcel_universe').select('group_key', { count: 'exact', head: true })
    .eq('parcel_source', 'mls').or(zipFilter);
  if (countErr) return { data: null, error: countErr };

  const total = Math.min(count ?? 0, cap);
  const starts = [];
  for (let from = 0; from < total; from += pageSize) starts.push(from);

  // Fetched together rather than one after another: sixteen sequential pages
  // took 10.7 seconds against the live view, which is too long to sit in front
  // of a filter bar.
  const pages = await Promise.all(starts.map((from) => supabaseAdmin
    .from('mls_parcel_universe').select(fields)
    .eq('parcel_source', 'mls').or(zipFilter)
    .order('group_key', { ascending: true })
    .range(from, from + pageSize - 1)));

  const failed = pages.find((p) => p.error);
  if (failed) return { data: null, error: failed.error };
  return { data: pages.flatMap((p) => p.data || []), error: null };
}

// The pick-lists behind the filter bar, built from the parcels actually in the
// farm rather than from the whole county — an option that matches nothing is
// worse than no option at all.
// The pick-lists are the same for everyone looking at the page and change only
// when a file is uploaded or the map is rebuilt, so the answer is kept for a
// couple of minutes rather than rebuilt for every open of the filter bar. An
// upload clears it, so a new community shows up as soon as it exists.
let optionsCache = { at: 0, value: null };
let boundaryCache = { at: 0, value: null };
// The given-name dictionary and the un-truncation map, both read from the
// owners table. They are rebuilt rather than stored because they are made of
// real owners' names, which do not belong in the repository.
let nameCache = { at: 0, index: null, expansion: null };

async function nameHelpers(db) {
  if (nameCache.index && Date.now() - nameCache.at < OPTIONS_TTL) return nameCache;
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from('owners')
      .select('owner_name, first_name, last_name, company_name')
      .order('id', { ascending: true }).range(from, from + 999);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  nameCache = { at: Date.now(), index: buildNameIndex(rows), expansion: buildExpansion(rows) };
  return nameCache;
}
const OPTIONS_TTL = 120000;

// Every community and area the map has tagged, read the way readAllParcels
// reads parcels: count first, then all the pages at once. Nineteen pages one
// after another took 2.8 seconds of the four the filter bar used to sit
// through, for a list of about forty names.
async function readTaggedCommunities() {
  // The filters go after select(), not before it: from() alone has no neq().
  const tagged = (cols, opts) => supabaseAdmin.from('parcel_communities')
    .select(cols, opts).neq('community', '').not('community', 'is', null);
  try {
    const { count, error } = await tagged('apn', { count: 'exact', head: true });
    if (error) return [];     // not tagged yet; the bar still works without it
    const starts = [];
    for (let from = 0; from < Math.min(count ?? 0, 60000); from += 1000) starts.push(from);
    const pages = await Promise.all(starts.map((from) => tagged('community,area')
      .order('apn', { ascending: true }).range(from, from + 999)));
    if (pages.some((pg) => pg.error)) return [];
    return pages.flatMap((pg) => pg.data || []);
  } catch { return []; }
}

async function filterOptions() {
  // The mailers Sez has sent, newest first, for the "which mailer" pick-list.
  // Four rows today; read on its own rather than in the overlap below so a
  // missing table costs the pick-list and nothing else.
  let campaigns = [];
  try {
    const { data } = await supabaseAdmin.schema('farm')
      .from('campaigns').select('id,name,channel,send_date')
      .order('send_date', { ascending: false });
    campaigns = (data || []).map((c) => ({
      id: c.id, name: c.name, channel: c.channel, send_date: c.send_date,
    }));
  } catch { /* the rest of the filters still work */ }

  // How far back the day-by-day RealScout record actually reaches. Sent so
  // the opens and clicks note can say what is really behind a long window
  // instead of letting the box imply history that is not there yet.
  let dailyHistory = null;
  try {
    const { data } = await supabaseAdmin
      .from('realscout_daily_coverage').select('*').maybeSingle();
    if (data && data.days_captured) dailyHistory = data;
  } catch { /* the note simply says nothing about history */ }

  // Five independent reads. Run one after another they are about four seconds,
  // which is long enough to watch; overlapped they cost whatever the slowest
  // one costs.
  const [parcelRes, tagRes, neverRes, mapRows, listRes] = await Promise.all([
    readAllParcels(
      'community_name,subdivision,property_sub_type,elementary_school,middle_school,high_school,last_status',
    ),
    // Tags are the one pick-list that cannot come from the stored list: a tag
    // is typed by hand onto a listing and has to read live. There are only
    // ever a handful of tagged parcels, so this asks for those rows alone
    // rather than carrying a tag column through all 15,017.
    supabaseAdmin.from('mls_parcels_mapped').select('tag')
      .not('tag', 'is', null).neq('tag', '').or(zipFilter).limit(5000),
    // "Never listed" is the county half of the stored list: a parcel with no
    // MLS record at all. Counted straight off the list rather than from the
    // rows read above, which are the listed half and so can only ever count
    // zero -- which is why the option never appeared even though 15,955
    // parcels qualify.
    supabaseAdmin.from('mls_parcel_universe').select('group_key', { count: 'exact', head: true })
      .eq('parcel_source', 'county').or(zipFilter),
    readTaggedCommunities(),
    // Lists are shared with the Off Market page -- the same hand-built
    // selections of parcels, keyed by group_key, so they filter this table too.
    (async () => {
      try {
        const [{ data: ls }, { data: items }] = await Promise.all([
          supabaseAdmin.from('mls_lists').select('id,name').order('updated_at', { ascending: false }),
          supabaseAdmin.from('mls_list_items').select('list_id').limit(20000),
        ]);
        return { ls, items };
      } catch { return { ls: [], items: [] }; }   // optional here; the rest of the bar still works
    })(),
  ]);

  const { data, error } = parcelRes;
  if (error) return { error };
  const tagRows = tagRes.data;

  const uniq = (key) => {
    const seen = new Set();
    for (const r of data || []) { const v = (r[key] || '').toString().trim(); if (v) seen.add(v); }
    return Array.from(seen).sort((a, b) => a.localeCompare(b));
  };
  // Tags carry a count, as they do on the Off Market page: a tag on four
  // parcels is worth picking, one on none is a typo.
  const tagCounts = new Map();
  for (const r of tagRows || []) {
    const t = (r.tag || '').toString().trim();
    if (t) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
  }
  const neverListed = neverRes.count || 0;

  // Communities and areas come from the map, so the pick-list is the same set
  // of names the Community and Area columns show. The MLS's own community text
  // is deliberately not offered here — it is reachable through the "Community
  // (MLS text search)" box, which says what it searches.
  const cs = new Map();
  const as = new Map();
  for (const r of mapRows) {
    if (r.community) cs.set(r.community, (cs.get(r.community) || 0) + 1);
    if (r.area) as.set(r.area, (as.get(r.area) || 0) + 1);
  }
  const mappedParcels = mapRows.length;
  const communities = [...cs.entries()].map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const areas = [...as.entries()].map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);

  const listCounts = {};
  for (const it of listRes.items || []) listCounts[it.list_id] = (listCounts[it.list_id] || 0) + 1;
  const lists = (listRes.ls || []).map((l) => ({ id: l.id, name: l.name, item_count: listCounts[l.id] || 0 }));

  return {
    communities,
    areas,
    daily_history: dailyHistory,
    mapped_parcels: mappedParcels,
    // The MLS's own words, returned so the back end can see them. Not offered
    // as community options.
    mls_communities: uniq('community_name'),
    mls_subdivisions: uniq('subdivision'),
    sub_types: uniq('property_sub_type'),
    schools: {
      elementary: uniq('elementary_school'),
      middle: uniq('middle_school'),
      high: uniq('high_school'),
    },
    statuses: uniq('last_status'),
    never_listed: neverListed,
    campaigns,
    tags: Array.from(tagCounts.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)),
    lists,
  };
}

export async function GET(request) {
  const user = await requireAdmin(request);
  if (!user) return NextResponse.json({ error: 'Not authorized' }, { status: 401 });

  const url = new URL(request.url);

  // Past uploads, newest first. The per-file counts were written into notes as
  // JSON at import time (farm.import_batches has no columns for them), so they
  // are parsed back here rather than recomputed from the rows.
  if (url.searchParams.get('uploads') === '1') {
    const { data, error } = await farmDb().from('import_batches')
      .select('id,source,file_name,row_count,notes,imported_at')
      .order('imported_at', { ascending: false }).limit(100);
    if (error) {
      const fix = error.code === '42P01'
        ? 'The farm schema is not installed. Run add_farm_schema.sql in the Supabase SQL editor.'
        : error.message;
      return NextResponse.json({ error: fix, code: error.code }, { status: 503 });
    }
    const uploads = (data || []).map((b) => {
      let summary = null;
      try { summary = b.notes ? JSON.parse(b.notes) : null; } catch { summary = null; }
      return { ...b, notes: summary ? null : b.notes, summary };
    });
    return NextResponse.json({ uploads });
  }

  // ---- everything known about one home ----
  //
  // The table shows one line per parcel, which is all it can; this is what
  // opening that line asks for. Phone numbers and email addresses are
  // deliberately NOT part of the list query -- there are 79,000 of them, and
  // fetching them for a hundred rows to show none of them would be waste.
  // ---- the address box's dropdown ----
  //
  // Typing a house number should offer the homes it could be, not make Sez
  // guess the rest of the street. Matches the address text and, when the
  // typing is digits, the APN too, so "305261" finds the parcel as readily as
  // "13491 Tierra" finds the house.
  //
  // One entry per home: the view is already one row per home, so there is
  // nothing to collapse -- but the limit is small and the answer is ordered,
  // because this runs on every keystroke the debounce lets through.
  const suggest = (url.searchParams.get('suggest') || '').trim();
  if (suggest) {
    if (suggest.length < 3) return NextResponse.json({ matches: [] });
    const digits = suggest.replace(/\D/g, '');
    const terms = [`address.ilike.%${escLike(suggest)}%`];
    // 4 digits is where an APN fragment stops matching every house number in
    // the county; below that the address match alone is the useful one.
    if (digits.length >= 4) terms.push(`resolved_apn.like.${digits}*`);

    // Who, as well as where. Resolved first and in parallel with the address
    // lookup, because the typed name has to become a list of APNs before the
    // parcel query can ask for those homes.
    //
    // A smaller cap than the search's: the dropdown shows twelve rows, so
    // there is no sense resolving six hundred homes to throw 588 of them
    // away. A name that matches more than this is one the person is still
    // typing.
    const [addrRes, people] = await Promise.all([
      supabaseAdmin
        .from('mls_parcels_mapped')
        .select('group_key,resolved_apn,address,postal_code,map_community,map_area,last_status')
        .or(zipFilter)
        .or(terms.join(','))
        .order('address', { ascending: true })
        .limit(12),
      findParcelsByPerson(supabaseAdmin, suggest, { cap: 40, truncate: true }),
    ]);
    const { data, error } = addrRes;
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    // The homes a person or a number matched, fetched as parcels so a
    // suggestion carries the same address, community and zip as any other.
    let peopleRows = [];
    if (people.apns.length) {
      const { data: pd } = await supabaseAdmin
        .from('mls_parcels_mapped')
        .select('group_key,resolved_apn,address,postal_code,map_community,map_area,last_status')
        .or(zipFilter)
        .in('resolved_apn', people.apns)
        .order('address', { ascending: true })
        .limit(12);
      peopleRows = pd || [];
    }

    const row = (m) => ({
      // Built exactly as the list builds a row's key, so picking a
      // suggestion can be matched to the row the table would have shown.
      key: m.resolved_apn || m.group_key,
      apn: m.resolved_apn,
      address: m.address,
      zip: (m.postal_code || '').slice(0, 5),
      community: m.map_community || null,
      area: m.map_area || null,
      status: m.last_status || null,
      // What found it, when it wasn't the address: the owner's name, or the
      // number. Without this, typing a name returns a list of streets with
      // nothing to say why.
      matched: matchLabel(people.labels.get(m.resolved_apn)) || null,
    });

    // Name and phone hits lead. Someone who typed a name is looking for a
    // person, and an address match on the same letters ("Lee" in "Leeward
    // Way") is the coincidence, not the answer.
    const seen = new Set();
    const matches = [];
    for (const m of [...peopleRows, ...(data || [])]) {
      const k = m.resolved_apn || m.group_key;
      if (seen.has(k)) continue;
      seen.add(k);
      matches.push(row(m));
      if (matches.length >= 12) break;
    }
    return NextResponse.json({ matches, warning: people.warning || undefined });
  }

  const detailApn = apnKey(url.searchParams.get('detail') || '');
  if (detailApn) {
    const db = farmDb();
    const out = { apn: detailApn, property: null, owners: [], people: [], contacts: { phones: [], emails: [] }, propstream: null, roster: [], history: [], realscout: null, mailers: [], warnings: [] };
    try {
      const [{ data: prop }, { data: links }] = await Promise.all([
        db.from('properties').select('*').eq('apn', detailApn).maybeSingle(),
        db.from('property_owners').select('owner_id,is_current').eq('apn', detailApn),
      ]);
      out.property = prop || null;
      const ownerIds = [...new Set((links || []).map((l) => l.owner_id))];
      if (ownerIds.length) {
        const [{ data: owners }, { data: contacts, error: contactErr }] = await Promise.all([
          db.from('owners').select('*').in('id', ownerIds),
          db.from('owner_contacts').select('owner_id,kind,value,label,dnc,rank,source').in('owner_id', ownerIds),
        ]);
        // The contacts table arrived in a later migration than owners did, so
        // say which half is missing rather than showing an owner with no way
        // to reach them and letting it look like there is none.
        if (contactErr) {
          out.warnings.push(contactErr.code === '42P01' || contactErr.code === 'PGRST205'
            ? 'Phone numbers and emails are not stored yet: run add_farm_owner_contacts.sql, then upload the owner file again.'
            : 'Phone numbers and emails unavailable: ' + contactErr.message);
        }
        const byOwner = new Map();
        for (const c of contacts || []) {
          if (!byOwner.has(c.owner_id)) byOwner.set(c.owner_id, []);
          byOwner.get(c.owner_id).push(c);
        }
        const rank = (c) => (c.rank == null ? 99 : c.rank);
        out.owners = (owners || []).map((o) => {
          const mine = byOwner.get(o.id) || [];
          return {
            ...o,
            is_current: (links || []).find((l) => l.owner_id === o.id)?.is_current ?? null,
            // Numbered as the file numbered them: Phone 1 first, because the
            // export puts the most likely number there.
            phones: mine.filter((c) => c.kind === 'phone').sort((a, b) => rank(a) - rank(b)),
            emails: mine.filter((c) => c.kind === 'email').sort((a, b) => rank(a) - rank(b)),
          };
        });
      }
      // ---- contacts filed against the home itself ----
      //
      // A skip trace is keyed by the parcel, not by the name on the deed, so a
      // home with no owner row has nothing to hang its numbers on. Reading only
      // by owner_id showed nothing at all for those homes, which looked like
      // "no contact details" rather than "filed under the APN".
      const { data: apnContacts, error: apnCErr } = await db
        .from('owner_contacts').select('owner_id,kind,value,label,dnc,rank,source').eq('apn', detailApn);
      if (apnCErr && apnCErr.code !== '42P01' && apnCErr.code !== 'PGRST205') {
        out.warnings.push('Could not read the contacts filed on this home: ' + apnCErr.message);
      }
      // Whatever an owner already shows is not repeated here.
      const shownAlready = new Set();
      for (const o of out.owners) {
        for (const c of [...(o.phones || []), ...(o.emails || [])]) shownAlready.add(c.kind + '|' + c.value);
      }
      const byRank = (a, b) => (a.rank == null ? 99 : a.rank) - (b.rank == null ? 99 : b.rank);
      const loose = (apnContacts || []).filter((c) => !shownAlready.has(c.kind + '|' + c.value));
      out.contacts = {
        phones: loose.filter((c) => c.kind === 'phone').sort(byRank),
        emails: loose.filter((c) => c.kind === 'email').sort(byRank),
      };

      // ---- what NeverBounce said about each address ----
      //
      // Display only. The verdict is attached to the address as it is sent to
      // the screen and is never written back onto the contact: the address on
      // file stays exactly as it was imported.
      //
      // Matched the same way the verifier stored it -- lower-cased and trimmed
      // -- so an address that differs only in case still finds its verdict.
      // Only the addresses on THIS home are asked for, not the whole table.
      const everyEmail = [];
      for (const o of out.owners) for (const c of (o.emails || [])) everyEmail.push(c);
      for (const c of out.contacts.emails) everyEmail.push(c);
      if (everyEmail.length) {
        const wanted = [...new Set(everyEmail
          .map((c) => (c.value || '').trim().toLowerCase()).filter(Boolean))];
        const { data: verdicts, error: vErr } = await supabaseAdmin
          .from('email_verifications')
          .select('email,result,flags,suggested_correction,checked_at')
          .in('email', wanted);
        // A missing table is not worth a warning on a page that otherwise
        // works: the labels simply do not appear until a run has happened.
        if (vErr && vErr.code !== '42P01' && vErr.code !== 'PGRST205') {
          out.warnings.push('Could not read the email check results: ' + vErr.message);
        }
        const byEmail = new Map((verdicts || []).map((v) => [v.email, v]));
        for (const c of everyEmail) {
          const v = byEmail.get((c.value || '').trim().toLowerCase());
          c.verification = v
            ? { result: v.result, checked_at: v.checked_at,
                flags: v.flags || null, suggested_correction: v.suggested_correction || null }
            : null;
        }
      }

      // ---- the people, as against the name on title ----
      //
      // farm.owners is whoever the deed says; farm.contacts is a person, with
      // a first and last name and sometimes their own email. A skip trace puts
      // two of them behind one "JOHN A SMITH TR" and neither is reachable from
      // the title name alone.
      const { data: links2, error: pErr } = await db
        .from('contact_properties').select('contact_id,relationship').eq('apn', detailApn);
      if (pErr && pErr.code !== '42P01' && pErr.code !== 'PGRST205') {
        out.warnings.push('Could not read the people on this home: ' + pErr.message);
      }
      const contactIds = [...new Set((links2 || []).map((l) => l.contact_id))];
      if (contactIds.length) {
        const { data: people } = await db
          .from('contacts')
          .select('id,first_name,last_name,email,phone,source,source_id,email_opt_in,notes')
          .in('id', contactIds);
        out.people = (people || []).map((c) => ({
          ...c,
          relationship: (links2 || []).find((l) => l.contact_id === c.id)?.relationship || null,
          // The import writes source 'other' with the vendor in source_id, so
          // the vendor is read from there rather than guessed from the source.
          from_propstream: typeof c.source_id === 'string' && c.source_id.startsWith('propstream:'),
        }));
      }

      // ---- the PropStream row behind this home ----
      const { data: psRows, error: psErr } = await db
        .from('import_rows').select('batch_id,data').eq('data->>_apn10', detailApn);
      if (psErr && psErr.code !== '42P01' && psErr.code !== 'PGRST205') {
        out.warnings.push('Could not read the PropStream row: ' + psErr.message);
      }
      if (psRows && psRows.length) {
        const batchIds = [...new Set(psRows.map((r) => r.batch_id))];
        const { data: batches } = await db
          .from('import_batches').select('id,source,file_name,notes,imported_at').in('id', batchIds);
        // Only a batch that says PropStream. The uploader files it under
        // source 'other', so the name is in the notes and nowhere else.
        const psBatch = (batches || []).find((b) => /propstream/i.test(b.notes || b.file_name || ''));
        const psRow = psBatch ? psRows.find((r) => r.batch_id === psBatch.id) : null;
        if (psRow) {
          const d = psRow.data || {};
          const v = (k) => {
            const x = d[k];
            if (x === undefined || x === null) return null;
            const t = String(x).trim();
            return t === '' ? null : t;
          };
          const loans = [1, 2, 3, 4, 5].map((n) => ({
            n,
            amount: v(`Loan ${n} Amount`),
            balance: v(`Loan ${n} Balance`),
            date: v(`Loan ${n} Date`),
            lender: v(`Loan ${n} Lender`),
            rate: v(`Loan ${n} Rate`),
            type: v(`Loan ${n} Type`),
          })).filter((l) => l.amount || l.balance || l.lender);
          // Phones and emails as the export numbered them, with the type and
          // the DNC flag that came with each. These overlap farm.owner_contacts
          // -- the same numbers, filed against the owner -- but PropStream's own
          // profile lists them per home, and showing them here is the point of
          // the exercise.
          const psPhones = [1, 2, 3, 4, 5].map((n) => ({
            n,
            value: v(`Phone ${n}`),
            type: v(`Phone ${n} Type`),
            dnc: /^(y|t|1|true|yes|public)/i.test(v(`Phone ${n} DNC`) || ''),
          })).filter((x) => x.value);
          const psEmails = [1, 2, 3].map((n) => ({ n, value: v(`Email ${n}`) })).filter((x) => x.value);
          out.propstream = {
            imported_at: psBatch.imported_at,
            batch_notes: psBatch.notes || null,
            // The whole row, so the panel can lay the profile out from the
            // export's own fields instead of a hand-picked few. Already behind
            // the admin gate, like everything else on this route.
            fields: d,
            phones: psPhones,
            emails: psEmails,
            est_value: v('Est. Value'),
            est_equity: v('Est. Equity'),
            est_ltv: v('Est. Loan-to-Value'),
            open_loan_balance: v('Est. Remaining balance of Open Loans'),
            total_open_loans: v('Total Open Loans'),
            loans,
            // PropStream reads these off the recorded deed. MLS is the better
            // source for a sale and overrides it, so these are labelled as the
            // county record rather than shown as the sale.
            last_sale_date: v('Last Sale Date'),
            last_sale_amount: v('Last Sale Amount'),
            last_sale_recording_date: v('Last Sale Recording Date'),
            // Two names on ONE sale -- joint buyers -- not a last and a prior
            // sale.
            last_sale_buyers: [v('Last Sale Buyer Name 1'), v('Last Sale Buyer Name 2')].filter(Boolean),
            // The export DOES carry the sale before that, on 10,770 of the
            // 14,297 rows. An earlier note here said it carried none, which
            // was simply wrong.
            prior_sale_buyers: [v('Prior Sale Buyer Name 1'), v('Prior Sale Buyer Name 2')].filter(Boolean),
            // Owner 1 and Owner 2 as the export names them. A first name here
            // means a person; a last name on its own is usually the trust, and
            // it arrives cut to 30 characters ("Chen & Shi Living Trust 11-01-"),
            // so it is shown as given and never split into people.
            owner_1_first: v('Owner 1 First Name'),
            owner_1_last: v('Owner 1 Last Name'),
            owner_2_first: v('Owner 2 First Name'),
            owner_2_last: v('Owner 2 Last Name'),
            care_of_name: v('Mailing Care of Name'),
            last_cash_buyer: v('Last Cash Buyer'),
            owner_occupied: v('Owner Occupied'),
            vacant: v('Vacant'),
            do_not_mail: v('Do Not Mail'),
            monthly_rent: v('Monthly Rent'),
            est_year_built: v('Effective Year Built'),
          };
        }
      }

      // ---- everyone we have a name for, and which email looks like whose ----
      //
      // Display only. Nothing here is written anywhere: it reads the names
      // already on the home and says which address appears to belong to which
      // of them.
      //
      // The buyer fields are the dependable people. They arrive as
      // "VRABEL MARTIN S" -- surname first, sometimes a maiden name on the end
      // -- and which token is the surname cannot be told reliably, so the name
      // is title-cased for reading and NEVER reordered. The matching below
      // compares token by token, so the order does not matter to it either.
      //
      // "Owner 1 Last Name" with no first name is almost always the trust, and
      // Everyone this home has a name for, and whose each address looks like.
      // Both live in lib/farm/people.js because the RealScout upload builder
      // asks the same questions and must get the same answers.
      const roster = buildRoster({
        titleNames: out.owners.map((o) => o.owner_names),
        propstream: out.propstream,
        skipTrace: out.people,
      });
      out.roster = roster.map(({ key, ...r }) => r);
      const matchPerson = makeMatcher(roster);

      // Addresses in the order the export numbered them, Email 1 first.
      const everyEmailInOrder = [];
      for (const o of out.owners) for (const c of (o.emails || [])) everyEmailInOrder.push(c);
      for (const c of out.contacts.emails) everyEmailInOrder.push(c);

      for (const c of everyEmailInOrder) {
        const m = matchPerson(c.value);
        if (m) c.person = { ...m, basis: 'name' };
      }
      pairByOrder(everyEmailInOrder, roster);
    } catch (e) {
      return NextResponse.json({ error: e.message || 'Could not read the homeowner database.' }, { status: 500 });
    }
    // ---- what the MLS has watched happen to this home ----
    // One listing becomes one or two events: it was listed, and then it either
    // sold or came off the market without selling. Those are different facts
    // about the same listing and a history that showed only the last of them
    // would hide how long a home has been trying to sell -- which, for this
    // CRM, is the whole point of looking.
    try {
      const { data: listings } = await supabaseAdmin
        .from('mls_listings')
        .select('mls_number,status_normalized,listing_contract_date,off_market_date,'
          + 'close_date,orig_list_price,current_price,close_price,living_area,property_sub_type')
        .eq('apn_normalized', detailApn);

      const events = [];
      const money = (v) => (v == null || v === '' ? null : Number(v));
      const OFF = { expired: 'Expired', canceled: 'Canceled', cancelled: 'Canceled',
        withdrawn: 'Withdrawn' };
      // A lease row must never be read as a sale. There is none today --
      // mls_listings is sale-only, its four sub-types are Single Family
      // Residence, Condominium, Townhouse and Own Your Own, and its statuses
      // are sold, expired, canceled, active, withdrawn and pending -- so this
      // matches nothing now. It is here because if the feed ever starts
      // carrying leases, the row would otherwise come through as "Sold" with
      // the monthly rent in the price column: a $6,500 sale on a $4m house.
      //
      // The spelling is a GUESS at what the feed would send, since no lease
      // row exists to read. It errs towards treating a lease as a rental
      // rather than a sale, which is the safe way round.
      const isLease = (l) => /lease|rent/i.test(l.property_sub_type || '')
        || /lease|rent/i.test(l.status_normalized || '');

      for (const l of listings || []) {
        const sqft = money(l.living_area) || null;
        const asked = money(l.current_price) ?? money(l.orig_list_price);
        if (isLease(l)) {
          if (l.close_date) {
            events.push({ date: l.close_date, event: 'Rented', price: money(l.close_price),
              mls: l.mls_number, rental: true });
          }
          if (l.listing_contract_date) {
            events.push({ date: l.listing_contract_date, event: 'Listed for rent',
              price: money(l.orig_list_price) ?? asked, mls: l.mls_number, rental: true });
          }
          continue;
        }
        if (l.close_date) {
          events.push({ date: l.close_date, event: 'Sold', price: money(l.close_price),
            sqft, mls: l.mls_number });
        } else if (l.off_market_date && OFF[l.status_normalized]) {
          events.push({ date: l.off_market_date, event: OFF[l.status_normalized],
            price: asked, sqft, mls: l.mls_number });
        }
        if (l.listing_contract_date) {
          events.push({ date: l.listing_contract_date, event: 'Listed',
            price: money(l.orig_list_price), sqft, mls: l.mls_number });
        }
      }
      // Rentals, from farm.rental_events. Sez asked for a place to hold when a
      // home was listed for rent, at what rent, and when it was let, "so i can
      // use that later when we have the data" -- and then, asked whether to
      // keep an empty spot on the page meanwhile, said to hide it until then.
      // So there is nowhere on the page this shows until a home has a row: an
      // empty list adds no events and the profile says nothing about rentals.
      // There are no rows today.
      try {
        const { data: rents } = await supabaseAdmin.schema('farm')
          .from('rental_events').select('event,event_date,price,source')
          .eq('apn', detailApn);
        const RENT_LABEL = { listed_for_rent: 'Listed for rent', rented: 'Rented',
          off_rental_market: 'Off the rental market' };
        for (const r of rents || []) {
          if (!r.event_date || !RENT_LABEL[r.event]) continue;
          events.push({ date: r.event_date, event: RENT_LABEL[r.event],
            price: r.price == null ? null : Number(r.price),
            source: r.source || null, rental: true });
        }
      } catch (e) {
        out.warnings.push('Could not read the rental history: ' + e.message);
      }

      // Newest first. Two events can share a date -- listed and withdrawn the
      // same day happens -- so the tie is broken to read in the order things
      // actually happen rather than at random. A rental event ranks beside the
      // sale event it reads like: a let is an ending, a rent listing a start.
      const RANK = { Sold: 0, Rented: 0, Expired: 1, Canceled: 1, Withdrawn: 1,
        'Off the rental market': 1, Listed: 2, 'Listed for rent': 2 };

      // The county's recorded sale, from PropStream, for the 14,110 homes that
      // have one. Thousands of homes in the farm have never been on the MLS at
      // all -- 6701 Solterra Vista Pkwy has a recorded sale in March 2018 and
      // no MLS record whatsoever -- so without this their history reads as
      // empty when it is not.
      //
      // Marked "public record" rather than shown as a sale like any other: it
      // comes from the recorder, not from a listing, and the two should never
      // be mistaken for each other.
      //
      // Matching it to an MLS sale by DATE does not work, and the first version
      // of this got it wrong. The recorder files weeks after the close: across
      // 333 homes on both sources the median gap was 23 days and only 3 shared
      // a date, so an exact-date test would have shown 349 of 352 homes as sold
      // twice. 315 of the 333 fall within 90 days, and 286 of those have an
      // identical price, which is what says it is one sale. The 12 that sit
      // over a year from any MLS sale are real second sales and are kept.
      const pr = out.property;
      const prDay = pr?.last_sale_date ? Date.parse(pr.last_sale_date + 'T00:00:00Z') : null;
      const prPrice = pr?.last_sale_price == null ? null : Number(pr.last_sale_price);
      const alreadyOnMls = prDay == null ? false : events.some((e) => {
        if (e.event !== 'Sold' || !e.date) return false;
        const gap = Math.abs(Date.parse(e.date + 'T00:00:00Z') - prDay) / 86400000;
        if (gap <= 90) return true;
        return prPrice != null && e.price != null && prPrice === e.price && gap <= 365;
      });
      if (pr?.last_sale_date && !alreadyOnMls) {
        events.push({
          date: pr.last_sale_date,
          event: 'Sold',
          price: pr.last_sale_price == null ? null : Number(pr.last_sale_price),
          source: 'public record',
        });
      }
      if (pr?.year_built) {
        events.push({ date: String(pr.year_built) + '-01-01', event: 'Built', price: null,
          year_only: true, source: 'public record' });
      }

      events.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1
        : (RANK[a.event] ?? 9) - (RANK[b.event] ?? 9)));
      out.history = events;
    } catch {
      // History is an extra on this screen, not the reason it exists: if the
      // listings table will not answer, the profile still opens.
      out.warnings.push('Could not read the listing history.');
    }

    // What RealScout has seen this home's contacts do. One home, so these are
    // read straight rather than paged. Absent stays absent: a home with no
    // RealScout contact gets null, not a row of noughts.
    try {
      const { data: eng } = await supabaseAdmin.from('parcel_realscout_engagement')
        .select('opens_30d,opens_60d,opens_90d,clicks_30d,clicks_60d,clicks_90d')
        .eq('apn', detailApn).maybeSingle();
      const { data: vis } = await supabaseAdmin.from('parcel_realscout_visits')
        .select('visit_day').eq('apn', detailApn).order('visit_day', { ascending: false });
      const { data: sc } = await supabaseAdmin.from('parcel_realscout_score')
        .select('realscout_score').eq('apn', detailApn).maybeSingle();
      if (eng || (vis && vis.length) || sc) {
        out.realscout = {
          opens: eng ? { 30: eng.opens_30d, 60: eng.opens_60d, 90: eng.opens_90d } : null,
          clicks: eng ? { 30: eng.clicks_30d, 60: eng.clicks_60d, 90: eng.clicks_90d } : null,
          score: sc ? sc.realscout_score : null,
          visits: (vis || []).map((v) => v.visit_day),
        };
      }
    } catch {
      out.warnings.push('Could not read the RealScout activity.');
    }

    // Every mailer this home has had, newest first. Dates come from the
    // campaign, and those are approximate: taken from print-shop emails and
    // invoices, and editable on the mailers screen.
    try {
      const { data: mail } = await supabaseAdmin.from('parcel_mailer_rows')
        .select('campaign_id,campaign_name,channel,sent_on,segment,status')
        .eq('apn', detailApn).order('sent_on', { ascending: false });
      out.mailers = (mail || []).map((m) => ({
        campaign_id: m.campaign_id, name: m.campaign_name, channel: m.channel,
        sent_on: m.sent_on, segment: m.segment, status: m.status,
      }));
    } catch {
      out.warnings.push('Could not read the mailer history.');
    }

    return NextResponse.json(out);
  }

  // The My Maps polygons, for picking a community on a map instead of out of a
  // list of 161 names. Served apart from options=1 because the rings are far
  // bigger than the rest of the filter bar put together and most page loads
  // never open the map. Counts ride along so each shape can be shaded by how
  // many parcels are actually in it.
  if (url.searchParams.get('boundaries') === '1') {
    if (boundaryCache.value && Date.now() - boundaryCache.at < OPTIONS_TTL) {
      return NextResponse.json(boundaryCache.value, { headers: { 'X-Boundary-Cache': 'hit' } });
    }
    const { data, error } = await supabaseAdmin
      .from('community_boundaries')
      .select('name, layer, geometry_type, ring')
      .order('name', { ascending: true });
    if (error) {
      if (error.code === '42P01' || error.code === 'PGRST205') {
        return NextResponse.json({ error: 'Community boundaries are not imported yet: run add_community_boundaries.sql and upload the KML.' }, { status: 503 });
      }
      console.error(error);
      return NextResponse.json({ error: 'Could not read the boundaries.' }, { status: 500 });
    }
    const opts = optionsCache.value || await filterOptions();
    if (opts.error) {
      return NextResponse.json({ error: opts.error.message, code: opts.error.code }, { status: 500 });
    }
    const counts = new Map((opts.communities || []).map((c) => [c.name, c.count]));
    const areaCounts = new Map((opts.areas || []).map((a) => [a.name, a.count]));
    // Leaflet wants [lat, lng]; the KML import stored [lng, lat].
    const shapes = (data || [])
      .filter((b) => b.geometry_type === 'polygon' && Array.isArray(b.ring) && b.ring.length > 2)
      .map((b) => ({
        name: b.name,
        area: b.layer || null,
        count: counts.get(b.name) || 0,
        ring: b.ring.map((p) => [p[1], p[0]]),
      }));
    const value = {
      shapes,
      areas: [...areaCounts.entries()].map(([name, count]) => ({ name, count })),
      // Said plainly so the map cannot imply it covers the whole database: the
      // My Maps boundaries are Carmel Valley, and Del Mar, Rancho Santa Fe and
      // Fairbanks Ranch have no polygons at all.
      mapped_parcels: opts.mapped_parcels || 0,
    };
    boundaryCache = { at: Date.now(), value };
    return NextResponse.json(value);
  }

  // ---- every pin on the Map view, in one request ----
  //
  // Read from public.parcel_map_points, not from mls_parcels_mapped: one full
  // pass of that view is 3.56s and a LIMIT does not shorten it, so paging 31
  // thousand homes out of it would have been 32 requests at 3.5s each. See the
  // head of add_parcel_map_points.sql.
  //
  // The whole set goes to the browser at once and every filter on the map is
  // applied there, which is what makes the switches and the sliders feel
  // instant -- there is no round trip between ticking "opened a Mailchimp
  // email" and seeing the pins thin out. Everything a filter asks about
  // therefore has to ride along: the community, the score, the six NeverBounce
  // verdicts and the Mailchimp opener flag are all in the payload.
  //
  // Measured end to end on 23 December, warm, against the live database:
  // 31,163 homes read in 2.35s over four batches of eight pages, shaped in
  // 8ms, 2.12 MB of JSON that gzips to 0.39 MB for the browser. 162
  // communities, 30,885 pins, 278 homes with no coordinates. Paging repeated
  // and skipped nothing -- checked by counting distinct keys, which is the
  // failure this ordering exists to prevent.
  //
  // ?zip= and ?community= narrow it in the database instead. They are not used
  // by the page today -- one 2 MB load per session is cheaper than a query per
  // filter change -- and they are here for the farm that grows past what one
  // response should carry. When that happens, the honest fix is loading by
  // viewport rather than a bigger cap: see MAP_CAP below.
  //
  // Two things were measured and NOT done, so they are not re-litigated:
  // aliasing the columns in the select (`select=k:group_key,...`) cuts what
  // PostgREST sends per page from 555 KB to 354 KB, which is not worth a route
  // where a reader has to decode `fa` to mean mc_bounced; and keyset paging
  // instead of offset saves about 45ms a page warm (200ms against 246ms), the
  // cold 828ms being the index walk on a cold cache, which neither fixes.
  if (url.searchParams.get('map') === '1') {
    // Well under Vercel's 4.5 MB response ceiling at the measured 68 bytes a
    // point, and a deliberate line rather than a silent truncation: past this
    // the page is told it is seeing part of the farm.
    const MAP_CAP = 60000;
    const mapZips = (url.searchParams.get('zip') || '').trim()
      .split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
    const mapCommunities = splitCsv(url.searchParams.get('community'));

    const narrow = (sel) => {
      let s = sel;
      if (mapZips.length) s = s.or(mapZips.map((z) => `zip.like.${escLike(z)}*`).join(','));
      if (mapCommunities.length) s = s.in('community', mapCommunities);
      return s;
    };

    const { count, error: countErr } = await narrow(supabaseAdmin
      .from('parcel_map_points').select('group_key', { count: 'exact', head: true }));
    if (countErr) {
      // Said the way every other missing piece of schema is said here: which
      // file to run, rather than a message the screen has no better word for
      // than "Request failed".
      const missingView = countErr.code === '42P01' || countErr.code === 'PGRST205';
      return NextResponse.json({
        error: missingView
          ? 'The map\u2019s parcel list does not exist yet. Run add_parcel_map_points.sql in the Supabase SQL editor \u2014 it builds public.parcel_map_points and wires its refresh into refresh_parcel_flags().'
          : countErr.message,
        code: countErr.code,
      }, { status: missingView ? 503 : 500 });
    }

    const total = Math.min(count ?? 0, MAP_CAP);
    const pageSize = 1000;
    const starts = [];
    for (let from = 0; from < total; from += pageSize) starts.push(from);

    // built_at is the same value on every row -- it is the refresh's clock --
    // so it is asked for once rather than 31,163 times. Thirty thousand copies
    // of one timestamp is about a megabyte between the database and here for
    // something the browser is told once.
    const builtAt = supabaseAdmin
      .from('parcel_map_points').select('built_at').limit(1).maybeSingle();

    // Fetched several at a time rather than one after another, like the
    // pick-lists above: 32 sequential pages of a narrow table is still 32 round
    // trips. Bounded at eight in flight, though -- all 32 at once is more than
    // the connection pooler should be handed for one page load, and the gain
    // over eight is small.
    //
    // Ordered by the key on every page. Without a stable order PostgREST is
    // free to return a row twice and skip another, which on a map is a pin in
    // the wrong place and a home missing from it.
    const FIELDS = 'group_key,apn,address,zip,lat,lng,community,area,status,'
      + 'seller_score,has_owner,has_phone,has_email,has_callable_phone,has_realscout,'
      + 'has_realgeeks,has_mailchimp,has_mailchimp_open,has_mailchimp_subscribed,'
      + 'has_realgeeks_subscribed,has_value_interest,failed_to_sell,'
      + 'rs_archived,mc_unsubscribed,mc_bounced,'
      + 'nb_valid,nb_invalid,nb_catchall,nb_unknown,nb_disposable,nb_unchecked,'
      + 'property_sub_type,living_area,year_built,beds_total,baths_total,'
      // last_close_date earns its place: flagsOf reads it for the "Listed and
      // sold" tick. It was missing here while flagsOf asked for it, so that
      // tick matched nothing at all -- 13,476 homes have a close date, 8,400
      // of them in 92130, and the map found none of them.
      + 'last_close_date,last_close_price,last_off_market_date,owner_lives_elsewhere';
    const rows = [];
    for (let i = 0; i < starts.length; i += 8) {
      const pages = await Promise.all(starts.slice(i, i + 8).map((from) => narrow(supabaseAdmin
        .from('parcel_map_points').select(FIELDS))
        .order('group_key', { ascending: true })
        .range(from, from + pageSize - 1)));
      const failed = pages.find((p) => p.error);
      if (failed) {
        return NextResponse.json({ error: failed.error.message, code: failed.error.code }, { status: 500 });
      }
      for (const p of pages) rows.push(...(p.data || []));
    }
    const { data: builtRow } = await builtAt;

    // ---- the payload ----
    //
    // Arrays, not objects: the key names repeated 31,163 times are most of
    // what a map response weighs. Communities become a dictionary and an index
    // for the same reason -- 161 names instead of 31,163 copies of them.
    const communities = [];
    const communityIdx = new Map();
    const idxOf = (name) => {
      if (!name) return -1;
      if (!communityIdx.has(name)) { communityIdx.set(name, communities.length); communities.push(name); }
      return communityIdx.get(name);
    };

    // The ZIP goes out the same way, as an index into a list of four strings.
    // The map filters by ZIP in the browser, so it needs the ZIP on the pin;
    // sending the string itself would repeat one of four values 31,163 times.
    const zips = [];
    const zipIdx = new Map();
    const zipOf = (z) => {
      if (!z) return -1;
      if (!zipIdx.has(z)) { zipIdx.set(z, zips.length); zips.push(z); }
      return zipIdx.get(z);
    };

    // And the property type, which is a handful of strings over 31,163 rows.
    const subTypes = [];
    const subTypeIdx = new Map();
    const subTypeOf = (t) => {
      if (!t) return -1;
      if (!subTypeIdx.has(t)) { subTypeIdx.set(t, subTypes.length); subTypes.push(t); }
      return subTypeIdx.get(t);
    };

    // A date costs 11 bytes as a string on every one of 31,163 pins. As whole
    // days since 1970 it is a small integer, and the browser only ever
    // compares it with another date turned the same way.
    const dayOf = (d) => {
      if (!d) return null;
      const t = Date.parse(d + 'T00:00:00Z');
      return Number.isNaN(t) ? null : Math.round(t / 86400000);
    };

    // One integer per home instead of sixteen booleans. The browser reads it
    // with the same bit names -- see FLAG in app/admin/map/page.js, which must
    // stay in step with this list.
    // Sold and still on Sez's list. Not a column on the map view but a small
    // view of its own (parcel_sold_still_mailchimp, 414 homes), so it is read
    // once here and carried on the pin as two bits.
    //
    // Two, not one, because "opened" has to mean the SELLER opened. 232 of
    // these homes have some contact who opened; on only 214 is it the person
    // who sold. The other 18 are the new owner opening, and counting those as
    // the seller's interest is exactly the mistake worth avoiding.
    const soldStill = new Set();
    const soldStillOpened = new Set();
    const mapWarnings = [];
    // How far back the day-by-day RealScout record reaches, for the note
    // under the opens and clicks boxes. Null until the first daily pass runs.
    let dailyHistory = null;
    try {
      const { data } = await supabaseAdmin
        .from('realscout_daily_coverage').select('*').maybeSingle();
      if (data && data.days_captured) dailyHistory = data;
    } catch { /* the note says nothing about history, which is honest */ }
    try {
      const { data, error } = await supabaseAdmin
        .from('parcel_sold_still_mailchimp').select('apn,past_owner_opened').limit(5000);
      if (error) throw error;
      for (const r of data || []) {
        if (!r.apn) continue;
        soldStill.add(r.apn);
        if (r.past_owner_opened) soldStillOpened.add(r.apn);
      }
    } catch {
      mapWarnings.push('Could not read who sold and is still on Mailchimp, so that tick finds nothing.');
    }

    const flagsOf = (r) => (
      (r.has_owner ? 1 : 0)
      | (r.has_phone ? 2 : 0)
      | (r.has_email ? 4 : 0)
      | (r.has_realscout ? 8 : 0)
      | (r.has_realgeeks ? 16 : 0)
      | (r.has_mailchimp ? 32 : 0)
      | (r.has_mailchimp_open ? 64 : 0)
      | (r.rs_archived ? 128 : 0)
      | (r.mc_unsubscribed ? 256 : 0)
      | (r.mc_bounced ? 512 : 0)
      | (r.nb_valid ? 1024 : 0)
      | (r.nb_invalid ? 2048 : 0)
      | (r.nb_catchall ? 4096 : 0)
      | (r.nb_unknown ? 8192 : 0)
      | (r.nb_disposable ? 16384 : 0)
      | (r.nb_unchecked ? 32768 : 0)
      | (r.has_callable_phone ? 65536 : 0)
      | (r.has_mailchimp_subscribed ? 131072 : 0)
      | (r.has_realgeeks_subscribed ? 262144 : 0)
      | (r.has_value_interest ? 524288 : 0)
      | (r.failed_to_sell ? 1048576 : 0)
      // Occupancy is three-valued. occ_known says the MLS has an answer;
      // occ_elsewhere says what it is. Both off means nobody knows, which is
      // not the same as the owner living there and must not filter as if it
      // were -- 12,398 of 29,902 homes are in that state.
      | (r.owner_lives_elsewhere == null ? 0 : 2097152)
      | (r.owner_lives_elsewhere ? 4194304 : 0)
      // In the RealScout upload. This used to be readable from the pin's
      // colour, because "uploaded" was a colour of its own. It is now folded
      // into RealScout, so the fact needs a bit of its own or it would be lost
      // for any home that takes a different colour.
      | (r.status === 'uploaded' ? 8388608 : 0)
      // Listed AND sold, the counterpart of failed_to_sell. A close DATE is
      // the test, not a close price: a sale with no price recorded is still a
      // sale, and 'sold' is the question being asked.
      | (r.last_close_date ? 16777216 : 0)
      // Sold, and the contact who predates the sale is still subscribed.
      | (soldStill.has(r.apn) ? 33554432 : 0)
      // ...and that same person opened one. A separate bit so the pair of
      // ticks can mean the seller opened, rather than anyone at the address.
      | (soldStillOpened.has(r.apn) ? 67108864 : 0)
    );

    // A pin has one colour, and these are the order it is chosen in: opted out
    // first, because the one thing this map must not do is show a blocked home
    // as free to work; then the systems, most actionable first; then the homes
    // in none of them. Membership is NOT this -- a home in two systems belongs
    // to both and the flags above say so. This only picks the colour.
    const BUCKETS = ['optout', 'realscout', 'realgeeks', 'mailchimp', 'none'];
    const bucketOf = (r) => {
      if (r.rs_archived || r.mc_unsubscribed || r.mc_bounced) return 0;
      if (r.has_realscout || r.status === 'uploaded') return 1;
      if (r.has_realgeeks) return 2;
      if (r.has_mailchimp) return 3;
      return 4;
    };
    // Five decimal places is about a metre. A pin is a house, not a doorway,
    // and the sixth decimal costs 31,163 bytes to say nothing.
    const round5 = (v) => Math.round(Number(v) * 1e5) / 1e5;

    // RealScout's own score, which is NOT the seller score: parcel_seller_scores
    // is this site's 0-100 figure from Mailchimp contacts, and this is
    // RealScout's 0-80 on the contacts matched to the home. Both are shown,
    // under their own names. 1,417 homes carry one.
    //
    // Read as its own small list and joined here rather than added to
    // parcel_map_points: that matview has four dependents and a rebuild, and
    // 1,417 rows is one page.
    const rsScore = new Map();
    try {
      // Paged, not limited. PostgREST caps a response at 1,000 rows whatever
      // .limit() asks for, so a single call returned 1,000 of the 1,417 and
      // 417 homes would have quietly shown no score at all -- indistinguishable
      // on screen from a home that has none.
      for (let from = 0; ; from += 1000) {
        const { data: scored, error } = await supabaseAdmin
          .from('parcel_realscout_score').select('apn,realscout_score')
          .order('apn', { ascending: true })
          .range(from, from + 999);
        if (error) throw error;
        for (const r of scored || []) {
          if (r.apn != null && r.realscout_score != null) rsScore.set(r.apn, Number(r.realscout_score));
        }
        if (!scored || scored.length < 1000) break;
      }
    } catch {
      // The map is worth more than one column of it: a missing view costs the
      // score and nothing else.
    }

    // What RealScout has seen these homes' contacts do. Sent as dictionaries
    // keyed by APN rather than as fields on every pin: 1,477 homes have a
    // contact out of 29,902, so six more numbers per point would be 28,425
    // homes carrying nulls.
    const pageAll = async (table, select) => {
      const out = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabaseAdmin.from(table).select(select)
          .order('apn', { ascending: true }).range(from, from + 999);
        if (error) throw error;
        out.push(...(data || []));
        if (!data || data.length < 1000) break;
      }
      return out;
    };

    // How many mailers each home has had, and when it was last touched. 569
    // homes of 29,902, so a dictionary rather than two more fields per pin.
    const mailers = {};
    let campaigns = [];
    try {
      const { data: camps } = await supabaseAdmin.schema('farm')
        .from('campaigns').select('id,name,channel,send_date').order('send_date', { ascending: false });
      campaigns = (camps || []).map((c) => ({ id: c.id, name: c.name, channel: c.channel, send_date: c.send_date }));
      const campIdx = new Map(campaigns.map((c, i) => [c.id, i]));

      const rowsM = await pageAll('parcel_mailers', 'apn,mailer_count,last_mailed');
      for (const r of rowsM) {
        if (r.apn == null) continue;
        const t = r.last_mailed ? Date.parse(r.last_mailed + 'T00:00:00Z') : NaN;
        mailers[r.apn] = [Number(r.mailer_count) || 0,
          Number.isNaN(t) ? null : Math.round(t / 86400000), []];
      }
      // Which mailers each home was on, as indexes into the list above, so the
      // map can filter by one mailer without another request. 1,941 rows.
      const rowsR = await pageAll('parcel_mailer_rows', 'apn,campaign_id,status');
      for (const r of rowsR) {
        if (r.apn == null || r.status !== 'sent') continue;
        const i = campIdx.get(r.campaign_id);
        const slot = mailers[r.apn];
        if (i == null || !slot) continue;
        if (!slot[2].includes(i)) slot[2].push(i);
      }
    } catch {
      // The map is worth more than this column of it.
    }

    const engagement = {};
    const visits = {};
    try {
      const rowsE = await pageAll('parcel_realscout_engagement',
        'apn,opens_30d,opens_60d,opens_90d,clicks_30d,clicks_60d,clicks_90d');
      for (const r of rowsE) {
        if (r.apn == null) continue;
        engagement[r.apn] = [Number(r.opens_30d) || 0, Number(r.opens_60d) || 0,
          Number(r.opens_90d) || 0, Number(r.clicks_30d) || 0, Number(r.clicks_60d) || 0,
          Number(r.clicks_90d) || 0];
      }
      // Visits come one row per visit, because they are dated and the filter
      // takes any number of days. Turned into whole days since 1970 here, the
      // same shape as the off-market date, so the browser compares integers.
      const rowsV = await pageAll('parcel_realscout_visits', 'apn,visit_day');
      for (const r of rowsV) {
        if (r.apn == null || !r.visit_day) continue;
        const t = Date.parse(r.visit_day + 'T00:00:00Z');
        if (Number.isNaN(t)) continue;
        (visits[r.apn] ||= []).push(Math.round(t / 86400000));
      }
      for (const k of Object.keys(visits)) visits[k].sort((a, b) => b - a);
    } catch {
      // The map is worth more than these columns of it.
    }

    const points = [];
    const missing = [];
    const counts = { optout: 0, realscout: 0, realgeeks: 0, mailchimp: 0, none: 0 };
    for (const r of rows) {
      const bucket = bucketOf(r);
      counts[BUCKETS[bucket]] += 1;
      // A home with no coordinates is not dropped quietly: it is counted, and
      // the first thousand are listed by name so they can be opened and fixed.
      if (r.lat == null || r.lng == null) {
        if (missing.length < 1000) {
          missing.push({
            apn: r.apn || null,
            key: r.apn || r.group_key,
            address: r.address || null,
            zip: r.zip || null,
            community: r.community || null,
            status: BUCKETS[bucket],
          });
        }
        continue;
      }
      points.push([
        r.apn || r.group_key,
        round5(r.lat),
        round5(r.lng),
        bucket,
        r.seller_score == null ? null : r.seller_score,
        idxOf(r.community),
        flagsOf(r),
        r.address || '',
        zipOf(r.zip),
        subTypeOf(r.property_sub_type),
        r.living_area == null ? null : Math.round(Number(r.living_area)),
        r.year_built == null ? null : Number(r.year_built),
        r.beds_total == null ? null : Number(r.beds_total),
        r.baths_total == null ? null : Number(r.baths_total),
        r.last_close_price == null ? null : Math.round(Number(r.last_close_price)),
        dayOf(r.last_off_market_date),
        // Zero is a real RealScout score -- 719 of the 1,417 are exactly zero --
        // so a home with no scored contact has to be null here and must never
        // be flattened to 0.
        rsScore.has(r.apn) ? rsScore.get(r.apn) : null,
      ]);
    }

    return NextResponse.json({
      // The order the arrays above are written in, so a reader of the JSON
      // does not have to count commas to work out which field is which.
      fields: ['apn', 'lat', 'lng', 'bucket', 'seller_score', 'community', 'flags', 'address',
        'zip', 'sub_type', 'living_area', 'year_built', 'beds', 'baths', 'close_price',
        'off_market_day', 'realscout_score'],
      buckets: BUCKETS,
      communities,
      zips,
      sub_types: subTypes,
      engagement,
      visits,
      mailers,
      campaigns,
      // The windows RealScout actually gives for opens and clicks. Its API caps
      // window_days at 90, so there is no longer one to offer and none can be
      // worked out from what is stored. Visits are dated and need no list.
      alert_windows: [30, 60, 90],
      daily_history: dailyHistory,
      visits_since: '2025-12-16',
      // Anything the page should own up to rather than answer around. Empty
      // on a good day; a tick that silently finds nothing is the failure this
      // carries.
      warnings: mapWarnings,
      points,
      counts,
      // Said plainly rather than implied by a shorter list of pins.
      total: rows.length,
      plotted: points.length,
      missing,
      missing_count: rows.length - points.length,
      // How old the pins are. The list is rebuilt with the flags after every
      // import; a map that has not been rebuilt since the last upload should
      // say so instead of looking current.
      built_at: builtRow?.built_at || null,
      capped: (count ?? 0) > MAP_CAP ? { cap: MAP_CAP, matched: count } : null,
    });
  }

  if (url.searchParams.get('options') === '1') {
    if (optionsCache.value && Date.now() - optionsCache.at < OPTIONS_TTL) {
      return NextResponse.json(optionsCache.value, { headers: { 'X-Options-Cache': 'hit' } });
    }
    const opts = await filterOptions();
    if (opts.error) {
      return NextResponse.json({ error: opts.error.message, code: opts.error.code }, { status: 500 });
    }
    optionsCache = { at: Date.now(), value: opts };
    return NextResponse.json(opts, { headers: { 'X-Options-Cache': 'miss' } });
  }

  const q = (url.searchParams.get('q') || '').trim();
  const source = url.searchParams.get('source') || 'all';   // all | farm | mls | owned | listed | unlisted
  const sortKey = SORTABLE[url.searchParams.get('sort')] ? url.searchParams.get('sort') : 'address';
  const dirParam = url.searchParams.get('dir');
  const ascending = dirParam === 'asc' ? true : dirParam === 'desc' ? false : SORTABLE[sortKey].asc;
  const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 500);
  const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);

  // ---- the filter bar, same vocabulary as the Off Market search ----
  const address = (url.searchParams.get('address') || '').trim();
  // The two boxes beside the address box on the first filter line.
  const ownerQ = (url.searchParams.get('owner') || '').trim();
  const phoneQ = (url.searchParams.get('phone') || '').trim();
  const community = (url.searchParams.get('community') || '').trim();
  const mappedCommunities = splitCsv(url.searchParams.get('mapped_community'));
  const areas = splitCsv(url.searchParams.get('area'));
  const elementarySchools = splitCsv(url.searchParams.get('elementary_school'));
  const middleSchools = splitCsv(url.searchParams.get('middle_school'));
  const highSchools = splitCsv(url.searchParams.get('high_school'));
  // Zips are typed free-form, so accept commas or whitespace between them.
  const zips = (url.searchParams.get('zip') || '').trim().split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  // ZIPs to leave OUT. Sez asked for this on 22 December: "everything except
  // 92014" is otherwise three ticks and a thing to remember, and the farm only
  // has four ZIPs so the complement is the shorter way to say it. A ZIP named
  // in both boxes is excluded -- the narrower instruction wins, and saying so
  // beats quietly picking one.
  const zipsNot = (url.searchParams.get('zip_not') || '').trim().split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  const statuses = splitCsv(url.searchParams.get('status')).filter((s) => s !== 'all');
  const offFrom = url.searchParams.get('off_from') || '';
  const offTo = url.searchParams.get('off_to') || '';
  // When the home last sold, which is a different question from when it last
  // came off the market: a listing can expire without a sale.
  const soldFrom = url.searchParams.get('sold_from') || '';
  const soldTo = url.searchParams.get('sold_to') || '';
  const priceMin = url.searchParams.get('price_min') || '';
  const priceMax = url.searchParams.get('price_max') || '';
  const sqftMin = url.searchParams.get('sqft_min') || '';
  const sqftMax = url.searchParams.get('sqft_max') || '';
  const beds = url.searchParams.get('beds') || '';
  const baths = url.searchParams.get('baths') || '';
  const builtFrom = url.searchParams.get('built_from') || '';
  const builtTo = url.searchParams.get('built_to') || '';
  const subTypes = splitCsv(url.searchParams.get('sub_type'));
  // Repeated ?tag_in= params rather than one comma-joined value: tags are typed
  // by hand and some of them contain commas.
  const tagIn = url.searchParams.getAll('tag_in').filter(Boolean);
  const filterListIds = splitCsv(url.searchParams.get('filter_list_id'));

  // "Parcels where I already know the owner": ?lead=realscout&lead=realgeeks
  // narrows to parcels a lead has been matched to, ?lead=-realgeeks to the ones
  // no Real Geeks lead points at, and ?lead=none to the ones neither source
  // points at. The match itself is made in lib/leadmatch.js and stored, so this
  // is a lookup rather than a computation.
  //
  // Several sources asked for together widen (either one counts); each
  // exclusion narrows, and they combine -- lead=realscout&lead=-realgeeks is
  // the homes RealScout knows and Real Geeks does not.
  const leadFilter = url.searchParams.getAll('lead').filter(Boolean);
  const wantNoLead = leadFilter.includes('none');

  // The three lists a person can already be on. Mailchimp is NOT in
  // LEAD_SOURCES, because that list drives lib/leadmatch.js, which rebuilds a
  // source by reading a Supabase table -- and Mailchimp has no table to
  // rebuild from. It is an export matched by tools/match_mailchimp.cjs.
  // Adding it there would promise a rebuild that cannot happen.
  //
  // The two blocks sit here rather than among the signals because they are the
  // only picks in this dropdown whose "not" form is the one worth having: the
  // question Sez asks is "who may I still add", not "who did I archive". They
  // read live -- see add_do_not_add_blocks.sql.
  const PRESENCE_COLUMNS = {
    realscout: 'has_realscout',
    realgeeks: 'has_realgeeks',
    mailchimp: 'has_mailchimp',
    rs_archived: 'rs_archived',
    mc_unsubscribed: 'mc_unsubscribed',
    mc_bounced: 'mc_bounced',
  };
  const presenceNames = Object.keys(PRESENCE_COLUMNS);
  const leadSources = leadFilter.filter((v) => presenceNames.includes(v));
  const leadExcluded = leadFilter
    .filter((v) => v.startsWith('-') && presenceNames.includes(v.slice(1)))
    .map((v) => v.slice(1));

  // The derived signals. Nothing in this dropdown widens anything any more --
  // see the AND note where the filters are applied -- so these are no
  // different from the lists above; they are only kept apart because a signal
  // has no "not" form to contradict.
  const SIGNAL_COLUMNS = {
    failed_listing: 'failed_to_sell',
    value_interest: 'has_value_interest',
    // Opened at least one email. A signal and not a list, even though it comes
    // from Mailchimp: it narrows "In Mailchimp" rather than standing beside
    // it, and an opener is always a member.
    mailchimp_open: 'has_mailchimp_open',
    // Still subscribed, as against unsubscribed or cleaned. Also a narrowing
    // of membership -- "In Mailchimp" counts all three statuses, because
    // having been on the list is a fact about the household either way, and
    // this is how you ask for the ones you may still write to.
    mailchimp_subscribed: 'has_mailchimp_subscribed',
    // The same question on the other side: a Real Geeks lead who has not
    // opted out, whose address has not bounced, and who has an address at
    // all. Sales status is deliberately NOT part of it -- see
    // add_parcel_flags.sql.
    realgeeks_subscribed: 'has_realgeeks_subscribed',
  };
  // "Sold, still on Mailchimp" is answered from a view, not a column, so it
  // is not in SIGNAL_COLUMNS; it narrows by APN further down.
  const wantSoldStill = leadFilter.includes('sold_still_mc');
  // With "Opened a Mailchimp email" ticked beside it, the question becomes
  // whether the SELLER opened, which is a different set (214) from the homes
  // where anyone opened (232). The APN set answers it exactly, so the
  // has_mailchimp_open column must NOT also be applied -- it would be asking
  // the looser question again and quietly widening the answer.
  const wantSellerOpened = wantSoldStill && leadFilter.includes('mailchimp_open');
  const signalFilter = [...new Set(
    url.searchParams.getAll('lead')
      .filter((v) => SIGNAL_COLUMNS[v])
      .filter((v) => !(wantSellerOpened && v === 'mailchimp_open')),
  )];

  // "Whose owner I can actually reach": ?contact=phone&contact=email. ANDed,
  // not ORed -- asking for both means a parcel where you have both, which is
  // the list a campaign that calls and emails is built from. Each one is a
  // column on the view, filled from the homeowner database.
  const CONTACT_COLUMNS = {
    owner: 'has_owner',
    phone: 'has_phone',
    email: 'has_email',
    callable: 'has_callable_phone',
    'no-owner': 'has_owner',
    'no-phone': 'has_phone',
    'no-email': 'has_email',
    // What NeverBounce said about the addresses on this home. Three separate
    // facts rather than one state, because two owners can hold one good
    // address and one dead one -- see email_verified_parcels.
    'verified-email': 'has_verified_email',
    'invalid-email': 'has_invalid_email',
    'doubtful-email': 'has_doubtful_email',
    'no-verified-email': 'has_verified_email',
    // Did PropStream resolve a person behind the home. A first name is the
    // test: a lone last name is nearly always the trust, cut at 30 characters.
    'owner-1': 'owner_1_is_person',
    'owner-2': 'owner_2_is_person',
    'named-person': 'has_named_person',
    'no-named-person': 'has_named_person',
  };
  const contactFilter = [...new Set(url.searchParams.getAll('contact').filter((v) => CONTACT_COLUMNS[v]))];

  // What NeverBounce said, as a multi-select: ?nb=valid&nb=catchall.
  //
  // ORed, not ANDed like the contact flags. Sez picks the verdicts he is
  // willing to work with, and a home qualifies if ANY address on it came back
  // one of them. ANDing would have meant "a home holding one of each", which
  // nobody wants.
  const NB_COLUMNS = {
    valid: 'has_verified_email',
    invalid: 'has_invalid_email',
    catchall: 'has_catchall_email',
    unknown: 'has_unknown_email',
    disposable: 'has_disposable_email',
    unchecked: 'has_unchecked_email',
  };
  const nbFilter = [...new Set(url.searchParams.getAll('nb').filter((v) => NB_COLUMNS[v]))];
  const nbOr = nbFilter.map((v) => NB_COLUMNS[v] + '.eq.true').join(',');

  // "What sort of email address is on file": ?email=gmail&email=aol. ORed, not
  // ANDed like the contact flags above -- these are alternatives, and nobody
  // wants the parcels that have a Gmail AND an AOL address on the same home.
  // Postgres answers it with array overlap in one operator.
  //
  // 'personal' is the whole consumer-provider set in one pick, so "a personal
  // address of any kind" does not mean remembering to tick twelve boxes. It is
  // expanded here rather than stored, so adding a provider to
  // public.email_domain_styles widens it without touching this file.
  const EMAIL_STYLES = [
    'gmail', 'yahoo', 'hotmail', 'aol', 'microsoft', 'apple',
    'comcast', 'att', 'spectrum', 'cox', 'verizon', 'other_personal',
  ];
  // Owner occupied / not. Three states, because "nobody on file" is not the
  // same answer as "the owner lives here": 16,752 of the 31,911 parcels have no
  // owner record at all, and calling those owner occupied would be a claim
  // about 16,752 homes that nothing in the data supports.
  const occupancyAsked = url.searchParams.get('occupancy') || '';
  const occupancy = ['owner', 'absentee', 'unknown'].includes(occupancyAsked) ? occupancyAsked : '';

  const emailAsked = [...new Set(url.searchParams.getAll('email').filter(Boolean))];
  const emailFilter = [...new Set(emailAsked.flatMap((v) => (
    v === 'personal' ? EMAIL_STYLES
      : (EMAIL_STYLES.includes(v) || v === 'company' || v === 'edu') ? [v]
      : []
  )))];

  // The seller score: ?score_min= and ?score_max= are an inclusive band, and
  // ?score=none asks for the parcels nobody has scored. A band and "no score"
  // are different questions -- a score of 0 is a judgement, no score is the
  // absence of one -- so "none" wins and the bounds are ignored with it.
  //
  // Read as numbers here rather than passed through as text: 'score_min=abc'
  // would otherwise reach PostgREST as a comparison against a non-number and
  // come back as a 400 the screen has no better word for than "Request
  // failed". Anything that is not a number is simply no bound.
  const wantNoScore = url.searchParams.get('score') === 'none';
  const scoreNum = (v) => {
    const n = Number(v);
    return v !== null && v !== '' && Number.isFinite(n) ? Math.round(n) : null;
  };
  const scoreMin = wantNoScore ? null : scoreNum(url.searchParams.get('score_min'));
  const scoreMax = wantNoScore ? null : scoreNum(url.searchParams.get('score_max'));

  const warnings = [];

  // "Within any of these lists" resolves to a union of group_keys up front, so
  // the parcel query can just .in() against them.
  let listGroupKeys = null;
  if (filterListIds.length) {
    const { data: items, error } = await supabaseAdmin
      .from('mls_list_items').select('group_key').in('list_id', filterListIds).limit(20000);
    if (error) warnings.push('List filter ignored: ' + error.message);
    else {
      listGroupKeys = [...new Set((items || []).map((i) => i.group_key))];
      if (listGroupKeys.length === 0) {
        return NextResponse.json({
          rows: [], matched: 0, totals: {}, zips: ZIPS,
          sort: sortKey, dir: ascending ? 'asc' : 'desc',
          sortable: Object.keys(SORTABLE), warnings,
        });
      }
    }
  }

  // ---- who, as well as where ----
  //
  // The search box takes a name or a phone number as readily as an address,
  // and both have to become a list of APNs before the parcel query can ask
  // for those homes. Resolved once, here, rather than inside the builder
  // below: `build` runs three times for one request -- the count, the page
  // and the mailing export each call it -- and this lookup should run once.
  let personApns = [];
  if (q) {
    const found = await findParcelsByPerson(supabaseAdmin, q);
    personApns = found.apns;
    if (found.warning && !warnings.includes(found.warning)) warnings.push(found.warning);
  }

  // The owner-name and phone boxes on the first filter line. They are not the
  // search box: the search box takes one string and asks "is this an address,
  // a name or a number", so its answer is ORed with the address match. A box
  // of its own is one more condition the home must meet, so these narrow.
  //
  // null means the box is empty and filters nothing. An empty ARRAY means it
  // was filled in and matched no home, which has to return no rows rather than
  // every row -- the difference a `.length` test would lose.
  // RealScout engagement, resolved to a set of APNs the same way the owner and
  // phone boxes are. A set is small -- 1,477 homes have a RealScout contact at
  // all, 670 opened something in 90 days -- and measured against this view WITH
  // its ZIP filter, which is how the route always queries it, a set of 670 came
  // back in 1.1 s, faster than the unfiltered page.
  const num = (v) => { const n = Number(v); return v === '' || v == null || Number.isNaN(n) ? null : n; };
  const opensMin = num(url.searchParams.get('rs_opens_min'));
  const clicksMin = num(url.searchParams.get('rs_clicks_min'));
  const visitsMin = num(url.searchParams.get('rs_visits_min'));
  // Sez can now type any number of days for opens and clicks. Only three
  // snapshots of RealScout's totals are stored -- 30, 60 and 90 -- so a typed
  // number is answered by the nearest of them, a tie going to the longer.
  // This used to fall back to 90 for anything unrecognised, which meant a
  // typed 31 would quietly have been answered over 90 days. The page says
  // which window actually answered; both sides must pick the same one or the
  // table would disagree with the map on the same question.
  const winCol = (p, fallback) => {
    const raw = String(url.searchParams.get(p) || '');
    if (['30', '60', '90'].includes(raw)) return raw;
    const n = Math.round(Number(raw));
    if (!Number.isFinite(n) || n <= 0) return fallback;
    let best = 30;
    for (const w of [30, 60, 90]) if (Math.abs(w - n) <= Math.abs(best - n)) best = w;
    return String(best);
  };
  let engagementApns = null;

  if (opensMin != null || clicksMin != null) {
    const oCol = 'opens_' + winCol('rs_opens_win', '90') + 'd';
    const cCol = 'clicks_' + winCol('rs_clicks_win', '90') + 'd';
    try {
      let q = supabaseAdmin.from('parcel_realscout_engagement').select('apn');
      if (opensMin != null) q = q.gte(oCol, opensMin);
      if (clicksMin != null) q = q.gte(cCol, clicksMin);
      const { data, error } = await q.limit(5000);
      if (error) throw error;
      engagementApns = (data || []).map((r) => r.apn).filter(Boolean);
    } catch {
      warnings.push('Could not read the RealScout opens and clicks, so that filter was not applied.');
    }
  }

  if (visitsMin != null) {
    const daysRaw = num(url.searchParams.get('rs_visits_days'));
    const days = daysRaw == null || daysRaw < 1 ? 90 : Math.min(3650, Math.round(daysRaw));
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    try {
      const counts = new Map();
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabaseAdmin.from('parcel_realscout_visits')
          .select('apn').gte('visit_day', since).range(from, from + 999);
        if (error) throw error;
        for (const r of data || []) if (r.apn) counts.set(r.apn, (counts.get(r.apn) || 0) + 1);
        if (!data || data.length < 1000) break;
      }
      const hit = [...counts.entries()].filter(([, n]) => n >= visitsMin).map(([a]) => a);
      // ANDed with the opens and clicks set, not added to it: asking for both
      // means a home that did both.
      engagementApns = engagementApns == null ? hit : engagementApns.filter((a) => hit.includes(a));
    } catch {
      warnings.push('Could not read the RealScout visits, so that filter was not applied.');
    }
  }

  // Sold and still subscribed, from the same view the map reads, so the two
  // screens cannot drift apart on who counts.
  let soldStillApns = null;
  if (wantSoldStill) {
    try {
      let q = supabaseAdmin.from('parcel_sold_still_mailchimp').select('apn');
      if (wantSellerOpened) q = q.eq('past_owner_opened', true);
      const { data, error } = await q.limit(5000);
      if (error) throw error;
      soldStillApns = (data || []).map((r) => r.apn).filter(Boolean);
    } catch {
      warnings.push('Could not read who sold and is still on Mailchimp, so that filter was not applied.');
    }
  }

  // Mailers. A count range has to cope with nought, and nought is the common
  // case: 29,333 homes have never been mailed and so are absent from
  // parcel_mailers altogether. Expressed as two set tests rather than one:
  // "at least N" is the homes with a count of N or more, and "at most N" is
  // every home EXCEPT those with more than N -- which lets the never-mailed
  // through without a special case, because they are in no set at all.
  let mailInApns = null;
  let mailOutApns = null;
  const mailMin = num(url.searchParams.get('mail_min'));
  const mailMax = num(url.searchParams.get('mail_max'));
  const mailCampaign = url.searchParams.get('mail_campaign') || '';
  const mailedFrom = url.searchParams.get('mailed_from') || '';
  const mailedTo = url.searchParams.get('mailed_to') || '';
  const addMailIn = (list) => {
    mailInApns = mailInApns == null ? list : mailInApns.filter((a) => list.includes(a));
  };

  if (mailMin != null || mailMax != null || mailedFrom || mailedTo) {
    try {
      if (mailMin != null && mailMin >= 1) {
        const { data, error } = await supabaseAdmin.from('parcel_mailers')
          .select('apn').gte('mailer_count', mailMin).limit(5000);
        if (error) throw error;
        addMailIn((data || []).map((r) => r.apn).filter(Boolean));
      }
      if (mailMax != null) {
        const { data, error } = await supabaseAdmin.from('parcel_mailers')
          .select('apn').gt('mailer_count', mailMax).limit(5000);
        if (error) throw error;
        mailOutApns = (data || []).map((r) => r.apn).filter(Boolean);
      }
      if (mailedFrom || mailedTo) {
        let q = supabaseAdmin.from('parcel_mailers').select('apn');
        if (mailedFrom) q = q.gte('last_mailed', mailedFrom);
        if (mailedTo) q = q.lte('last_mailed', mailedTo);
        const { data, error } = await q.limit(5000);
        if (error) throw error;
        addMailIn((data || []).map((r) => r.apn).filter(Boolean));
      }
    } catch {
      warnings.push('Could not read the mailer history, so those filters were not applied.');
    }
  }

  if (mailCampaign) {
    try {
      const { data, error } = await supabaseAdmin.from('parcel_mailer_rows')
        .select('apn').eq('campaign_id', mailCampaign).eq('status', 'sent').limit(5000);
      if (error) throw error;
      addMailIn([...new Set((data || []).map((r) => r.apn).filter(Boolean))]);
    } catch {
      warnings.push('Could not read that mailer, so the filter was not applied.');
    }
  }

  let ownerApns = null;
  let phoneApns = null;
  for (const [term, kind] of [[ownerQ, 'name'], [phoneQ, 'phone']]) {
    if (!term) continue;
    const found = await findParcelsByPerson(supabaseAdmin, term, { only: kind });
    if (found.warning && !warnings.includes(found.warning)) warnings.push(found.warning);
    // A capped lookup returns NO apns, because the ones it holds are a
    // fragment of the match and filtering by them would be a wrong answer
    // wearing a precise face. Leaving the filter unapplied is the honest
    // reading: every home, and a line saying the term is too broad. Treating
    // the empty list as "matched nothing" would answer a typed area code with
    // "no homes match", which is the opposite of the truth.
    if (found.capped) {
      warnings.push(kind === 'name'
        ? `"${term}" is on too many homes to filter by, so the owner name was not applied. Type more of the name.`
        : `"${term}" is on too many homes to filter by, so the phone number was not applied. Type more digits.`);
      continue;
    }
    if (kind === 'name') ownerApns = found.apns; else phoneApns = found.apns;
  }

  // ---- the parcel page, filtered and counted by the database ----
  //
  // withScore says whether the view in front of us carries the seller score.
  // It is a separate flag from withMap because the two can fail apart: the
  // mapped view can exist and still predate add_parcel_seller_scores.sql.
  const build = (table, withMap, fields, withScore = withMap) => {
    let sel = supabaseAdmin
      .from(table)
      .select(
        fields || (withMap
          ? MAPPED_FIELDS + (withScore ? SCORE_FIELDS + SIGNAL_FIELDS + EMAIL_FIELDS + BLOCK_FIELDS : '')
          : PARCEL_FIELDS),
        { count: 'exact' },
      )
      .or(zipFilter);

    // The community and area filters read the map, the same column the table
    // shows. Before add_mls_parcels_mapped_view.sql has been run there is no
    // map column to filter on, and these are skipped with a warning rather
    // than silently falling back to the MLS's own community text.
    if (withMap) {
      if (mappedCommunities.length) sel = sel.in('map_community', mappedCommunities);
      if (areas.length) sel = sel.in('map_area', areas);
    }

    // A typed ZIP narrows within the farm rather than reaching outside it: this
    // .or() is ANDed with the one above. Matched with like+* for the same
    // reason — postal codes arrive carrying +4 suffixes.
    if (zips.length) sel = sel.or(zips.map((z) => `postal_code.like.${escLike(z)}*`).join(','));
    // One not.like per ZIP, which PostgREST ANDs together: "not 92130 and not
    // 92067". Applied in the database beside the rest, so the count, the rows,
    // the pager and both exports all describe the same set.
    for (const z of zipsNot) sel = sel.not('postal_code', 'like', `${escLike(z)}*`);

    if (address) sel = sel.ilike('address', `%${escLike(address)}%`);
    if (community) {
      sel = sel.or([
        `subdivision.ilike.%${escLike(community)}%`,
        `neighborhood.ilike.%${escLike(community)}%`,
        `community_name.ilike.%${escLike(community)}%`,
      ].join(','));
    }
    if (elementarySchools.length) sel = sel.in('elementary_school', elementarySchools);
    if (middleSchools.length) sel = sel.in('middle_school', middleSchools);
    if (highSchools.length) sel = sel.in('high_school', highSchools);

    // "Never listed" is a null status, not a value, so it can't go in the same
    // .in() as the others; asked for together they have to be one or-group.
    if (statuses.length) {
      const wantsNone = statuses.includes('none');
      const named = statuses.filter((s) => s !== 'none').map(escLike);
      if (wantsNone && named.length) sel = sel.or(`last_status.is.null,last_status.in.(${named.join(',')})`);
      else if (wantsNone) sel = sel.is('last_status', null);
      else if (named.length) sel = sel.in('last_status', named);
    }

    // ANDed, unlike the search box: see where these are resolved above.
    if (ownerApns) sel = sel.in(withMap ? 'resolved_apn' : 'apn_normalized', ownerApns);
    if (phoneApns) sel = sel.in(withMap ? 'resolved_apn' : 'apn_normalized', phoneApns);
    // An empty set here is a real answer -- no home met the minimum -- unlike a
    // capped person lookup, which returns nothing because it gave up.
    if (engagementApns) sel = sel.in(withMap ? 'resolved_apn' : 'apn_normalized', engagementApns);
    if (soldStillApns) sel = sel.in(withMap ? 'resolved_apn' : 'apn_normalized', soldStillApns);
    if (mailInApns) sel = sel.in(withMap ? 'resolved_apn' : 'apn_normalized', mailInApns);
    // "At most N mailers" as an exclusion, so a home that has had none -- and
    // is therefore in no mailer row at all -- still counts as nought.
    if (mailOutApns && mailOutApns.length) {
      sel = sel.not(withMap ? 'resolved_apn' : 'apn_normalized', 'in',
        '(' + mailOutApns.join(',') + ')');
    }

    // Listed and sold: a close date on record. Its own branch rather than a
    // SIGNAL_COLUMN, because there is no boolean column for it.
    if (url.searchParams.getAll('lead').includes('sold')) {
      sel = sel.not('last_close_date', 'is', null);
    }

    if (offFrom) sel = sel.gte('last_off_market_date', offFrom);
    if (offTo) sel = sel.lte('last_off_market_date', offTo);
    if (soldFrom) sel = sel.gte('last_close_date', soldFrom);
    if (soldTo) sel = sel.lte('last_close_date', soldTo);
    // Price filters run against the last recorded SALE price — the price this
    // table shows. A parcel that has never sold has none, so a price floor
    // excludes it, which is the honest answer rather than a zero.
    if (priceMin) sel = sel.gte('last_close_price', Number(priceMin));
    if (priceMax) sel = sel.lte('last_close_price', Number(priceMax));
    if (sqftMin) sel = sel.gte('living_area', Number(sqftMin));
    if (sqftMax) sel = sel.lte('living_area', Number(sqftMax));
    if (beds) sel = sel.gte('beds_total', Number(beds));
    if (baths) sel = sel.gte('baths_total', Number(baths));
    if (builtFrom) sel = sel.gte('year_built', Number(builtFrom));
    if (builtTo) sel = sel.lte('year_built', Number(builtTo));
    if (subTypes.length) sel = sel.in('property_sub_type', subTypes);
    if (tagIn.length) sel = sel.in('tag', tagIn);
    if (listGroupKeys) sel = sel.in('group_key', listGroupKeys);

    // Listed as against never listed. Done in the database rather than over
    // the fetched page, so the matched count is the real one.
    if (withMap && source === 'listed') sel = sel.eq('parcel_source', 'mls');
    if (withMap && source === 'unlisted') sel = sel.eq('parcel_source', 'county');
    // "In homeowner database" / "Has owner on file" / "MLS only" used to be
    // applied to the hundred rows already fetched, which filtered the page but
    // left the match count describing the rows the filter had not been applied
    // to. They are columns now, so the database answers all four questions at
    // once: which rows, how many, in what order, on which page.
    if (withMap && source === 'farm') sel = sel.eq('in_homeowner_db', true);
    if (withMap && source === 'owned') sel = sel.eq('has_owner', true);
    if (withMap && source === 'mls') sel = sel.eq('in_homeowner_db', false);

    // Whether a lead points at this parcel is a column on the view, so the
    // database filters and counts it like any other. It was briefly a list of
    // matched APNs sent in the URL, which failed the moment there were more
    // than about a thousand of them.
    if (withMap) {
      // "No lead at all" still means what it has always meant: no RealScout
      // contact and no Real Geeks lead. Mailchimp is deliberately left out of
      // it even though it now sits in the same dropdown -- widening this
      // would quietly change the answer for a filter that is used to pick
      // homes nobody has been contacted about, and a list built last week
      // would stop matching. "Not in Mailchimp" is there to add by hand.
      // Mailchimp and the two signals arrived with the seller score and go
      // missing with it, so on a view that predates them they are dropped
      // rather than asked for -- a filter on a column that is not there fails
      // the whole search, which is a blank page instead of a wrong one.
      const LATE = ['mailchimp', 'rs_archived', 'mc_unsubscribed', 'mc_bounced'];
      const sources = withScore ? leadSources : leadSources.filter((v) => !LATE.includes(v));
      const excluded = withScore ? leadExcluded : leadExcluded.filter((v) => !LATE.includes(v));
      const signals = withScore ? signalFilter : [];
      if (!withScore && (sources.length !== leadSources.length
          || excluded.length !== leadExcluded.length || signalFilter.length)) {
        const msg = 'In Mailchimp, "opened a Mailchimp email", "listing that didn\'t sell" and "home value interest" need add_parcel_mailchimp.sql, add_mailchimp_openers.sql and then add_mls_parcels_mapped_view.sql to be run — they add the columns that answer them. Until then those picks are ignored.';
        if (!warnings.includes(msg)) warnings.push(msg);
      }
      // Any of the chosen styles present on the parcel. overlaps() is
      // PostgREST's array-overlap operator, so the OR happens in the database
      // alongside the count and the paging, not over the fetched page.
      if (withScore) {
        if (emailFilter.length) sel = sel.overlaps('email_kinds', emailFilter);
        // ANDs with everything else, like every other filter here. Asked for
        // the owner-occupied half, a parcel with no owner on file is NOT
        // included: it is not a home we know to be owner occupied.
        if (occupancy === 'owner')    sel = sel.eq('owner_lives_elsewhere', false);
        if (occupancy === 'absentee') sel = sel.eq('owner_lives_elsewhere', true);
        if (occupancy === 'unknown')  sel = sel.is('owner_lives_elsewhere', null);
      } else if (emailFilter.length) {
        const msg = 'The email address filter needs add_email_domain_styles.sql and then add_mls_parcels_mapped_view.sql to be run — they add the column that answers it. Until then it is ignored, and these results are NOT filtered by email.';
        if (!warnings.includes(msg)) warnings.push(msg);
      }
      if (!withScore && occupancy) {
        const msg = 'The owner-occupied filter needs add_parcel_flags.sql and then add_mls_parcels_mapped_view.sql to be run — they add the column that answers it. Until then it is ignored, and these results are NOT filtered by occupancy.';
        if (!warnings.includes(msg)) warnings.push(msg);
      }

      // Every pick is its own AND. Tick a RealScout contact and In Mailchimp
      // and you get the homes that are both, not either -- Sez asked for this
      // on 21 December, and it is the reading that makes the dropdown worth
      // combining at all: "either" is a question with 5,379 answers, "both" is
      // a list you can work.
      //
      // "No lead at all" is now just shorthand for the two exclusions
      // together, and combines with the rest like anything else: with In
      // Mailchimp it is "on the list, and neither CRM has them".
      if (wantNoLead) sel = sel.eq('has_realscout', false).eq('has_realgeeks', false);
      for (const v of sources) sel = sel.eq(PRESENCE_COLUMNS[v], true);
      for (const v of new Set(excluded)) sel = sel.eq(PRESENCE_COLUMNS[v], false);
      for (const c of contactFilter) sel = sel.eq(CONTACT_COLUMNS[c], !c.startsWith('no-'));
      if (nbOr) sel = sel.or(nbOr);
      for (const g of signals) sel = sel.eq(SIGNAL_COLUMNS[g], true);
    } else if (leadSources.length || leadExcluded.length || wantNoLead || contactFilter.length
               || nbFilter.length || signalFilter.length) {
      warnings.push('The lead filter needs add_mls_parcels_mapped_view.sql to be run again — it adds the column that answers it.');
    }

    // The seller score, filtered by the database like every other column, so
    // the match count, the pager and the mailing list all describe the same
    // set of homes.
    if (withScore) {
      // `is null` rather than a 0, because they are not the same thing: 7
      // parcels in the farm scored under 10, and 28,528 have never been
      // scored at all. A band must not sweep the second group in.
      if (wantNoScore) sel = sel.is('seller_score', null);
      else {
        if (scoreMin !== null) sel = sel.gte('seller_score', scoreMin);
        if (scoreMax !== null) sel = sel.lte('seller_score', scoreMax);
      }
    } else if (wantNoScore || scoreMin !== null || scoreMax !== null) {
      // Said once, however many times this builder runs. The mailing export
      // calls it once per thousand parcels, and fifty copies of one sentence
      // is a header the browser refuses rather than a warning anyone reads.
      const msg = 'The seller score filter needs add_parcel_seller_scores.sql to be run in the Supabase SQL editor — it adds the column that answers it. Until then it is ignored, and these results are NOT filtered by score.';
      if (!warnings.includes(msg)) warnings.push(msg);
    }

    if (q) {
      const digits = q.replace(/\D/g, '');
      const terms = [
        `address.ilike.*${escLike(q)}*`,
        `community_name.ilike.*${escLike(q)}*`,
        `subdivision.ilike.*${escLike(q)}*`,
        `postal_code.like.${escLike(q)}*`,
      ];
      // The map's names are searchable alongside the MLS's own: the rule is
      // that MLS text is never shown as the community, not that it can't be
      // searched for.
      if (withMap) {
        terms.push(`map_community.ilike.*${escLike(q)}*`);
        terms.push(`map_area.ilike.*${escLike(q)}*`);
      }
      if (digits.length >= 3) {
        terms.push(`${withMap ? 'resolved_apn' : 'apn_normalized'}.like.*${digits}*`);
      }
      // The homes an owner name, a contact name or a phone number matched,
      // resolved above. One more alternative in the same OR, so a typed
      // string finds the home whether it is the address, the APN, the
      // community, the zip, the person or the number -- and so every other
      // filter on the bar still narrows the result.
      if (personApns.length) {
        terms.push(`${withMap ? 'resolved_apn' : 'apn_normalized'}.in.(${personApns.join(',')})`);
      }
      sel = sel.or(terms.join(','));
    }
    let sortCol = SORTABLE[sortKey].col;
    // Nothing to sort by until the view exists.
    if (!withMap && sortCol.startsWith('map_')) sortCol = 'address';
    // Same for the score: sorting by a column this view has not got would
    // fail the whole query, and a list in the wrong order beats no list.
    if (!withScore && sortCol === 'seller_score') sortCol = 'address';
    // Sorting by APN should put a recovered APN where it belongs, not with the
    // blanks at the end.
    if (withMap && sortCol === 'apn_normalized') sortCol = 'resolved_apn';
    sel = sel.order(sortCol, { ascending, nullsFirst: false });
    // Ties need a stable tiebreaker or paging repeats and skips rows: sorting
    // by beds puts thousands of 4-bed homes in an order the database is free to
    // change between one page request and the next.
    if (sortCol !== 'group_key') sel = sel.order('group_key', { ascending: true });
    return sel;
  };

  // ---- the mailing list, for every parcel the filters match ----
  //
  // Not the page: a mail drop is the whole search or it is nothing. The
  // filters are the same ones the table is looking at, so what comes out of
  // here is exactly what is on screen, 15,000 rows of it if that is what is
  // selected.
  if (url.searchParams.get('export') === 'mailing') {
    // A hand-picked set beats the filters when the screen sends one: the
    // ticked rows are what "these" means, and a tick survives paging, so the
    // set can be wider than anything one query would return.
    const picked = (url.searchParams.get('apn_in') || '')
      .split(',').map((v) => v.trim()).filter(Boolean);
    // Ticked on by default; ?keep_blocked=1 is the deliberate override.
    const keepBlocked = url.searchParams.get('keep_blocked') === '1';
    return mailingExport(build, warnings, picked.length ? picked : null, keepBlocked);
  }

  // The headline counts don't depend on which page is being looked at, so they
  // are started here and collected at the end. Run one after another they cost
  // more than the table itself: 2,867 ms for the four queries in sequence
  // against 1,379 ms overlapped, measured four times over.
  //
  // Counted off the stored parcel list rather than public.mls_parcels: that
  // view re-derives every parcel's latest listing with window functions over
  // the whole listings table, and running it twice more alongside the search
  // itself is how an ordinary search reached the 8-second limit. The stored
  // list answers the same question from one table.
  const totalsPromise = Promise.all([
    supabaseAdmin.from('mls_parcel_universe').select('group_key', { count: 'exact', head: true })
      .eq('parcel_source', 'mls').or(zipFilter),
    supabaseAdmin.from('mls_parcel_universe').select('group_key', { count: 'exact', head: true })
      .eq('parcel_source', 'mls').or(zipFilter).not('apn_normalized', 'is', null),
    farmDb().from('properties').select('apn', { count: 'exact', head: true }),
  ]).catch(() => null);

  let parcels = [];
  let matched = 0;
  let usedMap = true;
  let usedScore = true;
  {
    let { data, count, error } = await build('mls_parcels_mapped', true).range(offset, offset + limit - 1);

    // A view that predates add_parcel_seller_scores.sql has every other column
    // this page needs and only wants the score dropped. Tried first, because
    // falling straight through to the unjoined list would throw away Community
    // and Area as well for the sake of one missing column.
    if (error && error.code === '42703') {
      usedScore = false;
      warnings.push('Seller score is not joined yet: run add_parcel_seller_scores.sql in the Supabase SQL editor. Until then the column is blank and cannot be filtered or sorted.');
      ({ data, count, error } = await build('mls_parcels_mapped', true, null, false)
        .range(offset, offset + limit - 1));
    }

    // The joined view may not exist yet. Fall back to the plain parcel view so
    // the page still works, and say plainly what is missing — but never fill
    // the community in from MLS text to cover the gap.
    if (error && (error.code === '42P01' || error.code === 'PGRST205' || error.code === '42703')) {
      usedMap = false;
      usedScore = false;
      warnings.push('Community and Area are not joined yet: run add_mls_parcels_mapped_view.sql in the Supabase SQL editor. Until then they cannot be sorted or filtered.');
      ({ data, count, error } = await build('mls_parcels', false).range(offset, offset + limit - 1));
    }
    if (error) {
      // Tell these two apart by Postgres' own code, not by the message text:
      // "permission denied for view mls_parcels" also mentions the view, so
      // matching on the name reports a granted-but-blocked view as missing.
      //   42P01  the view does not exist       -> create it
      //   42501  it exists but is not granted  -> grant it
      const fix = {
        '42P01': 'The mls_parcels view does not exist yet. Run add_mls_parcels_view.sql in the Supabase SQL editor.',
        '42501': 'The mls_parcels view exists but the server cannot read it. Run: grant select on public.mls_parcels to service_role;',
      }[error.code];
      return NextResponse.json(
        { error: fix || error.message, code: error.code },
        { status: fix ? 503 : 500 },
      );
    }
    parcels = data || [];
    matched = count ?? 0;
  }

  // ---- the community and area for just the parcels on this page ----
  const apns = parcels.map((p) => apnKey(p.resolved_apn ?? p.apn_normalized)).filter(Boolean);
  let mapByApn = new Map();
  if (apns.length && !usedMap) {
    const { data, error } = await supabaseAdmin
      .from('parcel_communities').select('apn,community,area').in('apn', apns);
    if (error) {
      warnings.push(error.code === '42P01' || error.code === 'PGRST205'
        ? 'Communities are not tagged yet: run add_parcel_communities.sql, then tools/match_parcel_communities.cjs. Until then the Community and Area columns are blank — they are never filled from MLS text.'
        : 'Community lookup unavailable: ' + error.message);
    } else {
      mapByApn = new Map((data || []).map((r) => [apnKey(r.apn), r]));
    }
  }

  // ---- owners for just the parcels on this page ----
  let mailByApn = new Map();
  let farmByApn = new Map();
  if (apns.length) {
    try {
      const db = farmDb();
      const [{ data: mail, error: e1 }, { data: props, error: e2 }] = await Promise.all([
        db.from('v_mail_recipients')
          .select('apn,owner_names,mail_address_line,mail_city,mail_state,mail_zip,owner_lives_elsewhere')
          .in('apn', apns),
        db.from('properties')
          .select('apn,address_line,unit,city,zip,area,community,property_type,last_sale_date,last_sale_price')
          .in('apn', apns),
      ]);
      if (e1) throw new Error(e1.message);
      if (e2) throw new Error(e2.message);
      mailByApn = new Map((mail || []).map((m) => [apnKey(m.apn), m]));
      farmByApn = new Map((props || []).map((p) => [apnKey(p.apn), p]));
    } catch (e) {
      // The MLS side still has something to show if the farm schema is down.
      warnings.push('Homeowner details unavailable: ' + e.message);
    }
  }

  const rows = parcels.map((m) => {
    const apn = apnKey(m.resolved_apn ?? m.apn_normalized);
    const f = (apn && farmByApn.get(apn)) || null;
    const mail = (apn && mailByApn.get(apn)) || {};
    // The view answers with null for both "outside every polygon" and "never
    // tested"; map_tested is what tells the two apart, and the two want
    // different words on screen.
    const mapped = usedMap
      ? { community: m.map_community, area: m.map_area, tested: m.map_tested === true }
      : ((apn && mapByApn.get(apn)) || {});
    return {
      key: apn || m.group_key,
      apn: apn || null,
      address: f ? [f.address_line, f.unit].filter(Boolean).join(' ') : m.address,
      city: f?.city || null,
      zip: f?.zip || m.postal_code,
      // From the map, or nothing. No fallback to MLS text: that is the whole
      // point of the community rule at the top of this file.
      community: mapped.community || null,
      area: mapped.area || null,
      // Tested against the map and outside every polygon, as against never
      // tested. In the fallback path '' carries the same meaning.
      community_unmapped: usedMap
        ? (mapped.tested && !mapped.community)
        : mapped.community === '',
      // Kept for the back end and for searching, never displayed as the
      // community: these are the MLS's own words, not the map's.
      mls_community: m.community_name || null,
      mls_subdivision: m.subdivision || null,
      mls_neighborhood: m.neighborhood || null,
      property_type: f?.property_type || m.property_sub_type,
      beds: m.beds_total,
      baths: m.baths_total,
      living_sqft: m.living_area,
      lot_sqft: m.lot_size_sqft,
      year_built: m.year_built,
      last_sale_date: f?.last_sale_date || m.last_close_date,
      last_sale_price: f?.last_sale_price ?? m.last_close_price,
      has_realscout: m.has_realscout === true,
      has_realgeeks: m.has_realgeeks === true,
      // Shown as a badge on the row, so a home Sez must not add back is
      // visible while he is reading the list rather than only after the
      // export has quietly left it out.
      rs_archived: m.rs_archived === true,
      mc_unsubscribed: m.mc_unsubscribed === true,
      mc_bounced: m.mc_bounced === true,
      has_verified_email: m.has_verified_email === true,
      has_invalid_email: m.has_invalid_email === true,
      has_doubtful_email: m.has_doubtful_email === true,
      has_phone: m.has_phone === true,
      has_email: m.has_email === true,
      has_callable_phone: m.has_callable_phone === true,
      // Null, not 0, for a parcel nobody has scored: the screen shows a dash
      // for it rather than putting it bottom of a ranking it was never in.
      seller_score: m.seller_score ?? null,
      scored_contacts: m.scored_contacts ?? null,
      email_kinds: Array.isArray(m.email_kinds) ? m.email_kinds : null,
      has_mailchimp: m.has_mailchimp === true,
      failed_to_sell: m.failed_to_sell === true,
      has_value_interest: m.has_value_interest === true,
      has_mailchimp_open: m.has_mailchimp_open === true,
      has_mailchimp_subscribed: m.has_mailchimp_subscribed === true,
      has_realgeeks_subscribed: m.has_realgeeks_subscribed === true,
      // Passed through as the three states, not flattened to a boolean.
      owner_lives_elsewhere: typeof m.owner_lives_elsewhere === 'boolean'
        ? m.owner_lives_elsewhere : null,
      lat: m.best_lat ?? m.lat,
      lng: m.best_lng ?? m.lng,
      owner_names: mail.owner_names || null,
      mail_address_line: mail.mail_address_line || null,
      mail_city: mail.mail_city || null,
      mail_state: mail.mail_state || null,
      mail_zip: mail.mail_zip || null,
      // owner_lives_elsewhere is NOT set again here. It is assigned above from
      // the view, in its three states, and a second assignment in the same
      // object silently won -- turning "nobody knows" into "owner occupied"
      // for every home with no mailing row. That was 15,843 of the farm's
      // 30,907 keyed homes reading a green "Owner occupied" pill the data
      // never supported, while the Occupancy filter correctly called the same
      // homes unknown. Where both sources know the answer they never disagree,
      // so the view's value loses nothing and keeps the panel and the filter
      // telling Sez the same thing.
      last_status: m.last_status,
      last_off_market_date: m.last_off_market_date,
      last_list_price: m.last_list_price ?? m.last_current_price,
      total_listings: m.total_listings,
      times_listed_without_selling: m.times_listed_without_selling,
      times_sold: m.times_sold,
      tag: m.tag || null,
      hoa_fee: m.hoa_fee,
      hoa_fee_frequency: m.hoa_fee_frequency,
      mello_roos_annual: m.mello_roos_annual,
      mls_flagged: m.flagged,
      // 'county' means San Diego County records this home and the MLS never
      // has: no listing, no price, no history, because there has not been one.
      never_listed: m.parcel_source === 'county',
      source: f ? 'both' : (m.parcel_source === 'county' ? 'county' : 'mls'),
    };
  });

  // ---- headline counts, started above, collected here ----
  const totals = {};
  {
    // A nicety: if any of them failed, the table still renders without it.
    const [all, withApn, farmCount] = (await totalsPromise) || [];
    if (all && !all.error) totals.all = all.count ?? 0;
    if (withApn && !withApn.error) totals.with_apn = withApn.count ?? 0;
    totals.farm = farmCount && !farmCount.error ? (farmCount.count ?? 0) : 0;
  }

  // `source` is applied in the query above, against columns the view carries,
  // so what came back is already narrowed and already counted correctly.
  const filtered = rows;

  return NextResponse.json({
    rows: filtered,
    matched,
    totals,
    zips: ZIPS,
    sort: sortKey,
    dir: ascending ? 'asc' : 'desc',
    // Only the columns this view can actually order by. The screen greys the
    // rest rather than offering a click that would come back as an error.
    sortable: Object.keys(SORTABLE).filter((k) => usedScore || k !== 'seller_score'),
    warnings,
  });
}

// ---------------------------------------------------------------------
// Mailing-list export
// ---------------------------------------------------------------------
//
// Six columns -- Name, Address1, Address2, city, state, zip -- because that
// is what a mail house merges against. Everything else the table knows is
// left out on purpose: a letter shop that is handed thirty columns bills for
// the ones it has to strip.
//
// The address is the OWNER'S mailing address, not the house. Those are the
// same line for most of the farm and deliberately different for the rest --
// an absentee owner in Escondido gets the letter in Escondido, which is the
// whole reason the mailing address is stored apart from the property.
//
// farm.v_mail_recipients already drops anyone on the mail suppression list,
// so opting out is honoured here by using the view rather than the tables
// under it. Phone numbers never come into this: DNC governs calls, and this
// file is paper.
const MAIL_FIELDS = 'resolved_apn,apn_normalized,group_key';
const MAIL_CAP = 50000;

async function mailingExport(build, warnings, picked, keepBlocked = false) {
  const apns = [];
  const seen = new Set();
  let noApn = 0;
  let matched = 0;

  // A parcel with no APN cannot be joined to an owner at all: the MLS export
  // it came from shipped without one. Counted, not hidden -- on both paths.
  const takeApn = (raw) => {
    const a = apnKey(raw);
    if (!a) { noApn += 1; return; }
    if (seen.has(a)) return;
    seen.add(a);
    apns.push(a);
  };

  if (picked) {
    // The rows ticked on screen. They carry their own APN, so there is
    // nothing to query for -- straight to the owners.
    matched = picked.length;
    for (const a of picked) takeApn(a);
  } else {
    // ---- which parcels, in the same order the table shows them ----
    let usedMap = true;
    let usedScore = true;
    let first = await build('mls_parcels_mapped', true, MAIL_FIELDS).range(0, 999);
    // The score is a filter here, not a column -- the file is six columns and
    // never carries it -- so an old view costs the filter, not the export.
    // Retried without it rather than dropping to the unmapped list, which
    // would also lose the community filter the search was built on.
    if (first.error && first.error.code === '42703') {
      usedScore = false;
      first = await build('mls_parcels_mapped', true, MAIL_FIELDS, false).range(0, 999);
    }
    if (first.error && ['42P01', 'PGRST205', '42703'].includes(first.error.code)) {
      usedMap = false;
      usedScore = false;
      first = await build('mls_parcels', false, 'apn_normalized,group_key').range(0, 999);
    }
    if (first.error) {
      return NextResponse.json({ error: first.error.message, code: first.error.code }, { status: 500 });
    }

    matched = first.count ?? 0;
    const table = usedMap ? 'mls_parcels_mapped' : 'mls_parcels';
    const fields = usedMap ? MAIL_FIELDS : 'apn_normalized,group_key';
    const wanted = Math.min(matched, MAIL_CAP);
    const starts = [];
    for (let from = 1000; from < wanted; from += 1000) starts.push(from);
    const rest = await Promise.all(
      starts.map((from) => build(table, usedMap, fields, usedScore).range(from, from + 999)),
    );
    const failed = rest.find((r) => r.error);
    if (failed) {
      return NextResponse.json({ error: failed.error.message, code: failed.error.code }, { status: 500 });
    }
    const parcels = (first.data || []).concat(...rest.map((r) => r.data || []));

    for (const p of parcels) takeApn(p.resolved_apn ?? p.apn_normalized);
  }

  // ---- the do-not-add blocks ----
  //
  // Held back here rather than as a filter on the search above, so it applies
  // the same way on all three paths -- the rows ticked on screen included,
  // which carry an APN and nothing else. Both lists are small enough to read
  // whole (121 and 196 homes), so this is one request and no paging, and it
  // cannot fail the export the way a column the view has not got would.
  //
  // Held back BY DEFAULT and counted out loud: the caller is told how many
  // and why, and ?keep_blocked=1 puts them back. A promise to someone who
  // already said no is not worth much if it depends on remembering to tick
  // something, but a file that is quietly short of 300 homes is its own kind
  // of wrong -- so it is both default and reported.
  let heldArchived = 0;
  let heldUnsubscribed = 0;
  let heldBounced = 0;
  if (!keepBlocked && apns.length) {
    try {
      const [{ data: rsB, error: e1 }, { data: mcB, error: e2 }, { data: bcB, error: e3 }] = await Promise.all([
        supabaseAdmin.from('realscout_blocked_parcels').select('apn'),
        supabaseAdmin.from('mailchimp_blocked_parcels').select('apn'),
        supabaseAdmin.from('mailchimp_bounced_parcels').select('apn'),
      ]);
      if (e1) throw new Error(e1.message);
      if (e2) throw new Error(e2.message);
      if (e3) throw new Error(e3.message);
      const rsSet = new Set((rsB || []).map((r) => apnKey(r.apn)).filter(Boolean));
      const mcSet = new Set((mcB || []).map((r) => apnKey(r.apn)).filter(Boolean));
      const bcSet = new Set((bcB || []).map((r) => apnKey(r.apn)).filter(Boolean));
      const kept = [];
      for (const a of apns) {
        const inRs = rsSet.has(a);
        const inMc = mcSet.has(a);
        const inBc = bcSet.has(a);
        // Counted once each, on the first reason that applies, so the three
        // numbers add up to the homes held back rather than over-counting the
        // 22 that carry more than one.
        if (inRs) heldArchived += 1;
        else if (inMc) heldUnsubscribed += 1;
        else if (inBc) heldBounced += 1;
        if (!inRs && !inMc && !inBc) kept.push(a);
      }
      apns.length = 0;
      apns.push(...kept);
    } catch (e) {
      // Never silently ship the blocked homes because the lookup failed: say
      // so, loudly, and let Sez decide rather than mailing someone who asked
      // not to be mailed.
      warnings.push('The archived, unsubscribed and bounced homes could NOT be held back: '
        + (e.message || 'the check failed')
        + '. This file may contain homes you meant to leave out.');
    }
  }

  // ---- the owner behind each one ----

  // Two ways to ask, and the cheaper one depends on how much of the farm the
  // filters kept. Reading the whole view is 16 parallel pages and about two
  // seconds flat; asking for named APNs is one request per 500 of them, which
  // wins easily on a narrow search and loses badly on "show all".
  const byApn = new Map();
  let viewError = null;
  try {
    const db = farmDb();
    const cols = 'apn,owner_names,mail_address_line,mail_city,mail_state,mail_zip,owner_lives_elsewhere';
    if (apns.length > 5000) {
      const pages = [];
      for (let from = 0; from < apns.length + 1000; from += 1000) pages.push(from);
      const got = await Promise.all(pages.map((from) => db.from('v_mail_recipients')
        .select(cols).order('apn', { ascending: true }).range(from, from + 999)));
      const bad = got.find((g) => g.error);
      if (bad) throw new Error(bad.error.message);
      for (const g of got) for (const r of g.data || []) byApn.set(apnKey(r.apn), r);
    } else {
      const chunks = [];
      for (let i = 0; i < apns.length; i += 500) chunks.push(apns.slice(i, i + 500));
      const got = await Promise.all(chunks.map((c) => db.from('v_mail_recipients').select(cols).in('apn', c)));
      const bad = got.find((g) => g.error);
      if (bad) throw new Error(bad.error.message);
      for (const g of got) for (const r of g.data || []) byApn.set(apnKey(r.apn), r);
    }
  } catch (e) {
    viewError = e.message || 'Could not read the homeowner database.';
  }
  if (viewError) {
    return NextResponse.json({ error: 'No mailing list: ' + viewError }, { status: 503 });
  }

  // ---- six columns ----
  // The county writes the holder of title, which is usually a trust:
  // "Cleary James & Maria Family Trust 12-10-21". The envelope wants James
  // and Maria Cleary.
  let names;
  try {
    names = await nameHelpers(farmDb());
  } catch (e) {
    console.error(e);
    return NextResponse.json({ error: 'Could not read the owner names: ' + e.message }, { status: 500 });
  }

  const rows = [];
  let noOwner = 0;
  let unmailable = 0;
  let noPerson = 0;
  for (const apn of apns) {
    const m = byApn.get(apn);
    // Known to the MLS, absent from the homeowner database, or on the mail
    // suppression list the view applies. Nothing to address a letter to.
    if (!m || !m.owner_names) { noOwner += 1; continue; }
    const person = mailingPersonName(
      expand(m.owner_names, names.expansion), names.index);
    // "Living Trust" with nothing else to it names nobody. Printing it would
    // be the thing this is here to stop.
    if (!person) { noPerson += 1; continue; }
    const row = mailingRow({
      name: person,
      address: m.mail_address_line,
      city: m.mail_city,
      state: m.mail_state,
      zip: m.mail_zip,
    });
    if (!isMailable(row)) { unmailable += 1; continue; }
    rows.push(row);
  }

  const csv = mailingCsv(rows);
  const stamp = new Date().toISOString().slice(0, 10);
  // The counts ride in headers rather than the body so the body stays a
  // clean CSV: the screen reads them to say what it left out, and anything
  // that just saves the file is none the wiser.
  const headers = {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="mailing-list-${stamp}.csv"`,
    'Cache-Control': 'no-store',
    'X-Mailing-Matched': String(matched),
    'X-Mailing-Rows': String(rows.length),
    'X-Mailing-No-Apn': String(noApn),
    'X-Mailing-No-Owner': String(noOwner),
    'X-Mailing-Unmailable': String(unmailable),
    'X-Mailing-No-Person': String(noPerson),
    'X-Mailing-Capped': matched > MAIL_CAP ? '1' : '0',
    'X-Mailing-Held-Archived': String(heldArchived),
    'X-Mailing-Held-Unsubscribed': String(heldUnsubscribed),
    'X-Mailing-Held-Bounced': String(heldBounced),
    'Access-Control-Expose-Headers':
      'X-Mailing-Matched,X-Mailing-Rows,X-Mailing-No-Apn,X-Mailing-No-Owner,X-Mailing-Unmailable,X-Mailing-No-Person,X-Mailing-Capped,X-Mailing-Held-Archived,X-Mailing-Held-Unsubscribed,X-Mailing-Held-Bounced',
  };
  if (warnings.length) headers['X-Mailing-Warning'] = warnings.join(' | ').slice(0, 500);
  return new NextResponse(csv, { headers });
}

// =====================================================================
// POST — load a title / county / skip-trace export into the farm schema
// =====================================================================
//
// Nothing is thrown away. Every row of the file is written verbatim to
// farm.import_rows as jsonb before anything is interpreted, so a mapping we
// get wrong today can be re-read from the database tomorrow instead of asking
// for the file again.
//
// The hard part is that these exports are keyed by STREET ADDRESS, while the
// farm is keyed by APN (farm.properties.apn is the primary key, digits only).
// So an address with no APN is not rejected — it is looked up, first against
// the SanGIS address points (the county's own situs addresses) and then against
// the MLS, both through the same normalizeAddressKey() that built their keys.


// farm.properties.area is a checked enum; these four ZIPs are the whole farm.
const areaForZip = (zip) => {
  const z = (zip || '').toString().slice(0, 5);
  if (z === '92130') return 'carmel_valley';
  if (z === '92014') return 'del_mar';
  if (z === '92067' || z === '92091') return 'rancho_santa_fe';
  return 'other';
};

// farm.properties.property_type is a checked enum too, and deliberately puts
// condos and townhomes together as "attached" — they are mailed the same way.
const propertyType = (raw) => {
  const t = (raw || '').toString().toLowerCase();
  if (!t) return null;
  if (/\b(condo|townhouse|townhome|attached|duplex|triplex|apartment)\b/.test(t)) return 'attached';
  if (/\b(single|sfr|detached|residential)\b/.test(t)) return 'single_family';
  if (/\b(land|lot|vacant|acreage)\b/.test(t)) return 'land';
  return 'other';
};

// Resolve street addresses to APNs. SanGIS first: it is the county's own
// address-to-parcel file, so it answers for homes that have never been listed.
// The MLS covers the rest. Both tables carry an address_key built by the same
// lib/mls.js normalizeAddressKey() used on the incoming rows, which is the only
// reason these join at all.
export async function POST(request) {
  const user = await requireAdmin(request);
  if (!user) return NextResponse.json({ ok: false, error: 'Not authorized' }, { status: 401 });

  // Anything that writes can add a community, a school or a sub-type, so the
  // held pick-lists stop being the truth the moment an upload starts.
  optionsCache = { at: 0, value: null };
  boundaryCache = { at: 0, value: null };

  let body;
  try { body = await request.json(); } catch { return NextResponse.json({ ok: false, error: 'Bad request body.' }, { status: 400 }); }

  if (body.action !== 'upload_csv') {
    return NextResponse.json({ ok: false, error: 'Unknown action.' }, { status: 400 });
  }
  const { status, payload } = await runUpload(body);
  return NextResponse.json(payload, { status });
}

// An owner file arrives as dozens of requests, each looking a few hundred
// addresses up against the county's address points before it writes anything.
// The platform's default is ten seconds, which a cold lookup alone can use.
export const maxDuration = 60;

// The import itself, with the authorization peeled off, so the data path can be
// exercised directly against a real file.
export async function runUpload(body) {
  const fail = (error, status = 400, extra = {}) => ({ status, payload: { ok: false, error, ...extra } });

  const csvText = (body.csv_text || '').toString();
  const filename = (body.filename || 'upload.csv').toString().slice(0, 200);
  // A big file arrives in pieces: the first request makes the batch, the rest
  // name it. See splitFarmCsv in lib/farm/import.js for why.
  const batchIdIn = (body.batch_id || '').toString().trim() || null;
  const rowOffset = Math.max(0, Number(body.row_offset) || 0);
  const name = (body.name || '').toString().trim().slice(0, 200);
  const source = ['title', 'county', 'mls', 'realgeeks', 'homesez', 'mojo', 'email', 'manual', 'other']
    .includes(body.source) ? body.source : 'title';
  if (!csvText.trim()) return fail('The file is empty.');
  if (!name) return fail('Give the upload a name first.');

  const parsed = parseFarmCsv(csvText);
  const fileSummary = summarize(parsed);
  if (!parsed.rows.length) {
    return fail('No data rows were found in that file.', 400, { summary: fileSummary });
  }

  const db = farmDb();
  const notes = [];

  // ---- 1. the file itself, kept verbatim ----
  let batchId = batchIdIn;
  if (!batchId) {
    const { data: batch, error: batchErr } = await db.from('import_batches')
      .insert({ source, file_name: [name, filename].filter(Boolean).join(' — '), row_count: parsed.rows.length })
      .select('id').single();
    if (batchErr) {
      const fix = batchErr.code === '42P01'
        ? 'The farm schema is not installed. Run add_farm_schema.sql in the Supabase SQL editor.'
        : batchErr.message;
      return fail(fix, 503, { code: batchErr.code });
    }
    batchId = batch.id;
  }

  for (const part of chunked(parsed.rows, 500)) {
    const { error } = await db.from('import_rows').insert(
      // Numbered as the line of the whole file, not of the piece it arrived in.
      part.map((r) => ({ batch_id: batchId, row_number: r.row_number + rowOffset, data: r.raw })),
    );
    if (error) { notes.push('Some raw rows could not be stored: ' + error.message); break; }
  }

  // ---- 2. street address -> APN ----
  const usable = parsed.rows.filter((r) => !r.reject);
  const lookupKeys = usable.filter((r) => r.needs_apn_lookup).map((r) => r.address_key);
  const { found: apnByAddress, sources: apnSources, note: lookupNote } = await resolveApnsByAddress(lookupKeys);
  if (lookupNote) notes.push(lookupNote);

  for (const r of usable) {
    if (!r.apn && r.address_key) r.apn = apnByAddress.get(r.address_key) || null;
  }
  const placed = usable.filter((r) => r.apn);
  const unplaced = usable.filter((r) => !r.apn);

  // ---- 3. properties: merge, never blank out what is already known ----
  const apns = [...new Set(placed.map((r) => r.apn))];

  // The community comes from the map, not from the file. A title or skip-trace
  // export has its own "subdivision" / "community" column; it stays in the raw
  // import and goes no further. See the community rule at the top of this file.
  const mappedCommunity = new Map();
  for (const part of chunked(apns)) {
    const { data, error } = await supabaseAdmin
      .from('parcel_communities').select('apn,community').in('apn', part);
    if (error) {
      notes.push(error.code === '42P01' || error.code === 'PGRST205'
        ? 'Communities were left blank: run add_parcel_communities.sql and tools/match_parcel_communities.cjs. They are never filled from the file\'s own community column.'
        : 'Community lookup unavailable: ' + error.message);
      break;
    }
    for (const r of data || []) if (r.community) mappedCommunity.set(apnKey(r.apn), r.community);
  }
  const existing = new Map();
  for (const part of chunked(apns)) {
    const { data, error } = await db.from('properties').select('*').in('apn', part);
    if (error) { notes.push('Could not read existing properties: ' + error.message); break; }
    for (const p of data || []) existing.set(p.apn, p);
  }

  // Last row for an APN wins within one file, which is what a de-duplicated
  // export means by listing the same parcel twice.
  const byApn = new Map();
  for (const r of placed) byApn.set(r.apn, r);

  const toWrite = [];
  for (const [apn, r] of byApn) {
    const prev = existing.get(apn) || null;
    const keep = (next, old) => (next == null || next === '' ? (old ?? null) : next);
    toWrite.push({
      apn,
      address_line: keep(r.address_line, prev?.address_line) || r.address_line || prev?.address_line,
      unit: keep(r.unit, prev?.unit),
      city: keep(r.city, prev?.city),
      state: r.state || prev?.state || 'CA',
      zip: keep(r.zip, prev?.zip),
      // farm.properties.area is a coarse internal bucket with its own checked
      // enum (carmel_valley / del_mar / rancho_santa_fe / other) that the mail
      // views read. It is NOT the map's area -- that is
      // parcel_communities.area, and that is the one the page shows.
      area: areaForZip(r.zip || prev?.zip) || prev?.area || 'other',
      community: mappedCommunity.get(apn) || prev?.community || null,
      property_type: keep(propertyType(r.raw?.['Property Type'] || r.raw?.['Land Use']), prev?.property_type),
      beds: keep(r.beds, prev?.beds),
      baths: keep(r.baths, prev?.baths),
      living_sqft: keep(r.living_sqft, prev?.living_sqft),
      lot_sqft: keep(r.lot_sqft, prev?.lot_sqft),
      year_built: keep(r.year_built, prev?.year_built),
      last_sale_date: keep(r.last_sale_date, prev?.last_sale_date),
      last_sale_price: keep(r.last_sale_price, prev?.last_sale_price),
    });
  }
  // A property with no street address can't be written: address_line is NOT NULL.
  const writable = toWrite.filter((p) => p.address_line);

  let propertyError = null;
  for (const part of chunked(writable, 500)) {
    const { error } = await db.from('properties').upsert(part, { onConflict: 'apn' });
    if (error) { propertyError = error.message; break; }
  }
  if (propertyError) {
    notes.push('Properties could not be written: ' + propertyError);
    await db.from('import_batches').update({ notes: JSON.stringify({ ...fileSummary, error: propertyError }) }).eq('id', batchId);
    return fail('Properties could not be written: ' + propertyError, 500, { summary: fileSummary });
  }
  const insertedProperties = writable.filter((p) => !existing.has(p.apn)).length;
  const updatedProperties = writable.length - insertedProperties;

  // ---- 4. owners, and the people-shaped detail the schema keeps apart ----
  const writtenApns = new Set(writable.map((p) => p.apn));
  const ownerRows = placed.filter((r) => r.owner_name && writtenApns.has(r.apn));

  // Who is already on file for these parcels, so a second import of the same
  // list updates the owner instead of adding them again.
  const ownersByApn = new Map();
  const ownerRecord = new Map();   // owner_id -> what is on file now
  if (ownerRows.length) {
    const linkApns = [...new Set(ownerRows.map((r) => r.apn))];
    const links = [];
    for (const part of chunked(linkApns)) {
      const { data } = await db.from('property_owners').select('apn,owner_id').in('apn', part);
      links.push(...(data || []));
    }
    const ownerIds = [...new Set(links.map((l) => l.owner_id))];
    const nameById = new Map();
    for (const part of chunked(ownerIds)) {
      const { data } = await db.from('owners')
        .select('id,owner_name,mailing_address_line,mailing_city,mailing_state,mailing_zip').in('id', part);
      for (const o of data || []) {
        nameById.set(o.id, (o.owner_name || '').toUpperCase());
        ownerRecord.set(o.id, o);
      }
    }
    for (const l of links) {
      const list = ownersByApn.get(l.apn) || [];
      list.push({ id: l.owner_id, name: nameById.get(l.owner_id) || '' });
      ownersByApn.set(l.apn, list);
    }
  }

  const newOwners = [];
  const newLinks = [];
  const contacts = [];
  let ownersMatched = 0;
  // One file routinely names the same owner on several rows — a parcel listed
  // once per phone number, or a condo's two addresses. Without this, the same
  // person is inserted once per row and the home ends up with four identical
  // owners. Keyed by APN + name, so a genuinely different owner still lands.
  const seenInFile = new Map();
  const seenContacts = new Set();
  const ownerUpdates = [];
  // Which owner each row ended up being, whether they were added just now or
  // were already on file. The litigator pass below needs both.
  const ownerIdByRow = new Map();
  for (const r of ownerRows) {
    const cls = classifyOwner(r.owner_name);
    const fileKey = r.apn + '|' + r.owner_name.toUpperCase();
    const known = (ownersByApn.get(r.apn) || []).find((o) => o.name === r.owner_name.toUpperCase());
    const alreadyInFile = seenInFile.get(fileKey) || null;
    // The id is generated here rather than read back, so the contact rows can
    // name their owner without a round trip per owner.
    const ownerId = known ? known.id : alreadyInFile || crypto.randomUUID();
    ownerIdByRow.set(r, ownerId);
    // Where the mailing address is one we already know, keep the property's own
    // spelling of it, for the same reason as on insert.
    const mailingLine = r.mailing_address_line
      ? (r.owner_lives_elsewhere ? r.mailing_address_line : [r.address_line, r.unit].filter(Boolean).join(' '))
      : null;

    if (known) {
      ownersMatched++;
      // A newer file is newer data: refresh where to write to them, but only
      // when it actually changed, so a re-upload isn't thousands of no-op writes.
      const prev = ownerRecord.get(known.id);
      if (mailingLine && prev && (prev.mailing_address_line !== mailingLine
        || prev.mailing_city !== (r.mailing_city || null)
        || prev.mailing_zip !== (r.mailing_zip || null))) {
        ownerUpdates.push({
          id: known.id,
          mailing_address_line: mailingLine,
          mailing_city: r.mailing_city || null,
          mailing_state: r.mailing_state || null,
          mailing_zip: r.mailing_zip || null,
        });
        ownerRecord.set(known.id, { ...prev, mailing_address_line: mailingLine, mailing_city: r.mailing_city || null, mailing_zip: r.mailing_zip || null });
      }
    }
    else if (alreadyInFile) { /* same person, later row: only their contacts are new */ }
    else {
      seenInFile.set(fileKey, ownerId);
      newOwners.push({
        id: ownerId,
        owner_name: r.owner_name,
        first_name: r.raw?.['First Name'] || null,
        last_name: r.raw?.['Last Name'] || null,
        is_trust: cls.is_trust,
        is_entity: cls.is_entity || !!r.company_name,
        // Same address written two ways ("Ter" vs "Terrace") would make
        // farm.v_mail_recipients report a false "lives elsewhere", because that
        // view compares the raw strings. When the normalizer says the two are
        // one address, the property's own spelling is stored.
        mailing_address_line: mailingLine,
        mailing_city: r.mailing_city,
        mailing_state: r.mailing_state,
        mailing_zip: r.mailing_zip,
        source,
        batch_id: batchId,
      });
      newLinks.push({ apn: r.apn, owner_id: ownerId, is_current: true });
    }
    // The same number can appear on several rows for one owner; it is one way
    // to reach them, not several.
    const addContact = (row) => {
      const k = row.owner_id + '|' + row.kind + '|' + row.value;
      if (seenContacts.has(k)) return;
      seenContacts.add(k);
      contacts.push(row);
    };
    for (const p of r.phones) {
      addContact({ owner_id: ownerId, apn: r.apn, kind: 'phone', value: p.value, label: p.type, dnc: p.dnc, rank: p.rank, source, batch_id: batchId });
    }
    for (const e of r.emails) {
      addContact({ owner_id: ownerId, apn: r.apn, kind: 'email', value: e.value, label: null, dnc: false, rank: e.rank, source, batch_id: batchId });
    }
  }

  let ownersUpdated = 0;
  for (const u of ownerUpdates) {
    const { id, ...fields } = u;
    const { error } = await db.from('owners').update(fields).eq('id', id);
    if (error) { notes.push('Some owner mailing addresses could not be updated: ' + error.message); break; }
    ownersUpdated++;
  }

  let ownersAdded = 0;
  for (const part of chunked(newOwners, 500)) {
    const { error } = await db.from('owners').insert(part);
    if (error) { notes.push('Some owners could not be written: ' + error.message); break; }
    ownersAdded += part.length;
    const ids = new Set(part.map((o) => o.id));
    const { error: linkErr } = await db.from('property_owners')
      .upsert(newLinks.filter((l) => ids.has(l.owner_id)), { onConflict: 'apn,owner_id' });
    if (linkErr) notes.push('Some owner links could not be written: ' + linkErr.message);
  }

  // The litigator flag and company name live on owners, added by
  // add_farm_owner_contacts.sql. Written separately so an import still
  // succeeds before that migration has been run.
  //
  // Every flagged owner the file names, not only the ones added by this run:
  // a litigator is still a litigator when a newer list names them again, and
  // an owner already on file would otherwise keep whatever the first import
  // decided. The first version of this also stopped after 200 of them -- it
  // broke out of the chunk loop whether or not anything had failed.
  const flagTargets = new Map();   // owner_id -> what to set
  for (const r of ownerRows) {
    if (!r.litigator && !r.company_name) continue;
    const id = ownerIdByRow.get(r);
    if (!id || flagTargets.has(id)) continue;
    flagTargets.set(id, { litigator: !!r.litigator, company_name: r.company_name || null });
  }
  // Grouped by the value being written, so 457 litigators are a couple of
  // requests rather than 457 of them.
  const flagGroups = new Map();
  for (const [id, v] of flagTargets) {
    const key = v.litigator + '|' + (v.company_name || '');
    if (!flagGroups.has(key)) flagGroups.set(key, { ...v, ids: [] });
    flagGroups.get(key).ids.push(id);
  }
  let flagsWritten = 0;
  outer:
  for (const g of flagGroups.values()) {
    for (const part of chunked(g.ids, 200)) {
      const { error } = await db.from('owners')
        .update({ litigator: g.litigator, company_name: g.company_name }).in('id', part);
      if (error) {
        notes.push(error.code === '42703'
          ? 'Litigator flags were not stored: run add_farm_owner_contacts.sql in the Supabase SQL editor.'
          : 'Litigator flags were not stored: ' + error.message);
        break outer;
      }
      flagsWritten += part.length;
    }
  }

  let contactsAdded = 0;
  let contactsNote = null;
  for (const part of chunked(contacts, 500)) {
    // Not ignoreDuplicates: a number already on file has to be able to CHANGE
    // -- that is how a corrected DNC flag reaches a phone number that was
    // already imported. Ignoring the duplicate would leave the old answer in
    // place and make a re-upload look like it had worked.
    const { error } = await db.from('owner_contacts')
      .upsert(part, { onConflict: 'owner_id,kind,value' });
    if (error) {
      contactsNote = error.code === '42P01' || error.code === 'PGRST205'
        ? `${contacts.length} phone numbers and email addresses are stored in the raw import only. Run add_farm_owner_contacts.sql in the Supabase SQL editor, then upload this file again to file them against each owner.`
        : 'Phone numbers and emails could not be written: ' + error.message;
      break;
    }
    contactsAdded += part.length;
  }
  if (contactsNote) notes.push(contactsNote);

  // Phones, emails, the style of each email address and whether a parcel has
  // an owner on file are all stored flags. This import is what changes them,
  // so it rebuilds them -- otherwise the owners just uploaded would not show
  // a phone or an email on the Parcels tab until something else imported.
  const flagRefresh = await refreshParcelFlags();
  if (!flagRefresh.ok) notes.push(flagRefresh.note);

  const summary = {
    ...fileSummary,
    batch_id: batchId,
    properties_inserted: insertedProperties,
    properties_updated: updatedProperties,
    apn_from_address: apnSources.sangis + apnSources.mls,
    apn_from_sangis: apnSources.sangis,
    apn_from_mls: apnSources.mls,
    unplaced: unplaced.length,
    owners_added: ownersAdded,
    owners_matched: ownersMatched,
    owners_updated: ownersUpdated,
    contacts_added: contactsAdded,
    owners_flagged: flagsWritten,
    notes,
  };

  // The whole summary rides along in notes: import_batches has no columns for
  // it, and a count nobody can look up later is a count nobody trusts.
  //
  // When the file came in pieces, what is stored and what is shown is the
  // whole file's total, not the last piece's -- otherwise a 19,000-row import
  // would report the 987 rows that happened to be in the final request.
  let stored = summary;
  let storedRows = parsed.rows.length;
  if (batchIdIn) {
    const { data: prev } = await db.from('import_batches')
      .select('row_count,notes').eq('id', batchId).single();
    let prevSummary = null;
    try { prevSummary = prev?.notes ? JSON.parse(prev.notes) : null; } catch { prevSummary = null; }
    stored = mergeSummaries(prevSummary, summary);
    storedRows = (Number(prev?.row_count) || 0) + parsed.rows.length;
  }
  await db.from('import_batches')
    .update({ row_count: storedRows, notes: JSON.stringify(stored) })
    .eq('id', batchId);

  return { status: 200, payload: { ok: true, summary: stored } };
}

// Counts add up across the pieces of one file; the things that describe the
// file itself -- its header row, which columns were recognised, the sample --
// are the same in every piece, so the first piece's are kept.
const SUMMED = [
  'read', 'usable', 'rejected', 'with_owner', 'with_mailing', 'owner_elsewhere',
  'trusts', 'entities', 'with_sale_date', 'with_apn', 'needs_apn_lookup',
  'with_phone', 'with_email', 'litigators', 'dnc_phones',
  'properties_inserted', 'properties_updated', 'apn_from_address',
  'apn_from_sangis', 'apn_from_mls', 'unplaced',
  'owners_added', 'owners_matched', 'owners_updated', 'contacts_added',
  'owners_flagged',
];

function mergeSummaries(prev, next) {
  if (!prev) return next;
  const out = { ...prev, ...next };
  for (const k of SUMMED) out[k] = (Number(prev[k]) || 0) + (Number(next[k]) || 0);
  out.reasons = { ...(prev.reasons || {}) };
  for (const [k, n] of Object.entries(next.reasons || {})) out.reasons[k] = (out.reasons[k] || 0) + n;
  // A note says what happened to the file, so each distinct one is worth
  // keeping once however many pieces it happened in.
  out.notes = [...new Set([...(prev.notes || []), ...(next.notes || [])])];
  out.problems = [...new Set([...(prev.problems || []), ...(next.problems || [])])];
  out.unmapped = [...new Set([...(prev.unmapped || []), ...(next.unmapped || [])])];
  out.mapped = prev.mapped || next.mapped;
  out.header_row = prev.header_row ?? next.header_row;
  out.sample = (prev.sample && prev.sample.length) ? prev.sample : next.sample;
  return out;
}
