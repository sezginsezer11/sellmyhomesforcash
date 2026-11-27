import { NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../../lib/supabase';

// Public, unauthenticated feed of the mapped communities (from the admin's
// KML import) plus live sold-comp stats, so other sites can build community
// landing pages / pick a community filter without their own copy of the data.
// Excludes the "No Community" / '' sentinels used internally for unmatched
// listings — those aren't real communities.
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

async function fetchAllPaginated(buildQuery, cap = 50000) {
  const pageSize = 1000;
  let all = [];
  let from = 0;
  while (all.length < cap) {
    const { data, error } = await buildQuery().range(from, from + pageSize - 1);
    if (error) return { data: null, error };
    all = all.concat(data || []);
    if (!data || data.length < pageSize) break;
    from += pageSize;
  }
  return { data: all, error: null };
}

function median(nums) {
  if (!nums.length) return null;
  const sorted = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

// HOA fees are quoted at whatever interval the association bills on, so they
// have to be put on a common footing before they can be compared or combined.
// An unrecognized interval returns null rather than a guess — a quarterly fee
// counted as monthly would overstate the community by three times.
const PER_YEAR = {
  monthly: 12, month: 12, mo: 12,
  quarterly: 4, quarter: 4,
  semiannually: 2, semiannual: 2, semiannualy: 2, biannually: 2, twiceayear: 2,
  annually: 1, annual: 1, yearly: 1, year: 1,
  weekly: 52, biweekly: 26, onetime: 0, none: 0,
};
function toMonthly(amount, frequency) {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) return null;
  const key = (frequency || '').toString().toLowerCase().replace(/[^a-z]/g, '');
  // Paragon leaves the interval blank on a lot of rows; those are monthly.
  if (!key) return amt;
  const perYear = PER_YEAR[key];
  if (perYear == null) return null;
  if (perYear === 0) return null;
  return (amt * perYear) / 12;
}

// A property's total monthly HOA burden: the primary association plus the
// second one where there is one (a master association over a sub-association).
function monthlyHoaTotal(row) {
  const a = toMonthly(row.hoa_fee, row.hoa_fee_frequency);
  const b = toMonthly(row.hoa_fee_2, row.hoa_fee_2_frequency);
  if (a == null && b == null) return null;
  return (a || 0) + (b || 0);
}

function round2(v) {
  return v == null ? null : Math.round(v * 100) / 100;
}

export async function GET() {
  try {
    const { data: boundaries, error: bErr } = await supabaseAdmin
      .from('community_boundaries')
      .select('name, geometry_type, ring')
      .eq('geometry_type', 'polygon');
    if (bErr) {
      console.error(bErr);
      return NextResponse.json({ ok: false, error: 'Query failed.' }, { status: 500, headers: CORS_HEADERS });
    }
    const names = [...new Set((boundaries || []).map((b) => b.name).filter(Boolean))];
    if (!names.length) return NextResponse.json({ ok: true, communities: [] }, { headers: CORS_HEADERS });

    const twelveMonthsAgo = new Date();
    twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12);
    const cutoff = twelveMonthsAgo.toISOString().slice(0, 10);

    const { data: sold, error: sErr } = await fetchAllPaginated(() =>
      supabaseAdmin
        .from('mls_listings')
        .select('community_name, close_price, close_date, postal_code')
        .eq('status_normalized', 'sold')
        .in('community_name', names)
        .not('close_date', 'is', null)
    );
    if (sErr) {
      console.error(sErr);
      return NextResponse.json({ ok: false, error: 'Query failed.' }, { status: 500, headers: CORS_HEADERS });
    }

    // Dues come from every listing that reports them, not just sold ones:
    // they describe the property, not the sale. Only aggregates are published
    // here, so no active or pending listing is exposed row by row.
    const { data: fees, error: fErr } = await fetchAllPaginated(() =>
      supabaseAdmin
        .from('mls_listings')
        .select('community_name, group_key, hoa_fee, hoa_fee_frequency, hoa_fee_2, hoa_fee_2_frequency, mello_roos_annual')
        .in('community_name', names)
        .or('hoa_fee.not.is.null,mello_roos_annual.not.is.null')
    );
    if (fErr) {
      // Fee columns may not exist yet on an older database — serve the rest
      // rather than failing the whole feed.
      if (fErr.code !== '42703') {
        console.error(fErr);
        return NextResponse.json({ ok: false, error: 'Query failed.' }, { status: 500, headers: CORS_HEADERS });
      }
    }

    const byName = new Map();
    for (const name of names) byName.set(name, { prices12mo: [], soldCount12mo: 0, zips: new Set() });

    // One figure per property, not per listing episode, or a parcel listed
    // five times would weigh five times as much in its community's median.
    const feeByCommunity = new Map();
    const seenParcel = new Set();
    for (const row of fees || []) {
      const key = row.community_name + '|' + row.group_key;
      if (seenParcel.has(key)) continue;
      seenParcel.add(key);
      if (!feeByCommunity.has(row.community_name)) feeByCommunity.set(row.community_name, { hoa: [], mello: [] });
      const bucket = feeByCommunity.get(row.community_name);
      const hoa = monthlyHoaTotal(row);
      if (hoa != null) bucket.hoa.push(hoa);
      if (row.mello_roos_annual != null && Number(row.mello_roos_annual) > 0) bucket.mello.push(Number(row.mello_roos_annual));
    }
    for (const row of sold || []) {
      const bucket = byName.get(row.community_name);
      if (!bucket) continue;
      if (row.postal_code) bucket.zips.add(row.postal_code);
      if (row.close_date >= cutoff) {
        bucket.soldCount12mo++;
        if (row.close_price) bucket.prices12mo.push(row.close_price);
      }
    }

    const ringByName = new Map();
    for (const b of boundaries || []) if (!ringByName.has(b.name)) ringByName.set(b.name, b.ring);

    const communities = names.map((name) => {
      const bucket = byName.get(name);
      const f = feeByCommunity.get(name) || { hoa: [], mello: [] };
      return {
        name,
        zip_codes: Array.from(bucket.zips).sort(),
        sold_last_12mo: bucket.soldCount12mo,
        median_sold_price_last_12mo: median(bucket.prices12mo),
        // Monthly, and the sum of both associations where a property has two.
        hoa_properties_reporting: f.hoa.length,
        median_hoa_monthly: round2(median(f.hoa)),
        min_hoa_monthly: f.hoa.length ? round2(Math.min(...f.hoa)) : null,
        max_hoa_monthly: f.hoa.length ? round2(Math.max(...f.hoa)) : null,
        // Properties reporting a CFD/Mello-Roos charge above zero. A property
        // reporting exactly $0 is counted as having no assessment, which is
        // different from one that never reported a figure at all.
        mello_roos_properties_reporting: f.mello.length,
        median_mello_roos_annual: round2(median(f.mello)),
        min_mello_roos_annual: f.mello.length ? round2(Math.min(...f.mello)) : null,
        max_mello_roos_annual: f.mello.length ? round2(Math.max(...f.mello)) : null,
        boundary_ring: ringByName.get(name) || null,
      };
    }).sort((a, b) => a.name.localeCompare(b.name));

    return NextResponse.json(
      { ok: true, communities },
      { headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=900, s-maxage=900, stale-while-revalidate=1800' } }
    );
  } catch (e) {
    console.error(e);
    return NextResponse.json({ ok: false, error: 'Server error.' }, { status: 500, headers: CORS_HEADERS });
  }
}
