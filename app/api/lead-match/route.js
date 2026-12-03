import { NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../lib/supabase';
import { matchSource, LEAD_SOURCES } from '../../../lib/leadmatch';

// ===== running the lead -> parcel match =====
//
// POST {source} recomputes every match for that source and replaces what was
// stored. GET reports what is currently stored, for the counts on screen.
//
// Run on demand rather than on a schedule: the inputs only change when a lead
// file is uploaded or an owner file is, and being able to point at the moment
// a match was made is worth more here than keeping it continuously fresh.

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

const MISSING = new Set(['42P01', 'PGRST205', '42501']);
const migrationNote = 'Run add_lead_parcel_matches.sql in the Supabase SQL editor first.';

export async function GET(request) {
  try {
    const admin = await requireAdmin(request);
    if (!admin) return NextResponse.json({ ok: false, error: 'Unauthorized.' }, { status: 401 });

    // Paged, not .limit(50000): PostgREST caps a single response at 1000 rows
    // whatever the limit says, so a plain read would quietly report the stats
    // of the first thousand matches as if they were all of them.
    let rows = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await supabaseAdmin
        .from('lead_parcel_matches').select('source,method,lead_id,apn')
        .order('source', { ascending: true }).order('lead_id', { ascending: true })
        .order('method', { ascending: true }).order('apn', { ascending: true })
        .range(from, from + 999);
      if (error) {
        return NextResponse.json({ ok: false, error: MISSING.has(error.code) ? migrationNote : error.message });
      }
      rows = rows.concat(data || []);
      if (!data || data.length < 1000) break;
    }

    const stats = {};
    for (const s of LEAD_SOURCES) {
      stats[s] = { leads: new Set(), parcels: new Set(), address: 0, email: 0 };
    }
    for (const r of rows) {
      const st = stats[r.source];
      if (!st) continue;
      st.leads.add(r.lead_id);
      st.parcels.add(r.apn);
      st[r.method] = (st[r.method] || 0) + 1;
    }
    const out = {};
    for (const [s, st] of Object.entries(stats)) {
      out[s] = { matched_leads: st.leads.size, parcels: st.parcels.size, address: st.address, email: st.email };
    }
    return NextResponse.json({ ok: true, stats: out });
  } catch (e) {
    console.error('lead-match GET error:', e);
    return NextResponse.json({ ok: false, error: 'Server error.' }, { status: 500 });
  }
}

export async function POST(request) {
  try {
    const admin = await requireAdmin(request);
    if (!admin) return NextResponse.json({ ok: false, error: 'Unauthorized.' }, { status: 401 });

    const body = await request.json();
    const source = body.source;
    if (!LEAD_SOURCES.includes(source)) {
      return NextResponse.json({ ok: false, error: 'Unknown lead source.' }, { status: 400 });
    }

    const summary = await matchSource(source);
    return NextResponse.json({ ok: true, summary });
  } catch (e) {
    if (MISSING.has(e.code)) return NextResponse.json({ ok: false, error: migrationNote });
    console.error('lead-match POST error:', e);
    return NextResponse.json({ ok: false, error: e.message || 'Server error.' }, { status: 500 });
  }
}
