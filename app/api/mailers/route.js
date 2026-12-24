import { NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../lib/supabase';
import { normalizeAddressKey } from '../../../lib/mls';

export const dynamic = 'force-dynamic';

// Who may read and write mailers. The same gate /api/farm uses: these rows are
// names and postal addresses, and Sez asked for them to stay behind the admin
// sign-in. Nothing in this file sends anything to anyone -- it records what was
// already put in the post.
// Copied from /api/farm deliberately, DEFAULT INCLUDED. Two different defaults
// would mean two different answers to "who is an admin" on two screens of the
// same database, and the one that is wrong would be the one nobody checks.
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

const farm = () => supabaseAdmin.schema('farm');

// One CSV line into fields. Handles the quoting a spreadsheet export uses: a
// quoted field may hold commas and doubled quotes.
function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out.map((v) => v.trim());
}

// The columns Sez's lists come with: Name, Address1, Address2, city, state,
// zip. Matched case-insensitively and loosely, because a print shop's export
// is not consistent about spacing or capitals.
const COLUMN_ALIASES = {
  name: ['name', 'recipient', 'recipient name', 'owner', 'owner name', 'full name'],
  address1: ['address1', 'address 1', 'address', 'street', 'address line 1', 'addressline1'],
  address2: ['address2', 'address 2', 'unit', 'apt', 'suite', 'address line 2', 'addressline2'],
  city: ['city', 'town'],
  state: ['state', 'st'],
  zip: ['zip', 'zipcode', 'zip code', 'postal', 'postal code', 'postalcode'],
};

function mapHeader(header) {
  const idx = {};
  header.forEach((raw, i) => {
    const h = String(raw || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
    for (const [field, names] of Object.entries(COLUMN_ALIASES)) {
      if (idx[field] == null && names.includes(h)) idx[field] = i;
    }
  });
  return idx;
}

// Street types, so "Trl", "Trls", "Trail" and "Trails" are one street and
// "Pkwy" and "PKY" are one parkway. The farm's own addresses disagree about
// these constantly -- the list says "13636 Pacifica Trls", the parcel says
// "13636 PACIFICA TRL" -- and sometimes the parcel drops the type altogether
// ("13818 Kerry" for "13818 Kerry Ln"). Matching on the exact string alone
// missed 381 of the 2,023 rows already on file.
const STREET_TYPES = new Set(['st', 'street', 'ave', 'av', 'avenue', 'rd', 'road', 'dr', 'drive',
  'ln', 'lane', 'ct', 'court', 'pl', 'place', 'way', 'cir', 'circle', 'blvd', 'boulevard',
  'ter', 'terrace', 'trl', 'trls', 'trail', 'trails', 'pkwy', 'pky', 'parkway', 'cv', 'cove',
  'pt', 'point', 'sq', 'square', 'row', 'walk', 'path', 'run', 'bend', 'loop', 'glen', 'park',
  'mesa', 'hts', 'heights', 'grn', 'green', 'gln', 'psge', 'passage', 'xing', 'crossing',
  'vw', 'view', 'rdg', 'ridge', 'crst', 'crest', 'hl', 'hill', 'hls', 'hills', 'cyn', 'canyon',
  'vly', 'valley', 'mnr', 'manor', 'gdns', 'gardens', 'plz', 'plaza', 'cmn', 'common',
  'bay', 'bnd', 'brg', 'knl', 'knoll', 'lndg', 'landing']);

// An address into the pieces that identify a home: house number, street name
// without its type, unit, ZIP. The unit is kept apart and never dropped --
// losing it is how a condo building's forty homes collapse into one.
function addressParts(line, zip) {
  const k = normalizeAddressKey(line, '');
  if (!k) return null;
  const words = k.split(' ').filter(Boolean);
  const num = words[0] || '';
  if (!/^[0-9]/.test(num)) return null;
  const rest = words.slice(1);
  let unit = '';
  if (rest.length && /^[0-9]+[a-z]?$/.test(rest[rest.length - 1])) unit = rest.pop();
  const core = [...rest];
  while (core.length > 1 && STREET_TYPES.has(core[core.length - 1])) core.pop();
  return { num, unit, core, zip: (zip || '').slice(0, 5), first: core[0] || '' };
}

// Three keys per home, strongest first. Every key remembers EVERY parcel it
// points at, because about 314 addresses in this farm carry two different real
// APNs; a key with more than one is reported as ambiguous rather than resolved
// to whichever the index happened to see first. Guessing there would file a
// mailer against the wrong house, which is worse than saying "decide this".
async function addressIndex() {
  // Read from parcel_map_points, the matview, not from mls_parcels_mapped.
  // The view costs about 2.9 s a page with the ZIP filter the farm needs, and
  // 30 pages of that is a minute and a half -- the first version of this timed
  // out before it had read half the farm. The matview answers a page in under
  // 300 ms, holds the same 29,902 homes, and is already scoped to the farm's
  // four ZIPs, so no ZIP filter is needed at all.
  // Which homes farm.mail_sends is actually allowed to point at. Its apn is a
  // foreign key to farm.properties(apn), and farm.properties holds 17,935 homes
  // while the map holds 29,902: 12,398 of the map's homes are not in it. A row
  // naming one of those would fail the whole insert, so they are matched for
  // display and saved with no home against them, which is reported rather than
  // hidden.
  const known = new Set();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin.schema('farm')
      .from('properties').select('apn').range(from, from + 999);
    if (error) throw error;
    for (const r of data || []) if (r.apn) known.add(r.apn);
    if (!data || data.length < 1000) break;
  }

  const exact = new Map();
  const noType = new Map();
  const firstWord = new Map();
  const add = (m, key, apn, address) => {
    if (!key) return;
    const hit = m.get(key);
    if (!hit) m.set(key, { apns: [apn], address });
    else if (!hit.apns.includes(apn)) hit.apns.push(apn);
  };
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin
      .from('parcel_map_points')
      .select('apn,address,zip')
      .range(from, from + 999);
    if (error) throw error;
    for (const r of data || []) {
      if (!r.apn || !r.address) continue;
      const zip = (r.zip || '').slice(0, 5);
      add(exact, normalizeAddressKey(r.address, zip), r.apn, r.address);
      const p = addressParts(r.address, zip);
      if (!p) continue;
      add(noType, [p.num, p.core.join(' '), p.unit, p.zip].join('|'), r.apn, r.address);
      add(firstWord, [p.num, p.first, p.unit, p.zip].join('|'), r.apn, r.address);
    }
    if (!data || data.length < 1000) break;
  }
  return { exact, noType, firstWord, known };
}

// A mailing-list row to a home, or an honest answer that it is not one home.
function matchRow(row, idx) {
  const zip = (row.zip || '').toString().trim().slice(0, 5);
  const line1 = (row.address1 || '').trim();
  const line2 = (row.address2 || '').trim();
  if (!line1) return { apn: null, how: 'no_address' };
  const full = line2 ? `${line1} ${line2}` : line1;

  const tries = [
    ['exact', idx.exact, normalizeAddressKey(full, zip)],
    ['exact', idx.exact, normalizeAddressKey(line1, zip)],
  ];
  const p = addressParts(full, zip) || addressParts(line1, zip);
  if (p) {
    tries.push(['street type ignored', idx.noType, [p.num, p.core.join(' '), p.unit, p.zip].join('|')]);
    tries.push(['first street word', idx.firstWord, [p.num, p.first, p.unit, p.zip].join('|')]);
  }

  for (const [how, map, key] of tries) {
    if (!key) continue;
    const hit = map.get(key);
    if (!hit) continue;
    if (hit.apns.length > 1) {
      return { apn: null, how: 'ambiguous', candidates: hit.apns.slice(0, 4), matched_address: hit.address };
    }
    const apn = hit.apns[0];
    // The home is real and this is it, but mail_sends cannot name it.
    if (!idx.known.has(apn)) {
      return { apn: null, how: 'home_not_in_properties', home_apn: apn, matched_address: hit.address };
    }
    return { apn, how, matched_address: hit.address };
  }
  return { apn: null, how: 'no_match' };
}

export async function GET(request) {
  const user = await requireAdmin(request);
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const { data: camps, error } = await farm()
    .from('campaigns').select('id,name,channel,send_date,vendor,notes,status,created_at')
    .order('send_date', { ascending: false });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  // How many went out on each, and how many addresses matched no home.
  const counts = new Map();
  for (let from = 0; ; from += 1000) {
    const { data, error: e2 } = await farm()
      .from('mail_sends').select('campaign_id,status,apn').range(from, from + 999);
    if (e2) break;
    for (const r of data || []) {
      const c = counts.get(r.campaign_id) || { sent: 0, other: 0, unmatched: 0 };
      if (r.status === 'sent') c.sent += 1; else c.other += 1;
      if (r.apn == null) c.unmatched += 1;
      counts.set(r.campaign_id, c);
    }
    if (!data || data.length < 1000) break;
  }

  return NextResponse.json({
    campaigns: (camps || []).map((c) => ({
      ...c,
      ...(counts.get(c.id) || { sent: 0, other: 0, unmatched: 0 }),
    })),
  });
}

export async function POST(request) {
  const user = await requireAdmin(request);
  if (!user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  let body;
  try { body = await request.json(); } catch { body = null; }
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'bad_request' }, { status: 400 });
  }

  // Correct a mailer's date. The four loaded now are approximate, which is why
  // Sez asked for this.
  if (body.action === 'set_date') {
    const id = String(body.id || '');
    const date = String(body.send_date || '');
    if (!id || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return NextResponse.json({ error: 'bad_date' }, { status: 400 });
    }
    const { error } = await farm().from('campaigns').update({ send_date: date }).eq('id', id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ ok: true });
  }

  // Read a pasted CSV and say what it would do. Nothing is written.
  if (body.action === 'preview' || body.action === 'save') {
    const csv = String(body.csv || '');
    const lines = csv.split(/\r?\n/).filter((l) => l.trim() !== '');
    if (lines.length < 2) {
      return NextResponse.json({ error: 'need_header_and_rows' }, { status: 400 });
    }
    const header = splitCsvLine(lines[0]);
    const idx = mapHeader(header);
    if (idx.address1 == null) {
      return NextResponse.json({
        error: 'no_address_column',
        header,
        looked_for: COLUMN_ALIASES.address1,
      }, { status: 400 });
    }

    let byKey;
    try { byKey = await addressIndex(); } catch (e) {
      return NextResponse.json({ error: 'index_failed', detail: e.message }, { status: 500 });
    }

    const at = (cols, field) => (idx[field] == null ? '' : (cols[idx[field]] || ''));
    const rows = [];
    for (const line of lines.slice(1)) {
      const cols = splitCsvLine(line);
      const row = {
        name: at(cols, 'name'),
        address1: at(cols, 'address1'),
        address2: at(cols, 'address2'),
        city: at(cols, 'city'),
        state: at(cols, 'state'),
        zip: at(cols, 'zip'),
      };
      if (!row.address1) continue;
      const hit = matchRow(row, byKey);
      rows.push({ ...row, apn: hit.apn, how: hit.how,
        matched_address: hit.matched_address || null, candidates: hit.candidates || null,
        home_apn: hit.home_apn || null });
    }

    const matched = rows.filter((r) => r.apn);
    const unmatched = rows.filter((r) => !r.apn);
    const ambiguous = rows.filter((r) => r.how === 'ambiguous');
    const notInProperties = rows.filter((r) => r.how === 'home_not_in_properties');

    if (body.action === 'preview') {
      return NextResponse.json({
        total: rows.length,
        matched: matched.length,
        unmatched: unmatched.length,
        ambiguous: ambiguous.length,
        not_in_properties: notInProperties.length,
        sample_not_in_properties: notInProperties.slice(0, 20),
        // How each match was made, so a list that only matches on the weakest
        // rule is obvious before it is saved.
        by_rule: matched.reduce((acc, r) => { acc[r.how] = (acc[r.how] || 0) + 1; return acc; }, {}),
        sample_ambiguous: ambiguous.slice(0, 20),
        header,
        columns_found: Object.keys(idx),
        // Enough of each to check the matching by eye before saving, not the
        // whole list: the point of the preview is to catch a column read wrong.
        sample_matched: matched.slice(0, 15),
        sample_unmatched: unmatched.slice(0, 50),
      });
    }

    // Save. The campaign first, then its rows -- including the unmatched ones,
    // with a null apn. Sez asked that none be dropped: an address that matches
    // no parcel was still mailed, and losing it would understate what went out.
    const name = String(body.name || '').trim();
    const channel = String(body.channel || '').trim();
    const sendDate = String(body.send_date || '');
    if (!name) return NextResponse.json({ error: 'need_name' }, { status: 400 });
    if (!['postcard', 'letter'].includes(channel)) {
      return NextResponse.json({ error: 'need_channel' }, { status: 400 });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(sendDate)) {
      return NextResponse.json({ error: 'need_date' }, { status: 400 });
    }

    const { data: camp, error: campErr } = await farm().from('campaigns').insert({
      name, channel, send_date: sendDate, // 'smhfc' and not the domain: farm.campaigns has a check constraint that
      // allows only 'kw' or 'smhfc', and the first version of this used the full
      // name, which would have failed every save.
      brand: 'smhfc',
      status: 'sent', vendor: String(body.vendor || '') || null,
      notes: String(body.notes || '') || null,
    }).select('id').single();
    if (campErr) return NextResponse.json({ error: campErr.message }, { status: 500 });

    const payload = rows.map((r) => ({
      campaign_id: camp.id,
      apn: r.apn,
      recipient_name: r.name || null,
      address_line: [r.address1, r.address2].filter(Boolean).join(' '),
      city: r.city || null,
      state: r.state || null,
      zip: (r.zip || '').slice(0, 10) || null,
      status: 'sent',
      segment: String(body.segment || '') || null,
    }));

    let written = 0;
    for (let i = 0; i < payload.length; i += 500) {
      const chunk = payload.slice(i, i + 500);
      const { error: rowErr } = await farm().from('mail_sends').insert(chunk);
      if (rowErr) {
        return NextResponse.json({
          error: 'rows_failed', detail: rowErr.message,
          campaign_id: camp.id, written,
        }, { status: 500 });
      }
      written += chunk.length;
    }

    return NextResponse.json({
      ok: true, campaign_id: camp.id, written,
      matched: matched.length, unmatched: unmatched.length,
    });
  }

  return NextResponse.json({ error: 'unknown_action' }, { status: 400 });
}
