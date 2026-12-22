#!/usr/bin/env node
// Which parcels have someone who has opened a Mailchimp email at least once?
//
//   node tools/match_mailchimp_openers.cjs <openers-file> <audience-export-dir>
//   node tools/match_mailchimp_openers.cjs <openers-file> <dir> --dry-run
//   node tools/match_mailchimp_openers.cjs <openers-file> <dir> --segment-on 2026-12-21
//
// e.g. node tools/match_mailchimp_openers.cjs \
//        ~/Downloads/mailchimp-openers-segment-2026-12-21.txt \
//        ~/Downloads/audience_export_b2ea23ca5d
//
// "Opened at least once" is a Mailchimp segment, exported as a list of email
// addresses. This turns that list into the one fact the parcel list needs --
// which members opened -- and stores nothing else.
//
// Why it needs the audience export as well as the segment file:
// public.parcel_mailchimp_members deliberately holds no email addresses. It
// holds member LEIDs, because the audience belongs in Mailchimp and this
// database should not become a second copy of it. So an email-keyed segment
// list cannot be joined to it directly; the export that produced those LEIDs
// is what maps an address back to a member. Every future segment filter will
// need the same pair, and that is the cost of not storing the emails -- a cost
// worth paying.
//
// (6,416 of the 9,206 stored rows matched on the member's ADDRESS, not their
// email, so joining the segment straight to owner_contacts instead would miss
// 4,777 parcels. Going through the members table is what keeps those.)
//
// Stores only: the LEID, and which segment export it came from. No emails, no
// names, no open counts, no campaign history.
//
// Re-runnable. Everything from the named segment date is replaced, so a fresh
// export corrects the last one rather than piling up beside it.

const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
process.loadEnvFile(path.join(root, '.env.local'));
const { createClient } = require(path.join(root, 'node_modules/@supabase/supabase-js'));
const Papa = require(path.join(root, 'node_modules/papaparse'));

const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith('--'));
const dryRun = args.includes('--dry-run');
const onFlag = args.indexOf('--segment-on');
const [openersFile, dir] = positional;

if (!openersFile || !dir) {
  console.error('usage: match_mailchimp_openers.cjs <openers-file> <audience-export-dir> [--dry-run] [--segment-on YYYY-MM-DD]');
  process.exit(1);
}

// The date the segment describes. Taken from the flag, else from the file name
// (…-2026-12-21.txt), else the file's own mtime -- in that order, because a
// name written by hand is likelier to be right than a timestamp that a copy
// or a download can reset.
const named = path.basename(openersFile).match(/(\d{4}-\d{2}-\d{2})/);
const segmentOn = onFlag !== -1 ? args[onFlag + 1]
  : named ? named[1]
  : new Date(fs.statSync(openersFile).mtime).toISOString().slice(0, 10);
if (!/^\d{4}-\d{2}-\d{2}$/.test(segmentOn)) {
  console.error(`Not a date: ${segmentOn}. Pass --segment-on YYYY-MM-DD.`);
  process.exit(1);
}

const normEmail = (s) => String(s || '').trim().toLowerCase();
const isEmail = (s) => /^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/.test(s);

// The segment file as Mailchimp hands it over: one address per line, or a CSV
// with a header. Read loosely on purpose -- a list of addresses is a list of
// addresses, and refusing it over a header row would be theatre. Anything on a
// line that is not an address is reported rather than guessed at.
function readOpeners(file) {
  const text = fs.readFileSync(file, 'utf8');
  const emails = new Set();
  const skipped = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // A CSV row: take whichever field is an address.
    const fields = line.includes(',') ? Papa.parse(line).data[0] || [line] : [line];
    const hit = fields.map(normEmail).find(isEmail);
    if (hit) emails.add(hit);
    else skipped.push(line.slice(0, 60));
  }
  return { emails, skipped };
}

// email -> LEID, from every status file in the export. All three, because a
// member who opened and later unsubscribed is still a member who opened: the
// question is whether this household has ever read anything, not whether they
// are currently subscribed.
function readMembers(exportDir) {
  const byEmail = new Map();
  const files = fs.readdirSync(exportDir).filter((f) => f.toLowerCase().endsWith('.csv'));
  for (const f of files) {
    const parsed = Papa.parse(fs.readFileSync(path.join(exportDir, f), 'utf8'), {
      header: true, skipEmptyLines: true,
    });
    for (const row of parsed.data) {
      const email = normEmail(row['Email Address']);
      const leid = String(row.LEID || '').trim();
      if (email && leid) byEmail.set(email, leid);
    }
  }
  return byEmail;
}

(async () => {
  const { emails, skipped } = readOpeners(openersFile);
  console.log(`openers file: ${emails.size} addresses` + (skipped.length ? `, ${skipped.length} lines skipped` : ''));
  if (skipped.length) console.log('  skipped:', skipped.slice(0, 5).join(' | '));
  if (!emails.size) { console.error('No email addresses in that file.'); process.exit(1); }

  const byEmail = readMembers(dir);
  console.log(`audience export: ${byEmail.size} members with an address and a LEID`);

  const leids = new Set();
  let unknown = 0;
  for (const e of emails) {
    const leid = byEmail.get(e);
    if (leid) leids.add(leid); else unknown++;
  }
  console.log(`matched to a member: ${leids.size}`);
  if (unknown) {
    console.log(`not in the export: ${unknown} — an address that joined the audience after the export was taken cannot be placed on a parcel; take a fresh audience export to pick them up.`);
  }

  // How many parcels this will actually light up, asked before writing so a
  // dry run answers the only question worth asking.
  const known = [...leids];
  const parcels = new Set();
  for (let i = 0; i < known.length; i += 500) {
    const { data, error } = await sb
      .from('parcel_mailchimp_members')
      .select('apn')
      .in('member_leid', known.slice(i, i + 500));
    if (error) { console.error('lookup failed:', error.message); process.exit(1); }
    for (const r of data) parcels.add(r.apn);
  }
  console.log(`parcels with an opener: ${parcels.size}`);

  if (dryRun) { console.log('--dry-run: nothing written'); return; }

  const del = await sb.from('mailchimp_opener_members').delete().eq('segment_on', segmentOn);
  if (del.error) { console.error('clearing the old segment failed:', del.error.message); process.exit(1); }

  const rows = known.map((member_leid) => ({ member_leid, segment_on: segmentOn }));
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await sb.from('mailchimp_opener_members')
      .upsert(rows.slice(i, i + 500), { onConflict: 'member_leid,segment_on' });
    if (error) { console.error('write failed:', error.message); process.exit(1); }
  }
  console.log(`stored ${rows.length} members as having opened, segment_on ${segmentOn}`);
})();
