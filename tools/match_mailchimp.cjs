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
//   email    the member's email found in farm.owner_contacts -- "this member
//            is on record as an owner of this home". Catches the absentee
//            owner whose own address is somewhere else entirely.
//
// Both rules can fire for one member, and that is a true answer rather than a
// conflict: they live in one home and own two others.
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
      if (apn && r.address_key && !found.has(r.address_key)) { found.set(r.address_key, apn); sources.sangis++; }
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
      if (apn && r.address_key && !found.has(r.address_key)) { found.set(r.address_key, apn); sources.mls++; }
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
      members.push({ leid: leid || 'email:' + email, email, address: r.Address || '', status });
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
  for (const [leid, key] of keyByMember) {
    const apn = found.get(key);
    if (apn) rows.push({ apn, member_leid: leid, method: 'address', status: statusOf.get(leid), matched_on: key, exported_on: exportedOn });
  }
  const addressMatches = rows.length;

  // ---- by email ----
  const byEmail = new Map();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await farm.from('owner_contacts').select('apn,value')
      .eq('kind', 'email').order('id', { ascending: true }).range(from, from + 999);
    if (error) { console.error('Owner email lookup failed: ' + error.message); break; }
    for (const r of data || []) {
      const e = (r.value || '').trim().toLowerCase();
      const a = apnKey(r.apn);
      if (!e || !a) continue;
      if (!byEmail.has(e)) byEmail.set(e, new Set());
      byEmail.get(e).add(a);
    }
    if (!data || data.length < 1000) break;
  }
  let emailMatches = 0;
  for (const m of members) {
    if (!m.email) continue;
    for (const apn of byEmail.get(m.email) || []) {
      rows.push({ apn, member_leid: m.leid, method: 'email', status: m.status, matched_on: m.email, exported_on: exportedOn });
      emailMatches++;
    }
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
  console.log(`  matched by email                ${emailMatches}  (owner emails on file ${byEmail.size})`);
  if (dupes) console.log(`  duplicate rows dropped          ${dupes}`);
  console.log(`  parcels with a member           ${parcels.size}`);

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
