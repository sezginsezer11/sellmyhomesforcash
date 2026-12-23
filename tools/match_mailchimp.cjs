#!/usr/bin/env node
// Which parcels have someone in the Mailchimp audience?
//
//   node tools/match_mailchimp.cjs ~/Downloads/audience_export_b2ea23ca5d
//   node tools/match_mailchimp.cjs <dir> --dry-run
//
// Mailchimp is not synced into Supabase the way RealScout and Real Geeks are,
// so this reads an audience export straight off disk and stores only the
// answer: which parcel, which member, how it matched, and what their status
// was in that export. No names, phones, birthdays or marketing fields are
// copied -- the audience itself stays in Mailchimp.
//
// Matched the same two ways the lead matcher matches a RealScout contact or a
// Real Geeks lead (lib/leadmatch.js). normalizeAddressKey() is imported from
// lib/mls.js rather than copied -- it is the one function that MUST agree,
// since it is what fills mls_listings.address_key and
// sangis_address_points.address_key, and an address that keys one way during
// an MLS upload and another way here would be two different homes.
//
// The county-then-MLS lookup under it is mirrored from
// lib/farm/resolve-apn.js rather than imported: that module reaches its own
// imports without file extensions, which Next resolves and plain Node does
// not, and giving a shared library a new import style for the sake of a
// command-line tool is the wrong way round. Mirrored means the same two
// tables in the same order for the same reason -- the county knows every
// parcel including the never-listed ones, the MLS covers a few addresses the
// county export misses. If that order ever changes there, change it here.
//
// The two rules:
//
//   address  the member's own street address, normalised by
//            normalizeAddressKey() and resolved to an APN against the county's
//            address points, then the MLS. Street AND ZIP or nothing: one
//            street name can exist in two cities, and a wrong pairing puts
//            the wrong person on a parcel.
//   email    the member's email found against a home in ANY record that ties
//            an email to an APN -- "this member is on record as an owner of
//            this home". Catches the absentee owner whose own address is
//            somewhere else entirely. Four sources, in the order they are
//            trusted: owner emails from title, owner emails from PropStream,
//            a RealScout contact or home value alert, a Real Geeks lead.
//            Reading only the first of those is what made the 22 December run
//            miss PropStream's 5,376 owner emails -- they landed in the same
//            table sixteen hours after the match ran.
//
// Both rules can fire for one member, and that is a true answer rather than a
// conflict: they live in one home and own two others.
//
// Then the sale check. A tie says where somebody was, and a house outlives
// that: the seller who moved out in 2024 still has 123 Main St in Mailchimp,
// and matching on it ties them to a home that is now somebody else's. So
// every tie carries the last date we have any evidence for it --
// LAST_CHANGED for an address, the load date of the owner record for an email
// -- and if the MLS has the home closing a sale AFTER that date, the tie is
// flagged past_owner. Sez's rule is mark, never delete: the row stays, and
// whoever picks people to write to leaves the flagged ones out. His MLS data
// is the authority here, over PropStream's idea of who owns the place.
//
// Re-runnable. Everything from the named export date is replaced, so a fresh
// export corrects what the last one said rather than piling up beside it.

const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
process.loadEnvFile(path.join(root, '.env.local'));
const { createClient } = require(path.join(root, 'node_modules/@supabase/supabase-js'));
const Papa = require(path.join(root, 'node_modules/papaparse'));

const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const farm = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY,
  { db: { schema: 'farm' } });

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('--'));
const dryRun = args.includes('--dry-run');
if (!dir) {
  console.error('Usage: node tools/match_mailchimp.cjs <audience-export-dir> [--dry-run]');
  process.exit(2);
}

// Mailchimp names each file for the status it holds, which is the only place
// the status is recorded -- there is no column for it inside the file.
const STATUS_FILES = [
  ['subscribed', /^subscribed_email.*\.csv$/i],
  ['unsubscribed', /^unsubscribed_email.*\.csv$/i],
  ['cleaned', /^cleaned_email.*\.csv$/i],
];

// The export writes one "Address" string with its parts run together and
// separated by runs of spaces: "<street>  <city>  <state>  <zip>  <country>".
// Split on two-or-more spaces and find the part that is a ZIP; anything less
// certain than that is left unmatched rather than guessed at.
function streetAndZip(address) {
  const parts = (address || '').split(/\s{2,}/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const zipAt = parts.findIndex((p) => /^\d{5}(-\d{4})?$/.test(p));
  if (zipAt < 1) return null;
  const street = parts[0];
  const zip = parts[zipAt].slice(0, 5);
  if (!street || !/\d/.test(street)) return null;   // a street with no number is not an address
  return { street, zip };
}

// Mirrors lib/farm/resolve-apn.js -- see the note at the top of this file.
const apnKey = (v) => (v || '').toString().replace(/\D/g, '');
const chunked = (arr, n = 200) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

// Mailchimp writes "2024-03-05 14:22:01"; anything unparseable is no date at
// all rather than a guess, because a wrong date here either flags a current
// owner as gone or lets a past one through.
function asDate(v) {
  const s = String(v || '').trim();
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[0];
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

async function resolveApnsByAddress(addressKeys) {
  const found = new Map();
  const sources = { sangis: 0, mls: 0 };
  const keys = [...new Set(addressKeys.filter(Boolean))];
  if (!keys.length) return { found, sources, note: null };

  let note = null;
  for (const part of chunked(keys)) {
    const { data, error } = await sb
      .from('sangis_address_points').select('address_key,apn').in('address_key', part);
    if (error) {
      note = error.code === '42P01'
        ? 'The SanGIS address points are not loaded, so addresses were matched against the MLS only.'
        : 'SanGIS lookup unavailable (' + error.message + ') — matched against the MLS only.';
      break;
    }
    for (const r of data || []) {
      const apn = apnKey(r.apn);
      if (apn && r.address_key && !found.has(r.address_key)) {
        found.set(r.address_key, { apn, via: 'county address points' }); sources.sangis++;
      }
    }
  }

  const stillMissing = keys.filter((k) => !found.has(k));
  for (const part of chunked(stillMissing)) {
    const { data, error } = await sb
      .from('mls_listings').select('address_key,apn_normalized')
      .in('address_key', part).not('apn_normalized', 'is', null);
    if (error) break;
    for (const r of data || []) {
      const apn = apnKey(r.apn_normalized);
      if (apn && r.address_key && !found.has(r.address_key)) {
        found.set(r.address_key, { apn, via: 'MLS address' }); sources.mls++;
      }
    }
  }
  return { found, sources, note };
}

(async () => {
  const { normalizeAddressKey } = await import(path.join(root, 'lib/mls.js'));

  // ---- read the export ----
  const members = [];
  let exportedOn = null;
  for (const [status, pattern] of STATUS_FILES) {
    const file = fs.readdirSync(dir).find((f) => pattern.test(f));
    if (!file) { console.log(`  (no ${status} file in that export)`); continue; }
    const full = path.join(dir, file);
    // The export carries no date inside it, so the file's own date is what
    // names this export. Stated in the output, not guessed at silently.
    const mtime = fs.statSync(full).mtime.toISOString().slice(0, 10);
    if (!exportedOn || mtime > exportedOn) exportedOn = mtime;
    const parsed = Papa.parse(fs.readFileSync(full, 'utf8'), { header: true, skipEmptyLines: true });
    for (const r of parsed.data) {
      const leid = (r.LEID || r.EUID || '').toString().trim();
      const email = (r['Email Address'] || '').toString().trim().toLowerCase();
      if (!leid && !email) continue;
      // The latest of the three dates Mailchimp keeps. LAST_CHANGED is the
      // one that matters: it is the most recent sign the member still stands
      // behind what is on the record, the address included.
      const seenOn = [r.LAST_CHANGED, r.DATE_ADDED, r.OPTIN_TIME, r.CONFIRM_TIME]
        .map(asDate).filter(Boolean).sort().pop() || null;
      members.push({ leid: leid || 'email:' + email, email, address: r.Address || '', status, seenOn });
    }
    console.log(`  ${status.padEnd(12)} ${parsed.data.length} rows from ${file}`);
  }
  if (!members.length) { console.error('No members read. Is that the export directory?'); process.exit(1); }
  console.log(`\n${members.length} members, export dated ${exportedOn}`);

  // ---- by address ----
  const keyByMember = new Map();
  let withAddress = 0;
  for (const m of members) {
    const sz = streetAndZip(m.address);
    if (!sz) continue;
    withAddress++;
    const key = normalizeAddressKey(sz.street, sz.zip);
    if (key) keyByMember.set(m.leid, key);
  }
  const { found, sources, note } = await resolveApnsByAddress([...keyByMember.values()]);
  if (note) console.log('  note: ' + note);

  const rows = [];
  const statusOf = new Map(members.map((m) => [m.leid, m.status]));
  const seenOf = new Map(members.map((m) => [m.leid, m.seenOn]));
  const emailOf = new Map(members.map((m) => [m.leid, m.email || null]));
  for (const [leid, key] of keyByMember) {
    const hit = found.get(key);
    if (hit) rows.push({ apn: hit.apn, member_leid: leid, method: 'address', status: statusOf.get(leid),
      matched_on: key, exported_on: exportedOn, member_email: emailOf.get(leid) || null,
      match_source: hit.via, evidence_on: seenOf.get(leid) || null });
  }
  const addressMatches = rows.length;

  // ---- by email ----
  // Every record that ties an email to an APN, strongest first. A later
  // source never overwrites an earlier one for the same email+home: the deed
  // beats a lead form. Each tie keeps the date its evidence is as of, which
  // is what the sale check below is measured against.
  const byEmail = new Map();
  const perSource = {};
  const addTie = (email, apn, src, on) => {
    const e = (email || '').trim().toLowerCase();
    const a = apnKey(apn);
    if (!e || !a) return;
    if (!byEmail.has(e)) byEmail.set(e, new Map());
    const homes = byEmail.get(e);
    if (homes.has(a)) return;
    homes.set(a, { src, on: on || null });
    perSource[src] = (perSource[src] || 0) + 1;
  };

  // 1 + 2. Owner emails, from title and from PropStream. One table, but the
  // source column tells them apart and Sez treats title as the deed record.
  for (const want of ['title', 'propstream']) {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await farm.from('owner_contacts')
        .select('apn,value,source,created_at')
        .eq('kind', 'email').eq('source', want)
        .order('id', { ascending: true }).range(from, from + 999);
      if (error) { console.error(`Owner email lookup (${want}) failed: ` + error.message); break; }
      for (const r of data || []) {
        addTie(r.value, r.apn, 'owner email (' + want + ')', asDate(r.created_at));
      }
      if (!data || data.length < 1000) break;
    }
  }
  // Any owner email whose source is neither of those still counts.
  for (let from = 0; ; from += 1000) {
    const { data, error } = await farm.from('owner_contacts')
      .select('apn,value,source,created_at').eq('kind', 'email')
      .not('source', 'in', '("title","propstream")')
      .order('id', { ascending: true }).range(from, from + 999);
    if (error) break;
    for (const r of data || []) {
      addTie(r.value, r.apn, 'owner email (' + (r.source || 'other') + ')', asDate(r.created_at));
    }
    if (!data || data.length < 1000) break;
  }

  // 3. A RealScout contact or a Real Geeks lead already matched to a parcel.
  const leadEmail = new Map();
  for (const [tbl, src] of [['realscout_contacts', 'realscout'], ['realgeeks_leads', 'realgeeks']]) {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from(tbl).select('id,email')
        .order('id', { ascending: true }).range(from, from + 999);
      if (error) { console.error(`${tbl} lookup failed: ` + error.message); break; }
      for (const r of data || []) if (r.email) leadEmail.set(src + '|' + r.id, r.email);
      if (!data || data.length < 1000) break;
    }
  }
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('lead_parcel_matches')
      .select('source,lead_id,apn,matched_at').order('apn', { ascending: true }).range(from, from + 999);
    if (error) { console.error('lead_parcel_matches lookup failed: ' + error.message); break; }
    for (const r of data || []) {
      const e = leadEmail.get(r.source + '|' + r.lead_id);
      // matched_at is when WE tied them, not when they signed up -- the
      // honest date for this evidence, and the cautious one: a recent date
      // flags fewer people as gone.
      if (e) addTie(e, r.apn, r.source === 'realgeeks' ? 'Real Geeks lead' : 'RealScout contact', asDate(r.matched_at));
    }
    if (!data || data.length < 1000) break;
  }

  // 4. A RealScout home value alert names the home outright.
  const rsContactEmail = new Map();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('realscout_contacts').select('id,email')
      .order('id', { ascending: true }).range(from, from + 999);
    if (error) break;
    for (const r of data || []) if (r.email) rsContactEmail.set(String(r.id), r.email);
    if (!data || data.length < 1000) break;
  }
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('realscout_home_value_alerts')
      .select('contact_id,resolved_apn,rs_created_at').not('resolved_apn', 'is', null)
      .order('id', { ascending: true }).range(from, from + 999);
    if (error) { console.error('home value alert lookup failed: ' + error.message); break; }
    for (const r of data || []) {
      const e = rsContactEmail.get(String(r.contact_id));
      if (e) addTie(e, r.resolved_apn, 'RealScout home value alert', asDate(r.rs_created_at));
    }
    if (!data || data.length < 1000) break;
  }

  let emailMatches = 0;
  for (const m of members) {
    if (!m.email) continue;
    for (const [apn, tie] of byEmail.get(m.email) || []) {
      rows.push({ apn, member_leid: m.leid, method: 'email', status: m.status,
        matched_on: m.email, exported_on: exportedOn, member_email: m.email,
        match_source: tie.src, evidence_on: tie.on });
      emailMatches++;
    }
  }

  // ---- did the house sell out from under the tie? ----
  // Sez's MLS is the authority on who sold what and when -- over PropStream,
  // over title, over the address somebody typed into Mailchimp years ago.
  const soldByApn = new Map();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('mls_listings')
      .select('apn_normalized,close_date').eq('status_normalized', 'sold')
      .not('close_date', 'is', null).not('apn_normalized', 'is', null)
      .order('close_date', { ascending: true }).range(from, from + 999);
    if (error) { console.error('MLS sale lookup failed: ' + error.message); break; }
    for (const r of data || []) {
      const a = apnKey(r.apn_normalized);
      const d = asDate(r.close_date);
      // Ordered ascending, so the last one written per home is the latest
      // sale -- the only one that can supersede anything.
      if (a && d) soldByApn.set(a, d);
    }
    if (!data || data.length < 1000) break;
  }

  // Judged per person-and-home, not per row. A member can be tied to one home
  // twice -- by the address they typed into Mailchimp in 2019, and by being
  // on the deed in the title load of last month -- and the question "have
  // they gone?" has one answer for the pair, measured against the LATEST
  // thing we know. Judging each row alone got this wrong 56 times: it read
  // the 2019 address, saw a sale after it, and called a current owner a past
  // one. The sale was them buying the place.
  const bestEvidence = new Map();
  for (const r of rows) {
    if (!r.evidence_on) continue;
    const k = r.apn + '|' + r.member_leid;
    const cur = bestEvidence.get(k);
    if (!cur || r.evidence_on > cur) bestEvidence.set(k, r.evidence_on);
  }

  let flagged = 0;
  let noEvidenceDate = 0;
  let rescued = 0;
  for (const r of rows) {
    const sold = soldByApn.get(r.apn);
    r.sold_on = sold || null;
    if (!sold) { r.past_owner = false; continue; }
    const latest = bestEvidence.get(r.apn + '|' + r.member_leid);
    if (!latest) {
      // No date to measure against, so no claim either way. Left unflagged
      // on purpose: flagging on a missing date would quietly drop people we
      // simply know less about.
      noEvidenceDate++; r.past_owner = false; continue;
    }
    r.past_owner = sold > latest;
    if (r.past_owner) flagged++;
    else if (r.evidence_on && sold > r.evidence_on) rescued++;
  }
  if (rescued) {
    console.log(`\n  ties this row's own date called past owners, kept by a later record: ${rescued}`);
  }

  // One member can appear in two files only if Mailchimp changed their status
  // mid-export; keep the first and say so rather than letting the upsert
  // decide which won.
  const seen = new Set();
  const unique = [];
  let dupes = 0;
  for (const r of rows) {
    const k = r.apn + '|' + r.member_leid + '|' + r.method;
    if (seen.has(k)) { dupes++; continue; }
    seen.add(k); unique.push(r);
  }

  const parcels = new Set(unique.map((r) => r.apn));
  console.log(`\n  members with a usable address   ${withAddress}`);
  console.log(`  matched by address              ${addressMatches}  (county points ${sources.sangis}, MLS ${sources.mls})`);
  console.log(`  matched by email                ${emailMatches}  (emails tied to a home ${byEmail.size})`);
  for (const [src, n] of Object.entries(perSource).sort((a, b) => b[1] - a[1])) {
    console.log(`      ${src.padEnd(32)} ${n}`);
  }
  if (dupes) console.log(`  duplicate rows dropped          ${dupes}`);
  console.log(`  parcels with a member           ${parcels.size}`);
  const flaggedKept = unique.filter((r) => r.past_owner).length;
  console.log(`\n  homes with a recorded sale      ${soldByApn.size}`);
  console.log(`  ties flagged as a past owner    ${flaggedKept}  (sold after the last evidence; kept, not deleted)`);
  if (noEvidenceDate) console.log(`  ties with no date to judge on   ${noEvidenceDate}  (left unflagged)`);

  if (dryRun) { console.log('\n--dry-run: nothing written.'); return; }

  // ---- store ----
  const { error: delErr } = await sb.from('parcel_mailchimp_members').delete().eq('exported_on', exportedOn);
  if (delErr) { console.error('Could not clear the previous run: ' + delErr.message); process.exit(1); }
  for (const part of chunked(unique, 500)) {
    const { error } = await sb.from('parcel_mailchimp_members')
      .upsert(part, { onConflict: 'apn,member_leid,method' });
    if (error) { console.error('Write failed: ' + error.message); process.exit(1); }
  }
  console.log(`\nStored ${unique.length} rows for ${parcels.size} parcels (export ${exportedOn}).`);

  // The Parcels tab reads these as stored flags, not by joining this table on
  // every search, so the page shows the previous load until this runs.
  const { error: refreshErr } = await sb.rpc('refresh_parcel_flags');
  if (refreshErr) {
    console.error('\nStored, but the Parcels tab flags were NOT rebuilt: ' + refreshErr.message);
    console.error('Run  select public.refresh_parcel_flags();  in the Supabase SQL editor.');
  } else {
    console.log('Parcels tab flags rebuilt.');
  }
})();
