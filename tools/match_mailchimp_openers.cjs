#!/usr/bin/env node
// Which parcels have someone who has opened a Mailchimp email at least once?
//
//   node tools/match_mailchimp_openers.cjs <segment-export> [audience-export-dir]
//   node tools/match_mailchimp_openers.cjs <segment-export> --dry-run
//   node tools/match_mailchimp_openers.cjs <segment-export> --segment-on 2026-12-21
//
// e.g. node tools/match_mailchimp_openers.cjs ~/Downloads/segment_export_616a9de401
//
// "Opened at least once" is a Mailchimp segment. This turns its export into
// the one fact the parcel list needs -- which members have opened something --
// and stores nothing else.
//
// <segment-export> is the unzipped export directory (Mailchimp ships one CSV
// per status: subscribed, unsubscribed, cleaned), a single CSV, or a plain
// list of addresses one per line. All three statuses count: a member who
// opened and later unsubscribed is still a member who opened, and the question
// is whether this household has ever read anything.
//
// A Mailchimp segment export carries the LEID on every row, so it joins
// straight to public.parcel_mailchimp_members, which holds LEIDs and no email
// addresses -- the audience belongs in Mailchimp and this database should not
// become a second copy of it. The audience export is only needed for a segment
// handed over as bare addresses with no LEID, where it supplies the
// email-to-member map; pass it as the second argument in that case and the
// tool will say so if it is missing.
//
// Parcels are reached through parcel_mailchimp_members rather than by matching
// addresses to farm.owner_contacts, because 6,416 of its 9,206 rows matched on
// the member's ADDRESS rather than their email: the direct route would miss
// 4,777 parcels.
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

if (!openersFile) {
  console.error('usage: match_mailchimp_openers.cjs <segment-export> [audience-export-dir] [--dry-run] [--segment-on YYYY-MM-DD]');
  process.exit(1);
}
if (!fs.existsSync(openersFile)) {
  console.error(`Not there: ${openersFile}`);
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

// The segment as Mailchimp hands it over, in whichever of its shapes arrived:
// an unzipped export directory of per-status CSVs, one CSV, or a bare list of
// addresses. Read loosely on purpose -- a list of addresses is a list of
// addresses, and refusing one over a header row would be theatre -- but a CSV
// is parsed as a CSV, whole, not line by line: these files carry 35 columns
// including free-text notes, and a quoted comma inside one would otherwise
// split a row in the wrong place.
//
// Anything that is neither is reported rather than guessed at.
function readOpeners(target) {
  const files = fs.statSync(target).isDirectory()
    ? fs.readdirSync(target)
        .filter((f) => /\.(csv|txt)$/i.test(f))
        .map((f) => path.join(target, f))
    : [target];
  if (!files.length) {
    console.error(`No .csv or .txt in ${target}`);
    process.exit(1);
  }

  const members = new Map();   // email -> LEID or null
  const skipped = [];
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const firstLine = (text.split(/\r?\n/, 1)[0] || '');
    const looksLikeCsv = /\.csv$/i.test(file) || /email address/i.test(firstLine);

    if (looksLikeCsv) {
      const parsed = Papa.parse(text, { header: true, skipEmptyLines: true });
      for (const row of parsed.data) {
        const email = normEmail(row['Email Address']);
        const leid = String(row.LEID || '').trim();
        if (isEmail(email)) members.set(email, leid || members.get(email) || null);
        else if (email || leid) skipped.push(`${file.split('/').pop()}: ${(email || leid).slice(0, 50)}`);
      }
      console.log(`  ${path.basename(file)}: ${parsed.data.length} rows`);
    } else {
      let n = 0;
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const email = normEmail(line);
        if (isEmail(email)) { members.set(email, members.get(email) || null); n++; }
        else skipped.push(`${path.basename(file)}: ${line.slice(0, 50)}`);
      }
      console.log(`  ${path.basename(file)}: ${n} addresses`);
    }
  }
  return { members, skipped };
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
  console.log(`reading ${openersFile}`);
  const { members, skipped } = readOpeners(openersFile);
  console.log(`segment: ${members.size} distinct addresses` + (skipped.length ? `, ${skipped.length} skipped` : ''));
  if (skipped.length) console.log('  skipped:', skipped.slice(0, 5).join(' | '));
  if (!members.size) { console.error('No email addresses in that export.'); process.exit(1); }

  const leids = new Set();
  const needEmailLookup = [];
  for (const [email, leid] of members) {
    if (leid) leids.add(leid); else needEmailLookup.push(email);
  }
  console.log(`LEID on the row: ${leids.size}`);

  // Only reach for the audience export if the segment did not carry LEIDs.
  // A Mailchimp segment export does; a list someone pasted into a text file
  // does not, and then the export is the only way to name the member.
  if (needEmailLookup.length) {
    if (!dir) {
      console.error(`${needEmailLookup.length} addresses have no LEID, so the audience export is needed to identify them.`);
      console.error('Pass it as the second argument, e.g. ~/Downloads/audience_export_b2ea23ca5d');
      process.exit(1);
    }
    const byEmail = readMembers(dir);
    console.log(`audience export: ${byEmail.size} members with an address and a LEID`);
    let unknown = 0;
    for (const e of needEmailLookup) {
      const leid = byEmail.get(e);
      if (leid) leids.add(leid); else unknown++;
    }
    if (unknown) {
      console.log(`not in the export: ${unknown} — an address that joined the audience after the export was taken cannot be placed on a parcel; take a fresh audience export to pick them up.`);
    }
  }
  console.log(`members who opened: ${leids.size}`);

  // How many parcels this will actually light up, asked before writing so a
  // dry run answers the only question worth asking.
  const known = [...leids];
  const parcels = new Set();
  const parcelMembers = new Set();
  for (let i = 0; i < known.length; i += 500) {
    const { data, error } = await sb
      .from('parcel_mailchimp_members')
      .select('apn,member_leid')
      .in('member_leid', known.slice(i, i + 500));
    if (error) { console.error('lookup failed:', error.message); process.exit(1); }
    for (const r of data) { parcels.add(r.apn); parcelMembers.add(r.member_leid); }
  }
  console.log(`of those, matched to a parcel: ${known.length ? parcelMembers.size : 0}`);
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
