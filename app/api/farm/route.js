import { NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../lib/supabase';
import { farmDb } from '../../../lib/farm/db';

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
const apnKey = (v) => (v || '').toString().replace(/\D/g, '');

const PARCEL_FIELDS = [
  'group_key', 'apn_normalized', 'flagged', 'address', 'postal_code',
  'community_name', 'subdivision', 'neighborhood', 'property_sub_type',
  'beds_total', 'baths_total', 'living_area', 'lot_size_sqft', 'year_built',
  'last_status', 'last_off_market_date', 'last_list_price', 'last_current_price',
  'last_close_price', 'last_close_date', 'total_listings',
  'times_listed_without_selling', 'times_sold', 'lat', 'lng',
  'hoa_fee', 'hoa_fee_frequency', 'mello_roos_annual',
].join(',');

// How the page's sort options map onto view columns. Anything not listed here
// falls back to address, so an unknown value can't produce an unordered page.
const ORDER = {
  address: [['address', { ascending: true }]],
  apn: [['apn_normalized', { ascending: true, nullsFirst: false }]],
  newest: [['last_off_market_date', { ascending: false, nullsFirst: false }]],
  sale: [['last_close_date', { ascending: false, nullsFirst: false }]],
  sqft: [['living_area', { ascending: false, nullsFirst: false }]],
};

export async function GET(request) {
  const user = await requireAdmin(request);
  if (!user) return NextResponse.json({ error: 'Not authorized' }, { status: 401 });

  const url = new URL(request.url);
  const q = (url.searchParams.get('q') || '').trim();
  const source = url.searchParams.get('source') || 'all';   // all | farm | mls | owned
  const status = url.searchParams.get('status') || 'all';
  const sort = url.searchParams.get('sort') || 'address';
  const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 500);
  const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);

  const warnings = [];

  // ---- the parcel page, filtered and counted by the database ----
  const build = () => {
    let sel = supabaseAdmin
      .from('mls_parcels')
      .select(PARCEL_FIELDS, { count: 'exact' })
      .or(zipFilter);
    if (status !== 'all') {
      if (status === 'none') sel = sel.is('last_status', null);
      else sel = sel.eq('last_status', status);
    }
    if (q) {
      const digits = q.replace(/\D/g, '');
      const terms = [
        `address.ilike.*${q}*`,
        `community_name.ilike.*${q}*`,
        `subdivision.ilike.*${q}*`,
        `postal_code.like.${q}*`,
      ];
      if (digits.length >= 3) terms.push(`apn_normalized.like.*${digits}*`);
      sel = sel.or(terms.join(','));
    }
    for (const [col, opts] of (ORDER[sort] || ORDER.address)) sel = sel.order(col, opts);
    return sel;
  };

  let parcels = [];
  let matched = 0;
  {
    const { data, count, error } = await build().range(offset, offset + limit - 1);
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

  // ---- owners for just the parcels on this page ----
  const apns = parcels.map((p) => apnKey(p.apn_normalized)).filter(Boolean);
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
    const apn = apnKey(m.apn_normalized);
    const f = (apn && farmByApn.get(apn)) || null;
    const mail = (apn && mailByApn.get(apn)) || {};
    return {
      key: apn || m.group_key,
      apn: apn || null,
      address: f ? [f.address_line, f.unit].filter(Boolean).join(' ') : m.address,
      city: f?.city || null,
      zip: f?.zip || m.postal_code,
      area: f?.area || null,
      community: f?.community || m.community_name || m.subdivision || m.neighborhood || null,
      property_type: f?.property_type || m.property_sub_type,
      beds: m.beds_total,
      baths: m.baths_total,
      living_sqft: m.living_area,
      lot_sqft: m.lot_size_sqft,
      year_built: m.year_built,
      last_sale_date: f?.last_sale_date || m.last_close_date,
      last_sale_price: f?.last_sale_price ?? m.last_close_price,
      lat: m.lat,
      lng: m.lng,
      owner_names: mail.owner_names || null,
      mail_address_line: mail.mail_address_line || null,
      mail_city: mail.mail_city || null,
      mail_state: mail.mail_state || null,
      mail_zip: mail.mail_zip || null,
      owner_lives_elsewhere: mail.owner_lives_elsewhere || false,
      last_status: m.last_status,
      last_off_market_date: m.last_off_market_date,
      last_list_price: m.last_list_price ?? m.last_current_price,
      total_listings: m.total_listings,
      times_listed_without_selling: m.times_listed_without_selling,
      times_sold: m.times_sold,
      hoa_fee: m.hoa_fee,
      hoa_fee_frequency: m.hoa_fee_frequency,
      mello_roos_annual: m.mello_roos_annual,
      mls_flagged: m.flagged,
      source: f ? 'both' : 'mls',
    };
  });

  // ---- headline counts, independent of the current page ----
  const totals = {};
  try {
    const { count } = await supabaseAdmin.from('mls_parcels')
      .select('group_key', { count: 'exact', head: true }).or(zipFilter);
    totals.all = count ?? 0;
    const { count: withApn } = await supabaseAdmin.from('mls_parcels')
      .select('group_key', { count: 'exact', head: true }).or(zipFilter)
      .not('apn_normalized', 'is', null);
    totals.with_apn = withApn ?? 0;
  } catch { /* counts are a nicety; the table still renders without them */ }
  try {
    const { count } = await farmDb().from('properties')
      .select('apn', { count: 'exact', head: true });
    totals.farm = count ?? 0;
  } catch { totals.farm = 0; }

  // `source` narrows to what the farm has. With an empty farm the honest answer
  // is an empty list, not a silent fallback to every MLS parcel.
  const filtered = source === 'farm' || source === 'owned'
    ? rows.filter((r) => (source === 'owned' ? r.owner_names : r.source === 'both'))
    : source === 'mls' ? rows.filter((r) => r.source === 'mls')
    : rows;

  return NextResponse.json({
    rows: filtered,
    matched,
    totals,
    zips: ZIPS,
    warnings,
  });
}
