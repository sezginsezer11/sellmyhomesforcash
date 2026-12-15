import { NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../lib/supabase';
import { geocodeAddress } from '../../../lib/sheets';
import { matchesForLeads } from '../../../lib/leadmatch';
import { mergeCounts, isImportWindow } from '../../../lib/realscout/activity-import';

// Server-side proxy to the RealScout Agent API — the token lives only in
// this process's env (REALSCOUT_API_TOKEN), never sent to the browser.
// https://bump.sh/realscout/doc/realscout-api

const REALSCOUT_BASE = 'https://www.realscout.com/api/agent/v1';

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

// PostgREST caps a single request at 1000 rows, so the map (which wants every
// matching contact, not a first page) has to walk them.
async function fetchAllPaginated(buildQuery, cap = 5000) {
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

// Every email address Real Geeks holds, lower-cased, including the second
// address a lead can carry. Null if the table isn't there or won't read --
// the caller then says so rather than reporting "not on Real Geeks" for
// everybody, which is the same answer a working empty list would give.
let rgEmailCache = { at: 0, set: null };
async function realGeeksEmails() {
  // A sync changes this a few times a day at most, and the cost of being 60
  // seconds stale is that a lead imported in the last minute isn't flagged.
  if (rgEmailCache.set && Date.now() - rgEmailCache.at < 60000) return rgEmailCache.set;
  const { data, error } = await fetchAllPaginated(() =>
    supabaseAdmin.from('realgeeks_leads').select('email,second_email').order('id', { ascending: true }), 20000);
  if (error) return null;
  const set = new Set();
  for (const r of data || []) {
    for (const e of [r.email, r.second_email]) {
      if (e && e.trim()) set.add(e.trim().toLowerCase());
    }
  }
  rgEmailCache = { at: Date.now(), set };
  return set;
}

// What the sync actually keeps off a RealScout contact. Listed here so the
// field probe below can say which of the fields RealScout sends are being
// thrown away -- keep it in step with the mapping in POST.
const SYNCED_FIELDS = [
  'id', 'first_name', 'last_name', 'email', 'primary_mobile_phone',
  'street', 'city', 'state', 'zipcode', 'contact_type', 'status',
  'lead_source', 'tags', 'scout_score', 'last_active_at',
  'created_at', 'updated_at', 'archived_at', 'realscout_url',
];

// Which values are safe to show. A count is a count; a name, an email or an
// address is not, so only numbers and booleans ever carry a value out of here,
// and only when the field name reads like a metric.
const METRIC_NAME = /open|click|receive|reject|view|interest|error|count|score|alert|saved|sent|total|num|nurture|star/i;

// Every number RealScout sends that is not already a column of its own.
//
// The counts the admin filters on -- email opens, homes viewed and the rest --
// are RealScout's fields, named by RealScout, and it can rename or add one
// whenever it likes. So nothing here names them: anything numeric is kept, and
// the screen builds its filters from whatever keys arrive. A count that turns
// up next month needs no migration and no deploy.
//
// Numbers only. Names, emails and addresses have columns already, and a blob
// that quietly accumulated personal fields is not something anyone would think
// to look in later.
function collectMetrics(c) {
  const out = {};
  const skip = new Set(SYNCED_FIELDS);
  const take = (key, v) => {
    if (typeof v !== 'number' || !Number.isFinite(v)) return;
    if (skip.has(key) || /(^|_)id$/i.test(key)) return;
    out[key] = v;
  };
  for (const [k, v] of Object.entries(c || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      // One level down, for a shape like { email: { opens: 3 } }.
      for (const [k2, v2] of Object.entries(v)) take(`${k}.${k2}`, v2);
    } else {
      take(k, v);
    }
  }
  return out;
}

async function realscoutFetch(path, searchParams) {
  const token = process.env.REALSCOUT_API_TOKEN;
  if (!token) return { ok: false, status: 0, error: 'not_configured' };

  const url = new URL(REALSCOUT_BASE + path);
  if (searchParams) for (const [k, v] of searchParams.entries()) if (v) url.searchParams.set(k, v);

  let res;
  try {
    res = await fetch(url.toString(), { headers: { Authorization: 'Bearer ' + token } });
  } catch (e) {
    return { ok: false, status: 0, error: 'network_error' };
  }
  const retryAfter = res.headers.get('Retry-After');
  let body;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    return { ok: false, status: res.status, error: body?.error || { message: res.statusText }, retryAfter };
  }
  return { ok: true, status: res.status, body };
}

// One page of RealScout contacts -> realscout_contacts, so the admin list can
// be searched by address/city/ZIP (RealScout's own API can't filter on those).
// Bounded to a single page per call: paging all of them in one request would
// outrun the serverless function timeout, so the UI loops on next_cursor.
export async function POST(request) {
  try {
    const admin = await requireAdmin(request);
    if (!admin) return NextResponse.json({ ok: false, error: 'Unauthorized.' }, { status: 401 });

    const body = await request.json();

    // Counts exported from RealScout's own contacts screen, which is the only
    // place they exist: its API sends none of them. One upload carries one
    // Activity Timeframe, so the window comes with the file and the counts are
    // stored under it -- uploading a 30-day export never disturbs the 90-day
    // numbers from an earlier one, and both can be filtered on side by side.
    if (body.action === 'import_activity') {
      const window = String(body.window || '');
      if (!isImportWindow(window)) {
        return NextResponse.json({ ok: false, error: 'Pick which time frame this export covers.' }, { status: 400 });
      }
      const incoming = Array.isArray(body.rows) ? body.rows : [];
      if (!incoming.length) return NextResponse.json({ ok: false, error: 'The file had no rows to import.' }, { status: 400 });

      // Matched on RealScout's own id where the export carries one, and on
      // email otherwise. Email is lowercased on both sides; a contact whose
      // email was changed in RealScout since the last sync simply will not
      // match, and is reported rather than guessed at.
      const existing = [];
      for (let from = 0; ; from += 1000) {
        const { data, error } = await supabaseAdmin
          .from('realscout_contacts').select('id, email, metrics').order('id').range(from, from + 999);
        if (error) {
          if (error.code === '42P01' || error.code === 'PGRST205') return NextResponse.json({ ok: false, error: 'table_missing' });
          if (error.code === '42703' || error.code === 'PGRST204') return NextResponse.json({ ok: false, error: 'metrics_missing' });
          console.error(error);
          return NextResponse.json({ ok: false, error: 'Query failed.' }, { status: 500 });
        }
        existing.push(...(data || []));
        if (!data || data.length < 1000) break;
      }
      const byId = new Map(existing.map((c) => [c.id, c]));
      const byEmail = new Map();
      for (const c of existing) {
        const e = (c.email || '').trim().toLowerCase();
        // First one wins: two contacts on one address is rare, and quietly
        // writing the counts to whichever came last would be worse than
        // writing them to neither.
        if (e && !byEmail.has(e)) byEmail.set(e, c);
      }

      const stamp = new Date().toISOString();
      const updates = [];
      let unmatched = 0;
      for (const row of incoming) {
        const target = (row.id && byId.get(row.id)) || (row.email && byEmail.get(String(row.email).toLowerCase()));
        if (!target) { unmatched += 1; continue; }
        updates.push({
          id: target.id,
          metrics: mergeCounts(target.metrics, row.counts, window),
          metrics_synced_at: stamp,
          metrics_window: window,
        });
      }

      // Chunked: a single upsert of a few thousand rows each carrying a jsonb
      // blob is the kind of request that times out on the slowest day.
      for (let i = 0; i < updates.length; i += 500) {
        const { error } = await supabaseAdmin
          .from('realscout_contacts').upsert(updates.slice(i, i + 500), { onConflict: 'id' });
        if (error) {
          if (error.code === '42703' || error.code === 'PGRST204') return NextResponse.json({ ok: false, error: 'metrics_missing' });
          console.error('realscout activity import error:', error);
          return NextResponse.json({ ok: false, error: 'Could not save the counts.' }, { status: 500 });
        }
      }

      return NextResponse.json({
        ok: true,
        window,
        matched: updates.length,
        unmatched,
        counts: [...new Set(incoming.flatMap((r) => Object.keys(r.counts || {})))].sort(),
      });
    }

    // Geocodes a bounded batch of synced contacts that have an address but no
    // coordinates yet, so the map view has something to plot. Same shape as
    // the listings geocode backfill: small batches, a few at a time, UI loops.
    if (body.action === 'geocode_batch') {
      const limit = Math.min(Number(body.limit) || 25, 50);
      const { data: candidates, error: candErr } = await supabaseAdmin
        .from('realscout_contacts')
        .select('id, street, city, zipcode')
        .is('lat', null)
        .not('street', 'is', null)
        .neq('street', '')
        .limit(limit);
      if (candErr) {
        if (candErr.code === '42P01' || candErr.code === 'PGRST205') return NextResponse.json({ ok: false, error: 'table_missing' });
        console.error(candErr);
        return NextResponse.json({ ok: false, error: 'Query failed.' }, { status: 500 });
      }

      let geocoded = 0, failed = 0;
      const CONCURRENCY = 5;
      const items = candidates || [];
      for (let i = 0; i < items.length; i += CONCURRENCY) {
        await Promise.all(items.slice(i, i + CONCURRENCY).map(async (c) => {
          const geo = await geocodeAddress([c.street, c.city].filter(Boolean).join(', '), c.zipcode);
          if (geo && geo.lat != null) {
            geocoded++;
            await supabaseAdmin.from('realscout_contacts').update({ lat: geo.lat, lng: geo.lng }).eq('id', c.id);
          } else {
            failed++;
            // 0,0 marks "tried, couldn't geocode" so it isn't retried forever.
            await supabaseAdmin.from('realscout_contacts').update({ lat: 0, lng: 0 }).eq('id', c.id);
          }
        }));
      }

      const { count: remaining } = await supabaseAdmin
        .from('realscout_contacts').select('*', { count: 'exact', head: true })
        .is('lat', null).not('street', 'is', null).neq('street', '');

      return NextResponse.json({ ok: true, geocoded, failed, processed: items.length, remaining: remaining || 0 });
    }

    if (body.action !== 'sync_contacts') return NextResponse.json({ ok: false, error: 'Unknown action.' }, { status: 400 });

    const params = new URLSearchParams({ limit: '100', sort: 'created_at', order: 'DESC' });
    if (body.cursor) params.set('cursor', body.cursor);

    const r = await realscoutFetch('/contacts', params);
    if (!r.ok) return NextResponse.json({ ok: false, error: r.error, status: r.status, retryAfter: r.retryAfter });

    // Carry already-geocoded coordinates forward, but only while the address
    // they were derived from is unchanged — otherwise leave them null so the
    // backfill re-geocodes. Written explicitly rather than relying on the
    // upsert to leave absent columns alone.
    const incoming = r.body.data || [];
    const { data: existing } = await supabaseAdmin
      .from('realscout_contacts')
      .select('id, street, zipcode, lat, lng')
      .in('id', incoming.map((c) => c.id).filter(Boolean));
    const priorById = new Map((existing || []).map((e) => [e.id, e]));

    const rows = incoming.map((c) => ({
      id: c.id,
      first_name: c.first_name,
      last_name: c.last_name,
      email: c.email,
      primary_mobile_phone: c.primary_mobile_phone,
      street: c.street,
      city: c.city,
      state: c.state,
      zipcode: c.zipcode,
      contact_type: c.contact_type,
      status: c.status?.value || null,
      lead_source: c.lead_source,
      tags: c.tags || [],
      scout_score: c.scout_score,
      last_active_at: c.last_active_at,
      rs_created_at: c.created_at,
      rs_updated_at: c.updated_at,
      archived_at: c.archived_at,
      realscout_url: c.realscout_url,
      ...(() => {
        const metrics = collectMetrics(c);
        // Only stamped when something was actually read, so an empty object
        // means "RealScout sends no counts" rather than "never looked".
        return Object.keys(metrics).length
          ? { metrics, metrics_synced_at: new Date().toISOString(), metrics_window: null }
          : { metrics: {} };
      })(),
      ...(() => {
        const prior = priorById.get(c.id);
        const sameAddress = prior && prior.street === c.street && prior.zipcode === c.zipcode;
        return sameAddress ? { lat: prior.lat, lng: prior.lng } : { lat: null, lng: null };
      })(),
      synced_at: new Date().toISOString(),
    }));

    let metricsStored = rows.some((row) => Object.keys(row.metrics || {}).length);
    if (rows.length) {
      const save = (r2) => supabaseAdmin.from('realscout_contacts').upsert(r2, { onConflict: 'id' });
      let { error } = await save(rows);

      // add_realscout_metrics.sql has not been run yet. The counts are the new
      // part; the contacts are the part that matters, so they go in without
      // them rather than the whole sync failing over a column.
      if (error && (error.code === '42703' || error.code === 'PGRST204')) {
        const plain = rows.map(({ metrics, metrics_synced_at, metrics_window, ...rest }) => rest);
        ({ error } = await save(plain));
        metricsStored = false;
      }

      if (error) {
        console.error('realscout sync upsert error:', error);
        if (error.code === '42P01' || error.code === 'PGRST205') {
          return NextResponse.json({ ok: false, error: 'table_missing' });
        }
        return NextResponse.json({ ok: false, error: 'Could not save contacts.' }, { status: 500 });
      }
    }

    return NextResponse.json({
      ok: true,
      synced: rows.length,
      metricsStored,
      // What RealScout actually sent, so the screen can say whether there are
      // counts to filter on at all.
      metricKeys: [...new Set(rows.flatMap((row) => Object.keys(row.metrics || {})))].sort(),
      nextCursor: r.body.next_cursor || null,
      hasMore: !!r.body.has_more,
    });
  } catch (e) {
    console.error('realscout POST error:', e);
    return NextResponse.json({ ok: false, error: 'Server error.' }, { status: 500 });
  }
}

export async function GET(request) {
  try {
    const admin = await requireAdmin(request);
    if (!admin) return NextResponse.json({ ok: false, error: 'Unauthorized.' }, { status: 401 });

    const url = new URL(request.url);
    const action = url.searchParams.get('action') || 'me';

    // Every tag in use, with how many contacts carry it, so the filter can
    // offer a real list instead of asking the user to type tag text exactly.
    // Tags live in a jsonb array, which Postgres can't index for a cheap
    // DISTINCT, so they're tallied here over the (small) contact set.
    if (action === 'tags') {
      const { data, error } = await fetchAllPaginated(() =>
        supabaseAdmin.from('realscout_contacts').select('tags').order('id', { ascending: true }));
      if (error) {
        if (error.code === '42P01' || error.code === 'PGRST205') return NextResponse.json({ ok: false, error: 'table_missing' });
        console.error(error);
        return NextResponse.json({ ok: false, error: 'Query failed.' }, { status: 500 });
      }
      const counts = new Map();
      for (const row of data || []) {
        for (const t of row.tags || []) {
          if (typeof t === 'string' && t.trim()) counts.set(t, (counts.get(t) || 0) + 1);
        }
      }
      const tags = Array.from(counts, ([tag, count]) => ({ tag, count }))
        .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
      return NextResponse.json({ ok: true, tags });
    }

    if (action === 'me') {
      const r = await realscoutFetch('/me');
      if (!r.ok) return NextResponse.json({ ok: false, error: r.error, status: r.status });
      return NextResponse.json({ ok: true, account: r.body });
    }

    // The synced copy in Supabase — unlike RealScout's own endpoint this can
    // be filtered by street/city/ZIP, which is the whole point of syncing.
    if (action === 'synced') {
      const name = (url.searchParams.get('name') || '').trim();
      const address = (url.searchParams.get('address') || '').trim();
      const zips = (url.searchParams.get('zip') || '').trim().split(/[,\s]+/).filter(Boolean);
      const contactType = (url.searchParams.get('contact_type') || '').trim();
      const minScore = url.searchParams.get('min_score');
      const sort = url.searchParams.get('sort') || 'last_active_at';
      // Repeated ?tag= params rather than one comma-joined value: tag text is
      // free-form and some of it contains commas.
      const tags = url.searchParams.getAll('tag').filter(Boolean);
      const tagMode = url.searchParams.get('tag_mode') === 'all' ? 'all' : 'any';
      const escLike = (s) => s.replace(/[,()]/g, '');
      // 'yes' / 'no': whether this contact has been matched to a parcel in the
      // Main Database, by address or by email.
      const matchFilter = ['yes', 'no'].includes(url.searchParams.get('match')) ? url.searchParams.get('match') : '';
      // 'yes' / 'no': whether this contact is ALSO a Real Geeks lead. The two
      // systems share no id, so the join is the email address -- the one
      // field a person types the same way into both. Real Geeks keeps a
      // second email per lead (a spouse, usually), and that counts too.
      const rgParam = url.searchParams.get('on_realgeeks');
      const rgFilter = ['yes', 'no'].includes(rgParam) ? rgParam : '';

      const buildQuery = () => {
        let q = supabaseAdmin.from('v_realscout_contacts').select('*');
        if (name) q = q.or(`first_name.ilike.%${escLike(name)}%,last_name.ilike.%${escLike(name)}%,email.ilike.%${escLike(name)}%`);
        if (address) q = q.or(`street.ilike.%${escLike(address)}%,city.ilike.%${escLike(address)}%`);
        if (zips.length) q = q.in('zipcode', zips);
        if (contactType) q = q.eq('contact_type', contactType);
        if (minScore) q = q.gte('scout_score', Number(minScore));
        // "Has all of these" is a plain jsonb containment check. "Has any of
        // these" would need an or= list, whose grammar breaks on the commas
        // and parens that appear in tag text, so it's applied below instead.
        // JSON.stringify, not the bare array: supabase-js renders an array
        // argument as a Postgres array literal ({a,b}), which jsonb rejects.
        if (tags.length && tagMode === 'all') q = q.contains('tags', JSON.stringify(tags));
        // has_match is a column on v_realscout_contacts, so the database
        // answers it. Sending the matched ids in the URL was the first
        // attempt and does not survive 1,379 of them.
        if (matchFilter) q = q.eq('has_match', matchFilter === 'yes');
        // id as a tiebreak keeps paging stable — without it rows with equal
        // sort values can repeat or vanish across page boundaries.
        return q.order(sort, { ascending: false, nullsFirst: false }).order('id', { ascending: true });
      };

      const { data, error } = await fetchAllPaginated(buildQuery);
      if (error) {
        if (error.code === '42P01' || error.code === 'PGRST205') return NextResponse.json({ ok: false, error: 'table_missing' });
        console.error(error);
        return NextResponse.json({ ok: false, error: 'Query failed.' }, { status: 500 });
      }

      let contacts = data || [];
      if (tags.length && tagMode === 'any') {
        const want = new Set(tags);
        contacts = contacts.filter((c) => (c.tags || []).some((t) => want.has(t)));
      }

      // Which of these are on the Real Geeks list too. Two thousand leads is
      // three pages, so the set is built on every load rather than only when
      // the filter is on: the flag rides back on each contact, which is what
      // lets the screen mark the row as well as hide it.
      const rgEmails = await realGeeksEmails();
      if (rgEmails) {
        contacts = contacts.map((c) => ({
          ...c,
          on_realgeeks: !!(c.email && rgEmails.has(c.email.trim().toLowerCase())),
        }));
        if (rgFilter) contacts = contacts.filter((c) => c.on_realgeeks === (rgFilter === 'yes'));
      } else if (rgFilter) {
        // Better to say the filter did nothing than to return a list that
        // silently ignored it.
        return NextResponse.json({ ok: false, error: 'realgeeks_unavailable' });
      }

      const { count } = await supabaseAdmin.from('realscout_contacts').select('*', { count: 'exact', head: true });
      const newest = contacts.reduce((acc, r) => (r.synced_at > acc ? r.synced_at : acc), '');

      // Which parcel each contact matches, for the Match column. Looked up
      // only for the contacts actually being returned.
      const byLead = await matchesForLeads('realscout', contacts.map((c) => c.id));
      const withMatches = contacts.map((c) => ({ ...c, matches: byLead.get(c.id) || [] }));

      return NextResponse.json({
        ok: true,
        contacts: withMatches,
        // Two different numbers, and the screen shows both: `matched` is how
        // many the filters kept, `total` is how many are synced at all.
        matched: withMatches.length,
        total: count || 0,
        onRealGeeks: withMatches.filter((c) => c.on_realgeeks).length,
        lastSyncedAt: newest || null,
      });
    }

    // ---- what does RealScout actually send? ----
    //
    // The sync maps a fixed list of fields and silently drops the rest, so the
    // only way to know whether the email-open and homes-viewed counts are
    // reachable is to look at one live answer. Field names and types only: no
    // contact's name, email, phone or address is ever returned, and neither is
    // the token.
    if (action === 'probe_fields') {
      const r = await realscoutFetch('/contacts', new URLSearchParams({ limit: '3' }));
      if (!r.ok) return NextResponse.json({ ok: false, error: r.error, status: r.status });
      const body = r.body || {};
      const sample = (body.data || []).slice(0, 3);
      if (!sample.length) return NextResponse.json({ ok: false, error: 'RealScout returned no contacts to look at.' });

      // Merged across the three, so a field that happens to be null on the
      // first contact still shows up.
      const fields = new Map();
      for (const c of sample) {
        for (const [k, v] of Object.entries(c)) {
          const seen = fields.get(k) || { name: k, type: 'null', keys: null, value: undefined, stored: SYNCED_FIELDS.includes(k) };
          if (v !== null && v !== undefined) {
            seen.type = Array.isArray(v) ? 'array' : typeof v;
            if (seen.type === 'object') seen.keys = Object.keys(v);
            if ((typeof v === 'number' || typeof v === 'boolean') && METRIC_NAME.test(k)) seen.value = v;
          }
          fields.set(k, seen);
        }
      }
      const all = [...fields.values()].sort((a, b) => a.name.localeCompare(b.name));
      return NextResponse.json({
        ok: true,
        topLevel: Object.keys(body),
        contactsLookedAt: sample.length,
        fields: all,
        dropped: all.filter((f) => !f.stored).map((f) => f.name),
      });
    }

    return NextResponse.json({ ok: false, error: 'Unknown action.' }, { status: 400 });
  } catch (e) {
    console.error('realscout GET error:', e);
    return NextResponse.json({ ok: false, error: 'Server error.' }, { status: 500 });
  }
}
