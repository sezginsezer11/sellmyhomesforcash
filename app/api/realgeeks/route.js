import { NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../lib/supabase';
import { parseRealGeeksCsv, summarize, phoneDigits } from '../../../lib/realgeeks/import';
import { matchesForLeads, matchedLeadIds } from '../../../lib/leadmatch';

// ===== Real Geeks leads =====
//
// The counterpart to /api/realscout, with one difference that shapes
// everything: RealScout has an API we can sync from, and Real Geeks does not.
// These leads arrive as a file Sez exports from leads.realgeeks.com and drops
// on the Upload tab, so this route owns the import as well as the reading.
//
// NO APN, by instruction. A lead's street address stays plain text here: it is
// not resolved to a parcel, not matched against farm.properties and not tagged
// with a community from the map. Those joins are the Main Database's job.
//
// Lead names, numbers and private notes are personal data belonging to other
// people, so every request is admin-checked before anything is read. The table
// itself is granted to service_role only, which is this process.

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

// The table has not been created yet, or exists but isn't granted. Both are
// one SQL file away, so say which file rather than "query failed".
const MISSING = new Set(['42P01', 'PGRST205', '42501']);
const migrationNote = 'Run add_realgeeks_leads.sql in the Supabase SQL editor first.';

// PostgREST caps one request at 1000 rows.
async function readAll(buildQuery, cap = 20000) {
  let all = [];
  for (let from = 0; all.length < cap; from += 1000) {
    const { data, error } = await buildQuery().range(from, from + 999);
    if (error) return { data: null, error };
    all = all.concat(data || []);
    if (!data || data.length < 1000) break;
  }
  return { data: all, error: null };
}

// A comma or paren typed into a search box must not be able to break a
// PostgREST filter apart, the same guard the farm route uses.
const escLike = (s) => s.replace(/[,()]/g, '');

const LIST_FIELDS = [
  'id', 'first_name', 'last_name', 'email', 'phone', 'alternate_phone',
  'street', 'city', 'state', 'zip', 'lead_type', 'source', 'source_details',
  'status', 'timeframe', 'urgency', 'area', 'assigned_agent', 'home_type',
  'min_beds', 'min_baths', 'min_price', 'max_price', 'square_footage',
  'average_property_price', 'number_of_searches', 'important_notes', 'misc_notes',
  'second_name', 'second_email', 'second_phone',
  'wrong_number', 'bad_email', 'opted_out_email', 'opted_in_lender_tcpa',
  'start_date', 'last_active_at', 'last_communication_at', 'last_favorited_at',
  'last_shared_property_at', 'last_valuation_at', 'property_valuation_address',
  'lead_manager_url', 'tags', 'id_synthetic', 'first_imported_at', 'imported_at',
].join(',');

// The parcels each lead on this page matches, looked up for the page rather
// than the whole table. A lead can match more than one: the home they live in,
// and others they are on record as owning.
async function withMatches(leads) {
  if (!leads.length) return leads;
  const byLead = await matchesForLeads('realgeeks', leads.map((l) => l.id));
  return leads.map((l) => ({ ...l, matches: byLead.get(l.id) || [] }));
}

const SORTABLE = {
  last_active_at: false, last_communication_at: false, start_date: false,
  first_imported_at: false, max_price: false, number_of_searches: false,
  last_name: true, city: true, zip: true, status: true, urgency: true,
};

export async function GET(request) {
  try {
    const admin = await requireAdmin(request);
    if (!admin) return NextResponse.json({ ok: false, error: 'Unauthorized.' }, { status: 401 });

    const url = new URL(request.url);
    const action = url.searchParams.get('action') || 'leads';

    // ---- past uploads, for the Upload tab ----
    if (action === 'uploads') {
      const { data, error } = await supabaseAdmin
        .from('realgeeks_imports')
        .select('id,file_name,label,row_count,summary,imported_at')
        .order('imported_at', { ascending: false }).limit(50);
      if (error) {
        return NextResponse.json({ ok: false, error: MISSING.has(error.code) ? migrationNote : error.message });
      }
      return NextResponse.json({ ok: true, uploads: data || [] });
    }

    // ---- what to offer in the filter bar ----
    // Tallied over the leads themselves rather than asked for with DISTINCT:
    // tags live in a jsonb array, and the set is small enough that one pass
    // answers every picker at once.
    if (action === 'options') {
      const { data, error } = await readAll(() => supabaseAdmin
        .from('realgeeks_leads')
        .select('status,urgency,timeframe,lead_type,source,assigned_agent,area,home_type,city,zip,tags')
        .order('id', { ascending: true }));
      if (error) {
        return NextResponse.json({ ok: false, error: MISSING.has(error.code) ? migrationNote : error.message });
      }
      const tally = (rows, key) => {
        const m = new Map();
        for (const r of rows) {
          const v = r[key];
          if (v == null || v === '') continue;
          m.set(v, (m.get(v) || 0) + 1);
        }
        return [...m.entries()].map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
      };
      const rows = data || [];
      const tagCounts = new Map();
      for (const r of rows) {
        for (const t of r.tags || []) {
          if (typeof t === 'string' && t.trim()) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
        }
      }
      return NextResponse.json({
        ok: true,
        total: rows.length,
        statuses: tally(rows, 'status'),
        urgencies: tally(rows, 'urgency'),
        timeframes: tally(rows, 'timeframe'),
        types: tally(rows, 'lead_type'),
        sources: tally(rows, 'source'),
        agents: tally(rows, 'assigned_agent'),
        areas: tally(rows, 'area'),
        home_types: tally(rows, 'home_type'),
        cities: tally(rows, 'city'),
        zips: tally(rows, 'zip'),
        tags: [...tagCounts.entries()].map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
      });
    }

    // ---- the list itself ----
    const p = url.searchParams;
    const q = (p.get('q') || '').trim();
    const address = (p.get('address') || '').trim();
    const zips = (p.get('zip') || '').split(/[,\s]+/).filter(Boolean);
    // Repeated params rather than one comma-joined value: tag text is
    // free-form and some of it contains commas.
    const multi = (k) => p.getAll(k).filter(Boolean);
    const statuses = multi('status');
    const urgencies = multi('urgency');
    const types = multi('type');
    const sources = multi('source');
    const agents = multi('agent');
    const areas = multi('area');
    const timeframes = multi('timeframe');
    const homeTypes = multi('home_type');
    const cities = multi('city');
    const tags = multi('tag');
    const tagMode = p.get('tag_mode') === 'all' ? 'all' : 'any';
    const priceMin = p.get('price_min');
    const priceMax = p.get('price_max');
    const activeFrom = p.get('active_from');
    const activeTo = p.get('active_to');
    const hasEmail = p.get('has_email');
    const hasPhone = p.get('has_phone');
    const contactable = p.get('contactable') === '1';
    // 'yes' / 'no': whether this lead has been matched to a parcel in the Main
    // Database, by address or by email.
    const matchFilter = ['yes', 'no'].includes(p.get('match')) ? p.get('match') : '';
    const sortKey = SORTABLE[p.get('sort')] !== undefined ? p.get('sort') : 'last_active_at';
    const ascending = p.get('dir') ? p.get('dir') === 'asc' : SORTABLE[sortKey];
    const limit = Math.min(Number(p.get('limit')) || 200, 1000);
    const offset = Math.max(Number(p.get('offset')) || 0, 0);

    let matchIds = [];
    if (matchFilter) {
      const { ids, error } = await matchedLeadIds('realgeeks');
      if (error) {
        return NextResponse.json({ ok: false, error: MISSING.has(error.code) ? migrationNote : error.message });
      }
      matchIds = [...ids];
      // A list this long would make a URL no server will accept. Rather than
      // truncate it and quietly return the wrong rows, say so.
      if (matchIds.length > 4000) {
        return NextResponse.json({ ok: false, error: 'Too many matched leads to filter this way (' + matchIds.length + '). Narrow the search first.' });
      }
    }

    const build = () => {
      let s = supabaseAdmin.from('realgeeks_leads').select(LIST_FIELDS, { count: 'exact' });

      if (q) {
        const terms = [
          `first_name.ilike.*${escLike(q)}*`,
          `last_name.ilike.*${escLike(q)}*`,
          `email.ilike.*${escLike(q)}*`,
          `second_name.ilike.*${escLike(q)}*`,
        ];
        // Typed as (858) 755-2305 or 858-755-2305, it is the same number. The
        // stored text keeps whatever Real Geeks had, so the digits are matched
        // as a substring instead of compared.
        const digits = phoneDigits(q);
        if (digits && digits.length >= 4) {
          terms.push(`phone.like.*${digits}*`, `alternate_phone.like.*${digits}*`);
        }
        s = s.or(terms.join(','));
      }
      if (address) {
        s = s.or(`street.ilike.*${escLike(address)}*,property_valuation_address.ilike.*${escLike(address)}*`);
      }
      if (zips.length) s = s.or(zips.map((z) => `zip.like.${escLike(z)}*`).join(','));
      if (cities.length) s = s.in('city', cities);
      if (statuses.length) s = s.in('status', statuses);
      if (urgencies.length) s = s.in('urgency', urgencies);
      if (types.length) s = s.in('lead_type', types);
      if (sources.length) s = s.in('source', sources);
      if (agents.length) s = s.in('assigned_agent', agents);
      if (areas.length) s = s.in('area', areas);
      if (timeframes.length) s = s.in('timeframe', timeframes);
      if (homeTypes.length) s = s.in('home_type', homeTypes);
      if (priceMin) s = s.gte('max_price', Number(priceMin));
      if (priceMax) s = s.lte('max_price', Number(priceMax));
      if (activeFrom) s = s.gte('last_active_at', activeFrom);
      if (activeTo) s = s.lte('last_active_at', activeTo + 'T23:59:59Z');
      if (hasEmail === '1') s = s.not('email', 'is', null);
      if (hasEmail === '0') s = s.is('email', null);
      if (hasPhone === '1') s = s.not('phone', 'is', null);
      if (hasPhone === '0') s = s.is('phone', null);
      // Whom it is actually all right to contact: a wrong number, a bounced
      // address or an email opt-out are each a "no", and a blank is not a yes
      // to anything -- it only means nobody has said otherwise.
      if (contactable) {
        s = s.not('wrong_number', 'is', true)
             .not('bad_email', 'is', true)
             .not('opted_out_email', 'is', true);
      }
      // "Has all of these" is a plain jsonb containment check. "Any of these"
      // would need an or= list, whose grammar breaks on the commas and parens
      // that appear in tag text, so it is applied after the fetch instead.
      if (tags.length && tagMode === 'all') s = s.contains('tags', JSON.stringify(tags));
      // Matched lead ids are passed to the database as a list rather than a
      // join: lead_parcel_matches lives in another table and PostgREST has no
      // sub-selects. The list is the number of MATCHED leads, which is far
      // smaller than the lead count, so the URL stays sane.
      if (matchFilter === 'yes') s = matchIds.length ? s.in('id', matchIds) : s.eq('id', '\u0000none');
      else if (matchFilter === 'no' && matchIds.length) s = s.not('id', 'in', '(' + matchIds.map((i) => '"' + i + '"').join(',') + ')');

      // Ties need a stable tiebreaker or paging repeats and skips rows.
      return s.order(sortKey, { ascending, nullsFirst: false }).order('id', { ascending: true });
    };

    // "Any of these tags" is filtered in this process, so it cannot be counted
    // or paged by the database. Those requests read the matching set and page
    // it here; everything else is paged by Postgres as usual.
    if (tags.length && tagMode === 'any') {
      const { data, error } = await readAll(build);
      if (error) {
        return NextResponse.json({ ok: false, error: MISSING.has(error.code) ? migrationNote : error.message });
      }
      const want = new Set(tags.map((t) => t.toLowerCase()));
      const hit = (data || []).filter((r) => (r.tags || []).some((t) => want.has(String(t).toLowerCase())));
      return NextResponse.json({
        ok: true, leads: await withMatches(hit.slice(offset, offset + limit)), matched: hit.length,
        sort: sortKey, dir: ascending ? 'asc' : 'desc', sortable: Object.keys(SORTABLE),
      });
    }

    const { data, count, error } = await build().range(offset, offset + limit - 1);
    if (error) {
      return NextResponse.json({ ok: false, error: MISSING.has(error.code) ? migrationNote : error.message });
    }
    return NextResponse.json({
      ok: true, leads: await withMatches(data || []), matched: count ?? 0,
      sort: sortKey, dir: ascending ? 'asc' : 'desc', sortable: Object.keys(SORTABLE),
    });
  } catch (e) {
    console.error('realgeeks GET error:', e);
    return NextResponse.json({ ok: false, error: 'Server error.' }, { status: 500 });
  }
}

// ---- the upload ----
//
// One file, upserted on Real Geeks' own id. A lead already here is updated in
// place; first_imported_at is left alone so "when did this lead first appear"
// survives every later upload.
export async function POST(request) {
  try {
    const admin = await requireAdmin(request);
    if (!admin) return NextResponse.json({ ok: false, error: 'Unauthorized.' }, { status: 401 });

    const body = await request.json();
    if (body.action !== 'upload_csv') {
      return NextResponse.json({ ok: false, error: 'Unknown action.' }, { status: 400 });
    }
    const text = body.csv_text || '';
    if (!text.trim()) return NextResponse.json({ ok: false, error: 'The file is empty.' }, { status: 400 });

    const parsed = parseRealGeeksCsv(text);
    if (!parsed.rows.length) {
      return NextResponse.json({
        ok: false,
        error: parsed.problems[0] || 'No lead rows were found in the file.',
        summary: { read: parsed.totalDataRows, unmapped: parsed.unmapped, notes: parsed.problems },
      });
    }

    // The batch row goes in first so every lead can point at it, and so a file
    // that fails halfway still leaves a record that it was tried.
    const { data: batch, error: batchErr } = await supabaseAdmin
      .from('realgeeks_imports')
      .insert({
        file_name: body.filename || null,
        label: (body.name || '').trim() || null,
        row_count: parsed.totalDataRows,
      })
      .select('id').single();
    if (batchErr) {
      return NextResponse.json({ ok: false, error: MISSING.has(batchErr.code) ? migrationNote : batchErr.message });
    }

    // Which ids are already here, and when each first arrived: the summary
    // says added as against updated, and first_imported_at is carried forward
    // so "when did this lead first appear" survives every later upload.
    const ids = parsed.rows.map((r) => r.id);
    const known = new Map();
    for (let i = 0; i < ids.length; i += 500) {
      const { data, error } = await supabaseAdmin
        .from('realgeeks_leads').select('id,first_imported_at').in('id', ids.slice(i, i + 500));
      if (error) {
        return NextResponse.json({ ok: false, error: MISSING.has(error.code) ? migrationNote : error.message });
      }
      for (const r of data || []) known.set(r.id, r.first_imported_at);
    }

    const now = new Date().toISOString();
    // Every row carries the same keys. PostgREST fills a key that is missing
    // from one row of a bulk upsert with null rather than leaving the column
    // alone, so omitting first_imported_at on the rows that already have one
    // would null a NOT NULL column and fail the whole batch.
    const payload = parsed.rows.map((r) => ({
      ...r,
      batch_id: batch.id,
      imported_at: now,
      first_imported_at: known.get(r.id) || now,
    }));

    let written = 0;
    for (let i = 0; i < payload.length; i += 500) {
      const { error } = await supabaseAdmin
        .from('realgeeks_leads').upsert(payload.slice(i, i + 500), { onConflict: 'id' });
      if (error) {
        return NextResponse.json({
          ok: false,
          error: MISSING.has(error.code) ? migrationNote : error.message,
          summary: { read: parsed.totalDataRows, inserted: 0, updated: written, notes: parsed.problems },
        });
      }
      written += Math.min(500, payload.length - i);
    }

    const inserted = parsed.rows.filter((r) => !known.has(r.id)).length;
    const summary = summarize({
      rows: parsed.rows,
      totalDataRows: parsed.totalDataRows,
      unmapped: parsed.unmapped,
      problems: parsed.problems,
      inserted,
      updated: parsed.rows.length - inserted,
    });

    await supabaseAdmin.from('realgeeks_imports').update({ summary }).eq('id', batch.id);

    return NextResponse.json({ ok: true, batch_id: batch.id, summary });
  } catch (e) {
    console.error('realgeeks POST error:', e);
    return NextResponse.json({ ok: false, error: 'Server error.' }, { status: 500 });
  }
}
