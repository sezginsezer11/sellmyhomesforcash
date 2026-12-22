// Builds the RealScout upload list.
//
// Sez's goal: a real first name on every address uploaded, so the welcome
// reads as a person writing to a person. A wrong first name is worse than no
// first name, so a guess never travels -- the rows without a dependable name
// go in their own file instead of being filled in with something plausible.
//
// Who may be in here is decided in the database, by the
// realscout_upload_candidates view: Real Geeks leads and Mailchimp
// subscribers, both of whom signed up themselves. The skip-traced PropStream
// addresses agreed to nothing and never enter this file.
//
// Usage: node tools/build_realscout_upload.mjs [outdir]

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildRoster, makeMatcher } from '../lib/farm/people.js';
import { buildNameIndex, personName } from '../lib/farm/person-name.js';

const require = createRequire(import.meta.url);
const { createClient } = require('@supabase/supabase-js');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
for (const line of fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
}
const URL_ = process.env.NEXT_PUBLIC_SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!URL_ || !KEY) { console.error('Missing Supabase credentials in .env.local'); process.exit(1); }
const pub = createClient(URL_, KEY);
const farm = createClient(URL_, KEY, { db: { schema: 'farm' } });

// An unordered range read silently loses rows -- it cost us a wrong parcel
// count once already, so every paged read here is ordered.
async function page(client, table, cols, orderBy, tweak) {
  const out = [];
  for (let i = 0; ; i += 1000) {
    let q = client.from(table).select(cols).order(orderBy, { ascending: true }).range(i, i + 999);
    if (tweak) q = tweak(q);
    const { data, error } = await q;
    if (error) throw new Error(table + ': ' + error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) return out;
  }
}

// Sez's order of attack, best neighbourhoods first.
const AREA_ORDER = ['Pacific Highlands Ranch', 'Del Mar Mesa', 'Rancho Pacifica', 'Torrey Hills',
  'Carmel Country Highlands', 'Torrey Highlands'];
// NeverBounce said the inbox is real: those go out first, so the early batches
// cannot be what gets the account paused.
const NB_ORDER = { valid: 0, catchall: 1, unknown: 2 };

// Which word is the given name.
//
// The buyer fields are recorded surname first about half the time and the
// other way round the rest, in the same column of the same import, so the
// order cannot be assumed either way. It is decided per name against the
// index of given names built from this database's own owners: "Joan" is a
// first name here thousands of times over, "Christmas" is not.
//
// Evidence is required, not a guess. Where the index cannot tell -- a name it
// has never seen, or two words that both read as given names -- the row goes
// to the held-back file. Sez's rule: a wrong first name is worse than none,
// because RealScout greets people by it.
function splitName(name, index) {
  const parts = String(name).split(/\s+/).filter(Boolean);
  // A lone middle initial decides nothing and is not worth carrying into a
  // greeting.
  const words = parts.filter((w) => w.replace(/[^A-Za-z]/g, '').length > 1);
  // Exactly two names, or the surname's position is guesswork. "MacKay Andrea
  // Denise" is a surname with two given names after it, and picking either end
  // put "Mackay Andrea" in the last-name column. Three or more goes to the
  // held-back file.
  if (words.length !== 2) return null;
  const a = words[0], b = words[1];
  const la = a.toLowerCase(), lb = b.toLowerCase();
  const leanA = index.leans(la), leanB = index.leans(lb);
  if (leanA > leanB && index.isFirst(la)) return { first: a, last: b };
  if (leanB > leanA && index.isFirst(lb)) return { first: b, last: a };
  return null;
}

const main = async () => {
  const outdir = process.argv[2] || ROOT;

  // Refresh first, so the list cannot include somebody uploaded yesterday.
  console.log('Refreshing the candidate pool...');
  const { error: rErr } = await pub.rpc('refresh_realscout_upload_pool');
  if (rErr) throw new Error('refresh: ' + rErr.message);

  console.log('Reading candidates...');
  const cands = await page(pub, 'realscout_upload_pool', '*', 'email');
  console.log('  ' + cands.length + ' opted-in addresses that may be uploaded');

  // Everything needed to find a name for the ones Mailchimp gave no name for.
  const apns = [...new Set(cands.map((c) => c.apn).filter(Boolean))];
  console.log('Reading the homes behind them (' + apns.length + ' parcels)...');

  // The address as farm.properties holds it, which is the clean one: street
  // types abbreviated, builder-sale suffixes already gone ("13701 Morning
  // Light Trails VSF Homesite 34" is "13701 Morning Light Trl" there), and a
  // condo's unit kept as "#321". The MLS address carries all of that raw, and
  // the trailing number on an attached home is the UNIT -- stripping it would
  // send mail to the wrong door, so nothing is stripped here at all.
  const addrByApn = new Map();
  const rowsByApn = new Map();
  for (let i = 0; i < apns.length; i += 200) {
    const slice = apns.slice(i, i + 200);
    const { data: irs, error: e1 } = await farm.from('import_rows').select('data').in('data->>_apn10', slice);
    if (e1) throw new Error('import_rows: ' + e1.message);
    for (const r of irs || []) if (!rowsByApn.has(r.data['_apn10'])) rowsByApn.set(r.data['_apn10'], r.data);
    const { data: props, error: e3 } = await farm.from('properties')
      .select('apn,address_line').in('apn', slice);
    if (e3) throw new Error('properties: ' + e3.message);
    for (const pr of props || []) if (pr.address_line) addrByApn.set(pr.apn, pr.address_line);
    process.stdout.write('\r  ' + Math.min(i + 200, apns.length) + '/' + apns.length);
  }
  console.log('');

  // The name index is built from this database's own owners, so it knows which
  // token is a given name in these neighbourhoods -- which a generic list
  // would not.
  // Sez's do-not-add blocks are recorded per HOME, not per address: if anyone
  // at a house unsubscribed or bounced, the house is blocked for the postal
  // mailers. These people opted in themselves, so the block is not applied
  // here -- it is only marked, because whether one person's unsubscribe should
  // silence their neighbour or spouse is Sez's call and not a technical one.
  console.log('Reading the do-not-add blocks...');
  const blocked = new Set();
  for (const t of ['realscout_blocked_parcels', 'mailchimp_blocked_parcels', 'mailchimp_bounced_parcels']) {
    for (const r of await page(pub, t, 'apn', 'apn')) blocked.add(r.apn);
  }
  console.log('  ' + blocked.size + ' homes blocked for the postal mailers');

  console.log('Building the name index...');
  const idxRows = await page(farm, 'owners', 'owner_name,first_name,last_name,company_name', 'id');
  const index = buildNameIndex(idxRows);
  console.log('  ' + index.size + ' given names known from the farm itself');

  const named = [];
  const unnamed = [];
  let nameOrderUnknown = 0;
  const bySource = {};

  for (const c of cands) {
    let first = (c.rg_first || '').trim();
    let last = (c.rg_last || '').trim();
    let source = first || last ? 'Signed up (Real Geeks)' : null;

    if (!source && c.apn) {
      const ps = rowsByApn.get(c.apn);
      if (ps) {
        // No title name is passed: the matcher skips entities, and a name on
        // title with no first name is one.
        const roster = buildRoster({
          titleNames: [],
          propstream: {
            owner_1_first: ps['Owner 1 First Name'], owner_1_last: ps['Owner 1 Last Name'],
            owner_2_first: ps['Owner 2 First Name'], owner_2_last: ps['Owner 2 Last Name'],
            last_sale_buyers: [ps['Last Sale Buyer Name 1'], ps['Last Sale Buyer Name 2']].filter(Boolean),
            prior_sale_buyers: [ps['Prior Sale Buyer Name 1'], ps['Prior Sale Buyer Name 2']].filter(Boolean),
            care_of_name: ps['Mailing Care of Name'],
          },
          skipTrace: [],
        });
        const hit = makeMatcher(roster)(c.email);
        // A weak match is a three-letter surname at the end of the address and
        // nothing else. Good enough to show Sez as a possibility, not good
        // enough to greet somebody by.
        if (hit && !hit.weak) {
          const split = splitName(hit.name, index);
          if (split) { first = split.first; last = split.last; source = 'Name in the address'; }
          else nameOrderUnknown += 1;
        }
      }
    }

    const row = {
      first_name: first, last_name: last, email: c.email,
      home_address: addrByApn.get(c.apn) || c.address || '', apn: c.apn || '',
      community: c.map_community || c.community_name || '', area: c.map_area || '',
      name_source: source || '', neverbounce: c.nb_result || 'not checked',
      mailchimp_opener: c.is_opener ? 'yes' : '', seller_score: c.seller_score ?? '',
      home_on_do_not_mail: c.apn && blocked.has(c.apn) ? 'yes' : '',
    };
    if (source && first) { named.push(row); bySource[source] = (bySource[source] || 0) + 1; }
    else unnamed.push(row);
  }

  const rank = (r) => {
    const a = AREA_ORDER.indexOf(r.area);
    return [a < 0 ? 99 : a, NB_ORDER[r.neverbounce] ?? 3, r.mailchimp_opener === 'yes' ? 0 : 1,
      -(Number(r.seller_score) || 0)];
  };
  const sorter = (x, y) => {
    const a = rank(x), b = rank(y);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return x.email < y.email ? -1 : 1;
  };
  named.sort(sorter);
  unnamed.sort(sorter);

  const COLS = ['first_name', 'last_name', 'email', 'home_address', 'apn', 'community', 'area',
    'name_source', 'neverbounce', 'mailchimp_opener', 'seller_score', 'home_on_do_not_mail'];
  const csv = (rows) => [COLS.join(',')].concat(rows.map((r) => COLS.map((k) => {
    const v = r[k] == null ? '' : String(r[k]);
    return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  }).join(','))).join('\n') + '\n';

  const stamp = new Date().toISOString().slice(0, 10);
  const f1 = path.join(outdir, 'realscout-upload-' + stamp + '.csv');
  const f2 = path.join(outdir, 'realscout-upload-no-name-' + stamp + '.csv');
  fs.writeFileSync(f1, csv(named));
  fs.writeFileSync(f2, csv(unnamed));

  const tally = (rows, key) => {
    const m = new Map();
    for (const r of rows) m.set(r[key] || '(none)', (m.get(r[key] || '(none)') || 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };

  console.log('\nREADY TO UPLOAD, with a name: ' + named.length);
  console.log('  ' + f1);
  console.log('\nNo dependable name, held back: ' + unnamed.length);
  console.log('  ' + f2);
  console.log('\nMatched an address to a person but could not tell which word was the');
  console.log('given name, so held back: ' + nameOrderUnknown);
  console.log('\nWhere the name came from:');
  for (const [k, v] of Object.entries(bySource)) console.log('  ' + String(v).padStart(5) + '  ' + k);
  console.log('\nNamed rows by area (upload order):');
  for (const [k, v] of tally(named, 'area')) console.log('  ' + String(v).padStart(5) + '  ' + k);
  console.log('\nNamed rows at a home on the postal do-not-mail list (marked, NOT removed): '
    + named.filter((r) => r.home_on_do_not_mail === 'yes').length);
  console.log('\nNamed rows by NeverBounce verdict:');
  for (const [k, v] of tally(named, 'neverbounce')) console.log('  ' + String(v).padStart(5) + '  ' + k);
  console.log('\nFirst 25 (the first batch, in order):');
  for (const r of named.slice(0, 25)) {
    console.log('  ' + (r.first_name + ' ' + r.last_name).padEnd(26) + (r.area || '-').padEnd(26)
      + r.neverbounce.padEnd(10) + (r.mailchimp_opener === 'yes' ? 'opener' : ''));
  }
};

main().catch((e) => { console.error('FAILED: ' + e.message); process.exit(1); });
