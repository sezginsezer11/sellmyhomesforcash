import { NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../lib/supabase';
import { geocodeAddress } from '../../../lib/sheets';
import { matchesForLeads } from '../../../lib/leadmatch';
import { refreshParcelFlags } from '../../../lib/parcel-universe';
import { mergeCounts, isImportWindow } from '../../../lib/realscout/activity-import';
import { activityRow, newestOf, ACTION_LABELS,
  contactCounts, mergeContactCounts, clampWindow } from '../../../lib/realscout/activity';
import { alertRow, alertTotals } from '../../../lib/realscout/home-value-alerts';
import { resolveApnsByAddress } from '../../../lib/farm/resolve-apn';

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
  'additional_first_name', 'additional_last_name', 'additional_emails',
  'additional_mobile_phone', 'additional_home_phone', 'additional_work_phone',
  'emailable', 'email_issue',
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
    // `activity` is RealScout's own windowed counts, stored under the window
    // they were measured over by contactCounts -- flattening it here as well
    // would file the same numbers twice, once without a window.
    if (k === 'activity') continue;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      // One level down, for a shape like { email: { opens: 3 } }.
      for (const [k2, v2] of Object.entries(v)) take(`${k}.${k2}`, v2);
    } else {
      take(k, v);
    }
  }
  return out;
}

async function realscoutFetch(path, searchParams, opts = {}) {
  const token = process.env.REALSCOUT_API_TOKEN;
  if (!token) return { ok: false, status: 0, error: 'not_configured' };

  const url = new URL(REALSCOUT_BASE + path);
  if (searchParams) for (const [k, v] of searchParams.entries()) if (v) url.searchParams.set(k, v);

  // Purpose and Session-Id change nothing about the answer; they are what
  // RealScout support reads when asked what a run was doing, so every call
  // from here carries them.
  const headers = { Authorization: 'Bearer ' + token };
  if (opts.purpose) headers.Purpose = String(opts.purpose).slice(0, 500);
  if (opts.sessionId) headers['Session-Id'] = String(opts.sessionId).slice(0, 255);
  // A write can be retried after a timeout without applying twice.
  if (opts.idempotencyKey) headers['Idempotency-Key'] = String(opts.idempotencyKey).slice(0, 255);
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(url.toString(), {
      method: opts.method || 'GET',
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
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
    // What the contacts have actually done, read from RealScout's own
    // /activity feed rather than typed in from an export. One call walks a
    // few pages and hands the cursor back, because a year of history is more
    // than a serverless function has time for in one go.
    if (body.action === 'sync_activity') {
      const PAGES = 10;            // 10 x 100 rows a request
      const LIMIT = 100;
      const sessionId = String(body.sessionId || '').slice(0, 255) || undefined;
      let cursor = body.cursor ? String(body.cursor) : '';
      let from = body.from ? String(body.from) : '';

      // With no cursor this is the start of a run: pick up where the last one
      // stopped, less a day of overlap, so an event that arrived while the
      // previous run was reading is not stepped over. Falls back to a year.
      if (!cursor && !from) {
        const { data: state } = await supabaseAdmin
          .from('realscout_activity_sync').select('newest_seen').eq('id', 1).maybeSingle();
        const since = state?.newest_seen
          ? new Date(new Date(state.newest_seen).getTime() - 86400000)
          : new Date(Date.now() - 365 * 86400000);
        from = since.toISOString();
      }

      let stored = 0, read = 0, newest = null, pages = 0;
      for (let i = 0; i < PAGES; i += 1) {
        const params = new URLSearchParams({ limit: String(LIMIT) });
        if (cursor) params.set('cursor', cursor);
        else if (from) params.set('from', from);
        const r = await realscoutFetch('/activity', params, {
          sessionId, purpose: 'Sync contact activity into the agent\'s own admin for mailing-list selection',
        });
        if (!r.ok) {
          if (r.status === 429) {
            return NextResponse.json({ ok: true, stored, read, pages, cursor, from,
              done: false, paused: 'rate_limited', retryAfter: Number(r.retryAfter) || 30 });
          }
          if (r.status === 403) {
            return NextResponse.json({ ok: false, error: 'The API token is not allowed to read activity (needs the contacts:read scope).' }, { status: 400 });
          }
          return NextResponse.json({ ok: false, error: r.error?.message || 'RealScout refused the activity request.', status: r.status }, { status: 400 });
        }
        pages += 1;
        const items = Array.isArray(r.body?.data) ? r.body.data : [];
        read += items.length;
        const rows = items.map(activityRow).filter(Boolean);
        if (rows.length) {
          const { error } = await supabaseAdmin.from('realscout_activity')
            .upsert(rows.map((row) => ({ ...row, synced_at: new Date().toISOString() })), { onConflict: 'id' });
          if (error) {
            if (error.code === '42P01' || error.code === 'PGRST205') {
              return NextResponse.json({ ok: false, error: 'activity_table_missing' });
            }
            return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
          }
          stored += rows.length;
          const n = newestOf(rows);
          if (n && (!newest || n > newest)) newest = n;
        }
        cursor = r.body?.next_cursor || '';
        if (!r.body?.has_more || !cursor) break;
      }

      const done = !cursor;
      if (done) {
        // A home report view is what "Home value interest" reads, so the
        // stored flag has to follow this sync. At the end of a finished run
        // only: the loop above stores a page at a time, and rebuilding after
        // each page would cost more than the sync itself.
        await refreshParcelFlags();
        // Only moved at the end of a run: stopping halfway and recording the
        // newest row seen so far would skip everything older still unread.
        const { data: prev } = await supabaseAdmin
          .from('realscout_activity_sync').select('newest_seen,rows_stored').eq('id', 1).maybeSingle();
        const best = [prev?.newest_seen, newest, body.newest].filter(Boolean).sort().pop() || null;
        await supabaseAdmin.from('realscout_activity_sync').upsert({
          id: 1, last_run_at: new Date().toISOString(), newest_seen: best,
          rows_stored: Number(prev?.rows_stored || 0) + stored,
        }, { onConflict: 'id' });
      }
      return NextResponse.json({ ok: true, stored, read, pages, done,
        cursor: done ? '' : cursor, from, newest: newest || body.newest || null });
    }

    // The home value report each contact is signed up for, read from
    // RealScout and stored so it can be acted on later. Sez's case: a contact
    // who gets a monthly report and never opens anything should be moved to
    // quarterly. The schedule is here; whether they open anything is already
    // in realscout_activity from sync_activity, so the two together answer it.
    //
    // Read-only. Nothing in this branch writes to RealScout -- changing a
    // schedule is a thing Sez does in RealScout himself.
    if (body.action === 'sync_home_value_alerts') {
      const PAGES = 10;            // 10 x 100 alerts a request
      const LIMIT = 100;
      const sessionId = String(body.sessionId || '').slice(0, 255) || undefined;
      let cursor = body.cursor ? String(body.cursor) : '';

      let stored = 0, read = 0, pages = 0, placed = 0, unplaceable = 0;
      // Anything the parcel lookup wanted to say, said once however many
      // pages it ran over.
      const lookupNotes = [];
      try {
      for (let i = 0; i < PAGES; i += 1) {
        const params = new URLSearchParams({ limit: String(LIMIT) });
        if (cursor) params.set('cursor', cursor);
        const r = await realscoutFetch('/home-value-alerts', params, {
          sessionId,
          purpose: "Read each contact's home value report schedule into the agent's own admin, to review who gets reports they never open",
        });
        if (!r.ok) {
          if (r.status === 429) {
            return NextResponse.json({ ok: true, stored, read, pages, cursor,
              done: false, paused: 'rate_limited', retryAfter: Number(r.retryAfter) || 30 });
          }
          if (r.status === 403) {
            return NextResponse.json({ ok: false, error: 'The API token is not allowed to read home value alerts (needs the home_value_alerts:read scope). Add the scope to the token on RealScout\'s Integrations page, then run this again.' }, { status: 400 });
          }
          return NextResponse.json({ ok: false, error: r.error?.message || 'RealScout refused the home value alert request.', status: r.status }, { status: 400 });
        }
        pages += 1;
        const items = Array.isArray(r.body?.data) ? r.body.data : [];
        read += items.length;
        const rows = items.map(alertRow).filter(Boolean);

        if (rows.length) {
          // One lookup for the whole page rather than one per alert. The
          // resolver prefers the county's own address points and falls back
          // to MLS; where an address matches several parcels it picks one of
          // them, which is the same ambiguity the owner data has at condo and
          // townhome blocks, so a placed APN is a lead and not a proof.
          const keys = [...new Set(rows.map((x) => x.address_key).filter(Boolean))];
          // resolveApnsByAddress answers { found, sources, note } -- `found`
          // is the Map, and the other two say how it got there. Reading the
          // answer itself as the Map is what broke the first run of this
          // sync: it threw a TypeError on the first page, every time.
          let byKey = new Map();
          if (keys.length) {
            try {
              const look = await resolveApnsByAddress(keys);
              if (look?.found instanceof Map) byKey = look.found;
              if (look?.note && !lookupNotes.includes(look.note)) lookupNotes.push(look.note);
            } catch (e) {
              const msg = 'Addresses could not be matched to parcels (' + (e?.message || 'lookup failed') + '), so these alerts were stored without one.';
              if (!lookupNotes.includes(msg)) lookupNotes.push(msg);
            }
          }
          for (const row of rows) {
            const apn = row.address_key ? (byKey.get(row.address_key) || null) : null;
            row.resolved_apn = apn;
            if (apn) placed += 1; else unplaceable += 1;
          }

          const { error } = await supabaseAdmin.from('realscout_home_value_alerts')
            .upsert(rows.map((row) => ({ ...row, synced_at: new Date().toISOString() })),
                    { onConflict: 'id' });
          if (error) {
            if (error.code === '42P01' || error.code === 'PGRST205') {
              return NextResponse.json({ ok: false, error: 'hv_alert_table_missing' });
            }
            return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
          }
          stored += rows.length;
        }

        cursor = r.body?.next_cursor || '';
        if (!r.body?.has_more || !cursor) break;
      }

      const done = !cursor;
      // The counts Sez can hold against his own screen, read back from the
      // table rather than from this run, so a resumed sync still reports the
      // whole picture instead of the last ten pages of it.
      let totals = null;
      if (done) {
        const { data: all } = await supabaseAdmin
          .from('realscout_home_value_alerts').select('schedule,disabled');
        totals = alertTotals(all || []);
        await supabaseAdmin.from('realscout_hv_alert_sync').upsert({
          id: 1, cursor: null, last_run_at: new Date().toISOString(),
          last_full_at: new Date().toISOString(), seen: totals.total,
        }, { onConflict: 'id' });
      } else {
        await supabaseAdmin.from('realscout_hv_alert_sync').upsert({
          id: 1, cursor, last_run_at: new Date().toISOString(),
        }, { onConflict: 'id' });
      }

      return NextResponse.json({ ok: true, stored, read, pages, placed, unplaceable,
        done, cursor: done ? '' : cursor, totals,
        notes: lookupNotes.length ? lookupNotes : undefined });
      } catch (e) {
        // Said out loud rather than folded into the generic "Server error."
        // below. The first run of this sync failed on a one-line mistake and
        // the screen could only say "server error", which cost a round trip
        // to find out what a sentence would have told us.
        console.error('realscout sync_home_value_alerts error:', e);
        return NextResponse.json({ ok: false,
          error: 'The home value report sync stopped: ' + (e?.message || String(e))
            + (stored ? ` (${stored} stored before it stopped)` : ''),
        }, { status: 500 });
      }
    }

    // Counting what was stored into the per-window numbers the filter bar
    // reads. One statement in the database; see add_realscout_activity.sql.
    if (body.action === 'rollup_activity') {
      const { data, error } = await supabaseAdmin.rpc('realscout_rollup_activity');
      if (error) {
        if (error.code === '42883' || error.code === 'PGRST202') {
          return NextResponse.json({ ok: false, error: 'activity_table_missing' });
        }
        return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
      }
      const row = Array.isArray(data) ? data[0] : data;
      return NextResponse.json({ ok: true,
        updated: Number(row?.contacts_with_activity || 0),
        cleared: Number(row?.contacts_cleared || 0) });
    }

    // Tagging contacts in RealScout itself, so a list chosen here shows up
    // there. 100 contacts and 20 tags a call is RealScout's limit; the
    // browser loops. The key makes a retry safe after a timeout.
    if (body.action === 'push_tags') {
      const mode = body.mode === 'remove' ? 'remove' : 'add';
      const ids = (Array.isArray(body.ids) ? body.ids : []).map(String).filter(Boolean);
      const tags = (Array.isArray(body.tags) ? body.tags : [])
        .map((t) => String(t).trim()).filter(Boolean);
      if (!ids.length) return NextResponse.json({ ok: false, error: 'No contacts to tag.' }, { status: 400 });
      if (!tags.length) return NextResponse.json({ ok: false, error: 'No tag name given.' }, { status: 400 });
      if (ids.length > 100) return NextResponse.json({ ok: false, error: 'At most 100 contacts in one request.' }, { status: 400 });
      if (tags.length > 20) return NextResponse.json({ ok: false, error: 'At most 20 tags in one request.' }, { status: 400 });

      const r = await realscoutFetch(`/contacts/tags/${mode}`, undefined, {
        method: 'POST',
        body: { ids, tags },
        idempotencyKey: String(body.idempotencyKey || '').slice(0, 255) || undefined,
        sessionId: String(body.sessionId || '').slice(0, 255) || undefined,
        purpose: `${mode === 'add' ? 'Tag' : 'Untag'} contacts chosen in the agent's own admin for a direct-mail list`,
      });
      if (!r.ok) {
        if (r.status === 403) {
          return NextResponse.json({ ok: false, error: 'The API token is not allowed to change contacts (needs the contacts:write scope, set on RealScout\'s Integrations page).' }, { status: 400 });
        }
        if (r.status === 429) {
          return NextResponse.json({ ok: false, error: 'RealScout is rate limiting; wait and try again.', retryAfter: Number(r.retryAfter) || 30 }, { status: 429 });
        }
        return NextResponse.json({ ok: false, error: r.error?.message || 'RealScout refused the tag change.', status: r.status }, { status: 400 });
      }

      // RealScout answers with each contact as it now stands, so the local
      // copy is corrected from the response rather than from what was asked
      // for -- a contact RealScout left out is one it does not have.
      const back = Array.isArray(r.body?.contacts) ? r.body.contacts : [];
      let saved = 0;
      if (back.length) {
        const { error } = await supabaseAdmin.from('realscout_contacts')
          .upsert(back.map((c) => ({ id: String(c.id), tags: c.tags || [] })), { onConflict: 'id' });
        if (!error) saved = back.length;
      }
      return NextResponse.json({ ok: true, mode, changed: back.length, saved,
        missing: ids.filter((id) => !back.some((c) => String(c.id) === id)).length,
        replayed: false });
    }

    if (body.action === 'import_activity') {
      const window = String(body.window || '');
      if (!isImportWindow(window)) {
        return NextResponse.json({ ok: false, error: 'Pick which time frame this export covers.' }, { status: 400 });
      }
      const incoming = Array.isArray(body.rows) ? body.rows : [];
      if (!incoming.length) return NextResponse.json({ ok: false, error: 'The file had no rows to import.' }, { status: 400 });
      if (incoming.length > 600) {
        return NextResponse.json({ ok: false, error: 'Too many rows in one request.' }, { status: 400 });
      }

      // The browser has every contact on screen already, so it does the
      // matching and sends ids. This only has to read the metrics it is about
      // to merge into -- a few hundred rows, not the whole table -- which is
      // what keeps a full import inside the request timeout.
      const ids = [...new Set(incoming.map((r) => r.id).filter(Boolean))];
      if (!ids.length) return NextResponse.json({ ok: true, window, matched: 0, counts: [] });

      const { data: current, error: readErr } = await supabaseAdmin
        .from('realscout_contacts').select('id, metrics').in('id', ids);
      if (readErr) {
        if (readErr.code === '42P01' || readErr.code === 'PGRST205') return NextResponse.json({ ok: false, error: 'table_missing' });
        if (readErr.code === '42703' || readErr.code === 'PGRST204') return NextResponse.json({ ok: false, error: 'metrics_missing' });
        console.error(readErr);
        return NextResponse.json({ ok: false, error: 'Query failed.' }, { status: 500 });
      }
      const metricsById = new Map((current || []).map((c) => [c.id, c.metrics]));

      const stamp = new Date().toISOString();
      const updates = [];
      for (const row of incoming) {
        // An id the browser sent that is not in the table means the contact
        // went away between the page loading and the upload: skipped, never
        // inserted, since a row with counts and no name helps nobody.
        if (!row.id || !metricsById.has(row.id)) continue;
        updates.push({
          id: row.id,
          metrics: mergeCounts(metricsById.get(row.id), row.counts, window),
          metrics_synced_at: stamp,
          metrics_window: window,
        });
      }

      if (updates.length) {
        const { error } = await supabaseAdmin
          .from('realscout_contacts').upsert(updates, { onConflict: 'id' });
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

    // include=activity is what makes RealScout send the counts at all: without
    // it the reply carries none, which is the reason a probe of the response
    // found nothing to capture. window_days is how far back they count, and
    // RealScout caps it at 90, so a run covers one window and the page asks
    // for the windows it wants one after another.
    const window = clampWindow(body.window ?? 90);
    const params = new URLSearchParams({
      limit: '100', sort: 'created_at', order: 'DESC',
      include: 'activity', window_days: String(window),
    });
    if (body.cursor) params.set('cursor', body.cursor);

    const r = await realscoutFetch('/contacts', params, {
      sessionId: String(body.sessionId || '').slice(0, 255) || undefined,
      purpose: `Sync contacts and their last ${window} days of counts into the agent's own admin`,
    });
    if (!r.ok) return NextResponse.json({ ok: false, error: r.error, status: r.status, retryAfter: r.retryAfter });

    // Carry already-geocoded coordinates forward, but only while the address
    // they were derived from is unchanged — otherwise leave them null so the
    // backfill re-geocodes. Written explicitly rather than relying on the
    // upsert to leave absent columns alone.
    const incoming = r.body.data || [];
    const { data: existing } = await supabaseAdmin
      .from('realscout_contacts')
      .select('id, street, zipcode, lat, lng, metrics')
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
      // The second person on the contact, and their addresses. RealScout sends
      // these on this same call and the sync used to drop them, which is how
      // somebody already covered here could look absent: only the primary
      // address was ever compared.
      additional_first_name: c.additional_first_name ?? null,
      additional_last_name: c.additional_last_name ?? null,
      additional_emails: Array.isArray(c.additional_emails)
        ? c.additional_emails.filter((e) => typeof e === 'string' && e.trim()).map((e) => e.trim())
        : [],
      additional_mobile_phone: c.additional_mobile_phone ?? null,
      additional_home_phone: c.additional_home_phone ?? null,
      additional_work_phone: c.additional_work_phone ?? null,
      // RealScout's own word on whether this address still delivers.
      emailable: typeof c.emailable === 'boolean' ? c.emailable : null,
      email_issue: c.email_issue ?? null,
      ...(() => {
        // Three things land in metrics and none may clear another: the score
        // changes that ride on every contact, the counts for this window, and
        // the per-window totals rolled up from the /activity feed. So this
        // merges into what is already stored instead of replacing it.
        const prior = priorById.get(c.id);
        const counts = contactCounts(c, window);
        const merged = mergeContactCounts(
          { ...(prior?.metrics || {}), ...collectMetrics(c) }, counts, window);
        return Object.keys(merged).length
          ? { metrics: merged, metrics_synced_at: new Date().toISOString(), metrics_window: `${window}d` }
          : { metrics: {} };
      })(),
      ...(() => {
        const prior = priorById.get(c.id);
        const sameAddress = prior && prior.street === c.street && prior.zipcode === c.zipcode;
        return sameAddress ? { lat: prior.lat, lng: prior.lng } : { lat: null, lng: null };
      })(),
      synced_at: new Date().toISOString(),
    }));

    // The day-by-day record. Only a window of one day is a day: anything
    // wider overlaps the day before it and could not be added up, which is
    // the whole point of keeping these. So a 30-, 60- or 90-day pass writes
    // nothing here and the run is unaffected.
    //
    // RealScout serves no history, so this can only ever start from the first
    // run. Until enough days have accumulated the filters keep using the
    // stored 30/60/90 totals and say so; these rows are what will let a typed
    // 180 one day be a real count rather than a rounded one.
    let dailyStored = 0;
    if (window === 1 && incoming.length) {
      const today = new Date().toISOString().slice(0, 10);
      const daily = incoming.filter((c) => c.id && c.activity && typeof c.activity === 'object')
        .map((c) => {
          const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
          return {
            contact_id: c.id,
            captured_on: today,
            alert_opens: n(c.activity.alert_opens),
            alert_clicks: n(c.activity.alert_clicks),
            emails_received: n(c.activity.emails_received),
            window_days: 1,
            captured_at: new Date().toISOString(),
          };
        })
        // A contact RealScout sent no numbers for is left out rather than
        // written as nought: absent and "none that day" are different, and
        // a nought here would be summed as fact.
        .filter((d) => d.alert_opens != null || d.alert_clicks != null);
      if (daily.length) {
        const { error: dErr } = await supabaseAdmin
          .from('realscout_contact_daily')
          .upsert(daily, { onConflict: 'contact_id,captured_on' });
        // The contacts are the part that matters. A missing table or column
        // means add_realscout_contact_daily.sql has not been run; the sync
        // carries on and says so rather than failing over the new part.
        if (dErr) console.error('realscout daily capture:', dErr.message);
        else dailyStored = daily.length;
      }
    }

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
      // How many day rows this pass wrote. Nought on a 30/60/90 pass, which
      // is correct and not a failure.
      dailyStored,
      // What RealScout actually sent, so the screen can say whether there are
      // counts to filter on at all.
      metricKeys: [...new Set(rows.flatMap((row) => Object.keys(row.metrics || {})))].sort(),
      nextCursor: r.body.next_cursor || null,
      hasMore: !!r.body.has_more,
    });
  } catch (e) {
    console.error('realscout POST error:', e);
    // The message, not just "Server error.". Everything past requireAdmin is
    // Sez looking at his own data, and a bare "server error" sent us hunting
    // through logs for what one sentence would have said.
    return NextResponse.json({ ok: false,
      error: 'Server error: ' + (e?.message || String(e)) }, { status: 500 });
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

      // The home value report a contact is signed up for. Three separate
      // questions, because they are asked separately: does this contact get
      // one at all, is it sending or paused, and how often.
      //
      // Sez's reason for wanting these: a contact who gets a monthly report
      // and opens nothing should be moved to quarterly. That is "schedule
      // MONTHLY" here, next to the opens the activity filters already carry.
      const hvParam = url.searchParams.get('hv_alert');
      const hvFilter = ['yes', 'no'].includes(hvParam) ? hvParam : '';
      const hvStateParam = url.searchParams.get('hv_state');
      const hvState = ['active', 'manual'].includes(hvStateParam) ? hvStateParam : '';
      // Repeated param: several schedules mean any of them, the way the other
      // multi-picks on this page read.
      const hvSchedules = url.searchParams.getAll('hv_schedule')
        .map((v) => String(v).toUpperCase()).filter(Boolean);

      const buildQuery = () => {
        let q = supabaseAdmin.from('v_realscout_contacts').select('*');
        if (name) q = q.or(`first_name.ilike.%${escLike(name)}%,last_name.ilike.%${escLike(name)}%,email.ilike.%${escLike(name)}%`);
        if (address) q = q.or(`street.ilike.%${escLike(address)}%,city.ilike.%${escLike(address)}%`);
        // 92130 and 92130-4411 are the same ZIP. 33 contacts carry the +4,
        // 28 of them in 92130, so an exact match quietly loses them from
        // every 92130 list -- matched on the first five digits instead.
        // A ZIP written with a minus in front excludes it, which is how
        // "everywhere except 92130" gets asked for.
        if (zips.length) {
          const inc = zips.filter((z) => !z.startsWith('-')).map((z) => z.replace(/\D/g, '').slice(0, 5)).filter(Boolean);
          const exc = zips.filter((z) => z.startsWith('-')).map((z) => z.replace(/\D/g, '').slice(0, 5)).filter(Boolean);
          if (inc.length) q = q.or(inc.map((z) => `zipcode.like.${z}*`).join(','));
          for (const z of exc) q = q.not('zipcode', 'like', `${z}%`);
        }
        if (contactType) q = q.eq('contact_type', contactType);
        if (minScore) q = q.gte('scout_score', Number(minScore));
        // Counted in the view, so the database answers these the same way it
        // answers the rest -- which rows, how many, and in what order -- and
        // the total describes the contacts the filter actually kept.
        if (hvFilter === 'yes') q = q.gt('hv_alert_count', 0);
        if (hvFilter === 'no') q = q.eq('hv_alert_count', 0);
        if (hvState === 'active') q = q.gt('hv_active_count', 0);
        if (hvState === 'manual') q = q.gt('hv_manual_count', 0);
        if (hvSchedules.length) q = q.overlaps('hv_schedules', hvSchedules);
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
    // Hunts for the activity counts rather than asking anyone to export them.
    //
    // RealScout's own screen computes Email Opens, Clicks and Homes Viewed, so
    // something serves them. /contacts does not. A list endpoint commonly
    // trims what its detail endpoint returns, activity often lives on a path
    // of its own, and a timeframe is usually a query parameter -- so this
    // tries all three, read-only, and reports where numbers turned up.
    //
    // Field names and counts only, as with probe_fields: no contact details
    // come back and the token never leaves the server.
    if (action === 'probe_activity') {
      const base = await realscoutFetch('/contacts', new URLSearchParams({ limit: '1' }));
      if (!base.ok) return NextResponse.json({ ok: false, error: base.error, status: base.status });
      const first = (base.body?.data || [])[0];
      if (!first?.id) return NextResponse.json({ ok: false, error: 'RealScout returned no contact to probe with.' });

      const baseline = new Set(Object.keys(first));
      const id = encodeURIComponent(first.id);

      // Every number found anywhere in an answer, however deeply nested, with
      // the path it was found at -- the point is to discover shapes nobody
      // here has guessed, so nothing is assumed about the nesting.
      const numbersIn = (value, path = '', out = {}, depth = 0) => {
        if (depth > 4 || value == null) return out;
        if (typeof value === 'number' && Number.isFinite(value)) { out[path || 'value'] = value; return out; }
        if (Array.isArray(value)) { value.slice(0, 3).forEach((v, i) => numbersIn(v, `${path}[${i}]`, out, depth + 1)); return out; }
        if (typeof value === 'object') {
          for (const [k, v] of Object.entries(value)) numbersIn(v, path ? `${path}.${k}` : k, out, depth + 1);
        }
        return out;
      };

      const attempts = [
        // A detail endpoint usually returns more than the list it came from.
        { what: 'one contact on its own', path: `/contacts/${id}` },
        // Activity as a resource of its own, under the contact and above it.
        { what: 'activity under the contact', path: `/contacts/${id}/activities` },
        { what: 'activity (singular) under the contact', path: `/contacts/${id}/activity` },
        { what: 'events under the contact', path: `/contacts/${id}/events` },
        { what: 'stats under the contact', path: `/contacts/${id}/stats` },
        { what: 'email activity under the contact', path: `/contacts/${id}/email_activity` },
        { what: 'activities collection', path: '/activities' },
        { what: 'events collection', path: '/events' },
        // A timeframe, which is what RealScout's own screen calls it.
        { what: 'contacts with activity_timeframe', path: '/contacts', params: { limit: '1', activity_timeframe: '30' } },
        { what: 'contacts with timeframe', path: '/contacts', params: { limit: '1', timeframe: '30' } },
        { what: 'contacts with days', path: '/contacts', params: { limit: '1', days: '30' } },
        { what: 'contacts with include=activity', path: '/contacts', params: { limit: '1', include: 'activity' } },
        { what: 'contacts with include=stats', path: '/contacts', params: { limit: '1', include: 'stats' } },
        { what: 'contacts with expand=activity', path: '/contacts', params: { limit: '1', expand: 'activity' } },
      ];

      const tried = [];
      for (const a of attempts) {
        const r = await realscoutFetch(a.path, a.params ? new URLSearchParams(a.params) : undefined);
        if (!r.ok) {
          tried.push({ what: a.what, path: a.path, status: r.status, ok: false });
          // Backing off on a rate limit rather than hammering through the rest.
          if (r.status === 429) { tried.push({ what: 'stopped early', path: '', status: 429, ok: false }); break; }
          continue;
        }
        // What came back that /contacts?limit=1 did not already give us.
        const body = r.body;
        const sample = Array.isArray(body?.data) ? body.data[0] : (body?.data ?? body);
        const numbers = numbersIn(sample);
        const fresh = Object.entries(numbers)
          .filter(([k]) => !baseline.has(k.split('.')[0].split('[')[0]))
          .slice(0, 40);
        tried.push({
          what: a.what,
          path: a.path + (a.params ? '?' + new URLSearchParams(a.params).toString() : ''),
          status: r.status,
          ok: true,
          topLevel: body && typeof body === 'object' ? Object.keys(body).slice(0, 12) : [],
          newNumbers: Object.fromEntries(fresh),
        });
      }

      const wins = tried.filter((t) => t.ok && Object.keys(t.newNumbers || {}).length);
      return NextResponse.json({
        ok: true,
        baselineFields: [...baseline].sort(),
        tried,
        verdict: wins.length
          ? `Numbers RealScout does not send on /contacts turned up at: ${wins.map((w) => w.path).join(', ')}`
          : 'Nothing new. Every path and parameter tried gave back what /contacts already gives, or refused.',
      });
    }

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
