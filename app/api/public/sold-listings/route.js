import { NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../../lib/supabase';

// Public, unauthenticated, read-only feed of SOLD comps — meant to be called
// directly from other sites you build (carmelvalleycondos.com, etc.) so they
// don't need their own copy of the MLS data. Scoped to status_normalized =
// 'sold' only: sold price/date is public record, unlike active/pending
// listing data, which may carry separate MLS display-licensing restrictions
// this endpoint deliberately stays out of.
const PUBLIC_SOLD_FIELDS = [
  'group_key', 'address', 'postal_code', 'community_name', 'subdivision', 'neighborhood', 'mls_area',
  'property_sub_type', 'beds_total', 'baths_total', 'living_area', 'lot_size_sqft', 'year_built',
  'lat', 'lng', 'close_price', 'close_date', 'days_on_market',
  // Dues and assessments are attributes of the property, so they're carried
  // on the sold row even though the figures were read from whichever listing
  // reported them most recently.
  'hoa_fee', 'hoa_fee_frequency', 'hoa_fee_2', 'hoa_fee_2_frequency', 'mello_roos_annual',
];
function toPublicSoldRow(r) {
  const out = {};
  for (const f of PUBLIC_SOLD_FIELDS) out[f] = r[f] ?? null;
  return out;
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

function splitCsv(v) {
  return (v || '').split(',').map((s) => s.trim()).filter(Boolean);
}

export async function GET(request) {
  try {
    const url = new URL(request.url);
    const communities = splitCsv(url.searchParams.get('community'));
    const zips = splitCsv(url.searchParams.get('zip'));
    const propertyTypes = splitCsv(url.searchParams.get('property_type'));
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '200', 10) || 200, 1), 500);
    const page = Math.max(parseInt(url.searchParams.get('page') || '0', 10) || 0, 0);

    const filtered = (select, opts) => {
      let q = supabaseAdmin
        .from('mls_listings')
        .select(select, opts)
        .eq('status_normalized', 'sold')
        .not('close_date', 'is', null);
      if (communities.length) q = q.in('community_name', communities);
      if (zips.length) q = q.in('postal_code', zips);
      if (propertyTypes.length) q = q.in('property_sub_type', propertyTypes);
      return q;
    };

    const query = filtered(PUBLIC_SOLD_FIELDS.join(','), { count: 'exact' })
      .order('close_date', { ascending: false })
      .range(page * limit, page * limit + limit - 1);

    let { data, error, count } = await query;
    // PostgREST answers a page past the last row with 416 / PGRST103 ("Requested
    // range not satisfiable"). A page past the end is not an error for clients
    // that page the feed: answer it with the total and no rows.
    if (error && (error.code === 'PGRST103' || error.status === 416)) {
      const head = await filtered('group_key', { count: 'exact', head: true });
      if (!head.error) {
        error = null;
        data = [];
        count = head.count;
      } else {
        error = head.error;
      }
    }
    if (error) {
      console.error('public sold-listings query failed:', error);
      return NextResponse.json({ ok: false, error: 'Query failed.' }, { status: 500, headers: CORS_HEADERS });
    }

    return NextResponse.json(
      { ok: true, total: count ?? null, page, limit, rows: (data || []).map(toPublicSoldRow) },
      { headers: { ...CORS_HEADERS, 'Cache-Control': 'public, max-age=300, s-maxage=300, stale-while-revalidate=600' } }
    );
  } catch (e) {
    console.error(e);
    return NextResponse.json({ ok: false, error: 'Server error.' }, { status: 500, headers: CORS_HEADERS });
  }
}
