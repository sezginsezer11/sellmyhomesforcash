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
  // Single family or attached. farm.properties is the system of record and
  // covers the homes that have owners, which is all of these; the MLS
  // sub-type fills in where the county import left it blank. Asked for
  // because a townhouse owner and a single-family owner want different mail,
  // and RealScout's search is set up per type.
  const typeByApn = new Map();
  for (let i = 0; i < apns.length; i += 200) {
    const slice = apns.slice(i, i + 200);
    const { data: irs, error: e1 } = await farm.from('import_rows').select('data').in('data->>_apn10', slice);
    if (e1) throw new Error('import_rows: ' + e1.message);
    for (const r of irs || []) if (!rowsByApn.has(r.data['_apn10'])) rowsByApn.set(r.data['_apn10'], r.data);
    const { data: props, error: e3 } = await farm.from('properties')
      .select('apn,address_line,property_type').in('apn', slice);
    if (e3) throw new Error('properties: ' + e3.message);
    for (const pr of props || []) {
      if (pr.address_line) addrByApn.set(pr.apn, pr.address_line);
      if (pr.property_type) typeByApn.set(pr.apn, pr.property_type);
    }
    const { data: mls, error: e4 } = await pub.from('mls_parcels_mapped')
      .select('resolved_apn,property_sub_type').in('resolved_apn', slice);
    if (e4) throw new Error('mls_parcels_mapped: ' + e4.message);
    for (const m of mls || []) {
      if (!m.property_sub_type || typeByApn.has(m.resolved_apn)) continue;
      typeByApn.set(m.resolved_apn,
        /single family/i.test(m.property_sub_type) ? 'single_family' : 'attached');
    }
    process.stdout.write('\r  ' + Math.min(i + 200, apns.length) + '/' + apns.length);
  }
  console.log('');
  // Said in the two words Sez uses, not the five the MLS uses.
  const propertyType = (apn) => ({ single_family: 'single family', attached: 'attached' })[typeByApn.get(apn)] || '';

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

  // Addresses at these homes that already said no, or already bounced.
  //
  // George Prater is on the upload as giprater@yahoo.com while
  // giprater@hotmail.com bounced at the same house, and Brianna Lee as
  // briannalovelee@gmail.com while brilee88@yahoo.com sits archived on
  // RealScout. Same person, different provider: uploading them means
  // contacting somebody who has already dropped off. The blocks are recorded
  // per home, so the only way to tell a departed person from their neighbour
  // is that the name in the address is the same.
  // Homes RealScout already reaches, whoever it reaches there. Matching on
  // email alone missed Murat Balci at 5621 Shasta Daisy Trl: Derya Dursun, a
  // live contact whose home value alert covers that same address, is already
  // getting mail about it. RealScout stores one email per contact and no
  // additional contacts, so no email test could have caught it.
  // The one list of addresses nothing may be sent to: everyone who
  // unsubscribed or bounced at Mailchimp, opted out or was marked a bad email
  // at Real Geeks, is archived on RealScout, or came back invalid or
  // disposable from NeverBounce. Checked by folded key, so a Gmail address
  // written with dots or a +tag cannot slip past the same person's refusal.
  console.log('Reading the do-not-upload list...');
  const suppressed = new Map();
  for (const r of await page(pub, 'email_suppressions', 'email_key,source,reason', 'email_key')) {
    if (r.email_key && !suppressed.has(r.email_key)) suppressed.set(r.email_key, r.source + ': ' + r.reason);
  }
  console.log('  ' + suppressed.size + ' mailboxes must never be uploaded');

  // Fold an address the same way the view does.
  const foldEmail = (e) => {
    const v = String(e || '').trim().toLowerCase();
    const at = v.indexOf('@');
    if (at < 1) return null;
    const domain = v.slice(at + 1);
    let local = v.slice(0, at);
    if (domain === 'gmail.com' || domain === 'googlemail.com') {
      local = local.split('+')[0].replace(/\./g, '');
      return local + '@gmail.com';
    }
    return local + '@' + domain;
  };

  // What we have already handed to RealScout. These people are not refusing
  // anything -- they are on RealScout now and about to start getting the
  // drip -- so they are kept out of the suppression list and checked
  // separately. Needed because a contact only starts excluding itself once a
  // RealScout contact sync has run, and batch 1 went out before one did.
  console.log('Reading what has already been uploaded...');
  const uploaded = new Map();
  for (const r of await page(pub, 'realscout_uploaded', 'email,batch,uploaded_on', 'email')) {
    const k = foldEmail(r.email);
    if (k) uploaded.set(k, r.batch + ' on ' + r.uploaded_on);
  }
  console.log('  ' + uploaded.size + ' addresses already uploaded');

  console.log('Reading which homes RealScout already reaches...');
  const rsCovered = new Set(
    (await page(pub, 'realscout_covered_parcels', 'apn', 'apn')).map((r) => r.apn));
  console.log('  ' + rsCovered.size + ' homes already have a RealScout contact or alert');

  // People the MLS says sold the house. parcel_mailchimp_members.past_owner
  // is set when a home closed a sale AFTER the last date we have any evidence
  // the person belonged there -- typically a Mailchimp address last touched
  // in 2019 against a sale in 2026. Writing to them as the owner is writing
  // to the wrong person about somebody else's home, and it is the kind of
  // mistake a recipient remembers.
  const pastOwners = new Set();
  for (const r of await page(pub, 'parcel_mailchimp_members', 'apn,member_email',
    'apn', (q) => q.eq('past_owner', true).not('member_email', 'is', null))) {
    if (r.apn && r.member_email) pastOwners.add(r.apn + '|' + foldEmail(r.member_email));
  }
  console.log('  ' + pastOwners.size + ' people the MLS says have sold that home');

  console.log('Reading who already said no...');
  const goneByApn = new Map();
  const addGone = (apn, email) => {
    if (!apn || !email || !email.includes('@')) return;
    if (!goneByApn.has(apn)) goneByApn.set(apn, new Set());
    goneByApn.get(apn).add(email.trim().toLowerCase());
  };
  for (const m of await page(pub, 'parcel_mailchimp_members', 'apn,matched_on,status', 'apn')) {
    if (['unsubscribed', 'cleaned'].includes(m.status)) addGone(m.apn, m.matched_on);
  }
  {
    const arch = new Set((await page(pub, 'realscout_contacts', 'email,archived_at', 'id'))
      .filter((r) => r.archived_at && r.email).map((r) => r.email.trim().toLowerCase()));
    for (const c of await page(farm, 'owner_contacts', 'apn,value,kind', 'id',
        (q) => q.eq('kind', 'email'))) {
      const e = (c.value || '').trim().toLowerCase();
      if (arch.has(e)) addGone(c.apn, e);
    }
  }
  console.log('  ' + goneByApn.size + ' homes have an address that unsubscribed, bounced or was archived');

  // Two addresses belong to the same person when the part before the @ is the
  // same once digits and punctuation go, or one contains the other.
  const sameHand = (a, b) => {
    const k = (e) => e.split('@')[0].toLowerCase().replace(/[^a-z]/g, '');
    const x = k(a), y = k(b);
    if (x.length < 5 || y.length < 5) return false;
    if (x === y || x.includes(y) || y.includes(x)) return true;
    // A nickname of the same name: brilee88@ against briannalovelee@ at 13331
    // Kibbings Rd. One is not inside the other -- Bri is not Brianna letter for
    // letter -- but they open and close the same way. Checked against all 759
    // named rows, this catches that one and nothing else.
    return x.length >= 6 && y.length >= 6
      && x.slice(0, 3) === y.slice(0, 3) && x.slice(-3) === y.slice(-3);
  };

  // Does the name agree with the address it is going to?
  //
  // Not a filter -- a Mailchimp signup is free to use an address that says
  // nothing about their name, and 'enidwang@' for Wei Wang is a real person
  // using a real name. It is a flag, so Sez can look down the batch and see
  // which greetings rest on something and which rest on a Mailchimp field
  // nobody has checked.
  //
  // 'yes' where a name is in the address; 'no' where neither name is and the
  // address is a word rather than a string of digits; blank where there is
  // nothing to judge (an address like 'sd92130@' agrees and disagrees with
  // nothing).
  const nameMatchesEmail = (first, last, email) => {
    const local = String(email || '').split('@')[0].toLowerCase().replace(/[^a-z]/g, '');
    const f = String(first || '').toLowerCase().replace(/[^a-z]/g, '');
    const l = String(last || '').toLowerCase().replace(/[^a-z]/g, '');
    if (!local || (!f && !l)) return '';

    // One name is a shortening of the other: "ant" for Anthony, "kim" for
    // Kimberly, "chris" for Christopher. Three letters, because two would
    // make "Jo" agree with "Jonathan", "Joseph" and "Joan" alike.
    const akin = (a, b) => a.length >= 3 && b.length >= 3
      && (a.startsWith(b.slice(0, 3)) || b.startsWith(a.slice(0, 3)));

    // The given name is in the address somewhere: arundhati_datta for Arun
    // Datta, natasha_rabe for Natasha Conahan, who married.
    if (f.length >= 3 && local.includes(f)) return 'yes';
    if (f.length >= 3 && akin(local, f)) return 'yes';

    if (l.length >= 3) {
      const at = local.indexOf(l);
      if (at >= 0) {
        // What sits between the start of the address and the surname decides
        // whether this is the same person. Nothing, or one to three letters,
        // is initials -- scwittman is S.C. Wittman, cxdisimone is C.X.
        // Disimone. Whole words are not: katywilson2003 is Katy, and the name
        // on title is Todd.
        const before = local.slice(0, at);
        if (before.length <= 3) return 'yes';
        if (f && akin(before, f)) return 'yes';
        // The surname is right and the given name belongs to somebody else.
        // THIS is the one worth Sez's eye: greeting them by the name on title
        // writes "Hi Todd" into Katy's inbox. Flagged, not dropped -- a
        // couple sharing a mailbox is normal, and which name to greet is
        // his call.
        return 'surname only';
      }
    }

    // Nothing in common. Below five letters there is nothing to read either
    // way -- an address like sd92130@ agrees and disagrees with nothing.
    if (local.length < 5) return '';
    return 'no';
  };

  console.log('Building the name index...');
  const idxRows = await page(farm, 'owners', 'owner_name,first_name,last_name,company_name', 'id');
  const index = buildNameIndex(idxRows);
  console.log('  ' + index.size + ' given names known from the farm itself');

  const named = [];
  const unnamed = [];
  let nameOrderUnknown = 0;
  let alreadyGone = 0;
  let alreadyOnRealscout = 0;
  let alreadyUploaded = 0;
  let soldUp = 0;
  let onDoNotUpload = 0;
  const bySource = {};

  // "Anu & Hari Veeragandham" is two people in one field, which is how Real
  // Geeks records a couple who signed up together. RealScout's import has
  // columns for exactly this, so the second person goes there rather than
  // into the greeting: "Hi Anu & Hari" is not a name, and dropping Hari
  // would lose a person the household told us about.
  const splitCouple = (first, last) => {
    const m = String(first || '').match(/^(.+?)\s*(?:&|\band\b)\s*(.+)$/i);
    if (!m) return { first, last, second_first: '', second_last: '' };
    return { first: m[1].trim(), last, second_first: m[2].trim(), second_last: last };
  };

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

    const couple = splitCouple(first, last);
    first = couple.first;
    const row = {
      first_name: first, last_name: last, email: c.email,
      second_first_name: couple.second_first, second_last_name: couple.second_last,
      home_address: addrByApn.get(c.apn) || c.address || '', apn: c.apn || '',
      community: c.map_community || c.community_name || '', area: c.map_area || '',
      name_source: source || '', neverbounce: c.nb_result || 'not checked',
      mailchimp_opener: c.is_opener ? 'yes' : '', seller_score: c.seller_score ?? '',
      property_type: propertyType(c.apn),
      postal_code: String(c.postal_code || '').slice(0, 5),
      lead_source: c.from_realgeeks ? 'Real Geeks' : 'Mailchimp',
      name_matches_email: nameMatchesEmail(first, last, c.email),
      home_on_do_not_mail: c.apn && blocked.has(c.apn) ? 'yes' : '',
    };

    const sent = uploaded.get(foldEmail(c.email));
    if (sent) {
      alreadyUploaded += 1;
      unnamed.push({ ...row, name_source: (source || 'no dependable name')
        + ' — already uploaded to RealScout (' + sent + ')' });
      continue;
    }

    const supp = suppressed.get(foldEmail(c.email));
    if (supp) {
      onDoNotUpload += 1;
      unnamed.push({ ...row, name_source: (source || 'no dependable name')
        + ' — on the do-not-upload list (' + supp + ')' });
      continue;
    }

    if (c.apn && pastOwners.has(c.apn + '|' + foldEmail(c.email))) {
      soldUp += 1;
      unnamed.push({ ...row, name_source: (source || 'no dependable name')
        + ' — the MLS has this home selling after the last sign they lived there' });
      continue;
    }

    if (c.apn && rsCovered.has(c.apn)) {
      alreadyOnRealscout += 1;
      unnamed.push({ ...row, name_source: (source || 'no dependable name')
        + ' — this home already has a RealScout contact or home value alert' });
      continue;
    }

    const gone = [...(goneByApn.get(c.apn) || [])].find((g) => g !== c.email && sameHand(g, c.email));
    if (gone) {
      alreadyGone += 1;
      unnamed.push({ ...row, name_source: (source || 'no dependable name')
        + ' — looks like the same person as ' + gone + ', who already unsubscribed, bounced or was archived' });
    } else if (source && first) { named.push(row); bySource[source] = (bySource[source] || 0) + 1; }
    else unnamed.push(row);
  }

  // One person, one RealScout contact.
  //
  // Jason Garewal is on his home twice, as garewal@ and jgarewal@; Ali Turksu
  // as turksu@msn and turksu@hotmail. Uploading both makes two contacts for
  // one man. The kept address is the one NeverBounce stands behind, and
  // failing that the one carrying his own name, since that is the one he
  // writes from. The other goes to the held-back file rather than vanishing.
  const dropped = [];
  {
    const byPerson = new Map();
    for (const r of named) {
      const key = r.apn + '|' + (r.first_name + ' ' + r.last_name).toLowerCase().replace(/[^a-z ]/g, '');
      if (!r.apn) continue;
      if (!byPerson.has(key)) byPerson.set(key, []);
      byPerson.get(key).push(r);
    }
    const better = (a, b) => {
      const nb = (x) => (x.neverbounce === 'valid' ? 0 : x.neverbounce === 'catchall' ? 1 : 2);
      if (nb(a) !== nb(b)) return nb(a) - nb(b);
      const own = (x) => {
        const l = x.email.split('@')[0].toLowerCase().replace(/[^a-z]/g, '');
        const f = x.first_name.toLowerCase().replace(/[^a-z]/g, '');
        return f.length > 2 && l.includes(f.slice(0, 4)) ? 0 : 1;
      };
      if (own(a) !== own(b)) return own(a) - own(b);
      return a.email < b.email ? -1 : 1;
    };
    const keep = new Set();
    for (const group of byPerson.values()) {
      if (group.length === 1) { keep.add(group[0]); continue; }
      group.sort(better);
      keep.add(group[0]);
      for (const r of group.slice(1)) {
        dropped.push({ ...r, name_source: r.name_source + ' — second address for the same person, '
          + group[0].email + ' kept' });
      }
    }
    const kept = named.filter((r) => !r.apn || keep.has(r));
    named.length = 0;
    named.push(...kept);
    unnamed.push(...dropped);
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

  const COLS = ['first_name', 'last_name', 'second_first_name', 'second_last_name', 'email',
    'home_address', 'apn', 'community', 'area',
    'property_type', 'name_source', 'name_matches_email', 'neverbounce', 'mailchimp_opener',
    'seller_score', 'home_on_do_not_mail'];
  const csv = (rows) => [COLS.join(',')].concat(rows.map((r) => COLS.map((k) => {
    const v = r[k] == null ? '' : String(r[k]);
    return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  }).join(','))).join('\n') + '\n';

  const stamp = new Date().toISOString().slice(0, 10);
  const f1 = path.join(outdir, 'realscout-upload-' + stamp + '.csv');
  const f2 = path.join(outdir, 'realscout-upload-no-name-' + stamp + '.csv');
  fs.writeFileSync(f1, csv(named));
  fs.writeFileSync(f2, csv(unnamed));

  // The next batch for one area, ready to hand to RealScout. Sez is sending 25
  // a day and watching the bounce rate, so a batch is NeverBounce-valid only:
  // the unproven ones are in the main file and can follow once the first
  // batches have come back clean.
  const batchArea = process.env.BATCH_AREA;
  const batchAll = process.env.BATCH_ALL === '1';
  const batchSize = Number(process.env.BATCH_SIZE || 25);
  // Which send this is. Every contact carries it as a tag, so a bounce rate,
  // an unsubscribe or a RealScout refusal can be traced back to the day it
  // went out -- which matters while Sez is pacing 25 a day and watching
  // whether the account stays healthy.
  //
  // Batch 1 went out before this existed, so its 24 contacts carry no batch
  // tag on RealScout; they are recorded in public.realscout_uploaded instead.
  const batchNumber = process.env.BATCH_NUMBER || '';
  const batchTag = batchNumber ? 'Batch ' + batchNumber : '';
  const batchLabel = process.env.BATCH_LABEL || (batchNumber ? 'batch' + batchNumber : 'batch');
  if (batchArea || batchAll) {
    // `named` is already in Sez's order of attack -- AREA_ORDER, then
    // NeverBounce verdict, then openers, then seller score -- so a batch
    // across every area is just the top of it. BATCH_AREA narrows to one.
    // A batch needs a FULL personal name. "Josh" with no surname is a real
    // person but not a full name, and a RealScout contact with an empty
    // last_name is one Sez cannot tell apart from the next Josh. Those stay
    // in the main file and can go up once a surname is found for them.
    const noSurname = named.filter((r) => (batchAll || r.area === batchArea)
      && r.neverbounce === 'valid' && r.home_on_do_not_mail !== 'yes'
      && (r.first_name || '').trim() && !(r.last_name || '').trim());
    const pool = named.filter((r) => (batchAll || r.area === batchArea)
      && r.neverbounce === 'valid' && r.home_on_do_not_mail !== 'yes'
      && (r.first_name || '').trim() && (r.last_name || '').trim());
    const batch = pool.slice(0, batchSize);
    const slug = (batchArea || 'all-areas').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const bf = path.join(outdir, 'realscout-batch-' + slug + '-' + stamp + '.csv');
    fs.writeFileSync(bf, csv(batch));

    // The same file again in RealScout's own import shape, with the headers
    // and the tier tags batch 1 went up with. Tier 1 is an opener -- somebody
    // who has already read one of Sez's emails -- and Tier 3 is everybody
    // else; the second tag is the community, so RealScout can group them.
    //
    // phone_number is left empty, as it was in batch 1. These numbers are
    // skip-traced, DNC governs calling, and nobody asked for a calling list.
    const CITY_BY_ZIP = { '92014': 'Del Mar', '92067': 'Rancho Santa Fe', '92091': 'Rancho Santa Fe' };
    const IMPORT_COLS = ['email', 'secondary_email', 'secondary_first_name', 'secondary_last_name',
      'first_name', 'last_name', 'phone_number', 'source', 'street_address', 'city',
      'state_abbrev', 'postal_code', 'note', 'tags'];
    const importRow = (r) => ({
      email: r.email, secondary_email: '',
      secondary_first_name: r.second_first_name || '',
      secondary_last_name: r.second_last_name || '',
      first_name: r.first_name, last_name: r.last_name, phone_number: '',
      source: r.lead_source, street_address: r.home_address,
      city: CITY_BY_ZIP[r.postal_code] || 'San Diego', state_abbrev: 'CA',
      postal_code: r.postal_code, note: '',
      // Tier, then community, then the batch -- the order batch 1 went up
      // with, so the first two tags read the same across every send.
      tags: [r.mailchimp_opener === 'yes' ? 'RealScout Tier 1' : 'RealScout Tier 3',
        r.community, batchTag].filter(Boolean).join(','),
    });
    const importCsv = [IMPORT_COLS.join(',')].concat(batch.map((r) => {
      const ir = importRow(r);
      return IMPORT_COLS.map((k) => {
        const v = ir[k] == null ? '' : String(ir[k]);
        return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
      }).join(',');
    })).join('\n') + '\n';
    const imf = path.join(outdir, 'realscout-import-' + batchLabel + '-' + batch.length + '.csv');
    fs.writeFileSync(imf, importCsv);

    // Ready to record once Sez says the import landed. NOT run from here:
    // what RealScout accepted is known only after the import, and batch 1
    // had one row refused out of 24.
    if (batchNumber) {
      const q = (v) => (v ? "'" + String(v).replace(/'/g, "''") + "'" : 'null');
      const ledger = '-- Run AFTER the import, with any refused rows deleted first.\n'
        + 'insert into public.realscout_uploaded (email, apn, batch, uploaded_on) values\n'
        + batch.map((r) => '  (' + q(r.email) + ', ' + q(r.apn) + ', '
          + q('batch-' + batchNumber) + ', ' + q(stamp) + ')').join(',\n')
        + '\non conflict (email) do nothing;\n';
      const lf = path.join(outdir, 'realscout-ledger-' + batchLabel + '.sql');
      fs.writeFileSync(lf, ledger);
      console.log('\n  ' + lf + '  (ledger insert, run after the import)');
    }

    console.log('\nBATCH ' + (batchArea || 'across all areas in order')
      + (batchTag ? ' [' + batchTag + ']' : '') + ': ' + batch.length
      + ' of ' + pool.length + ' valid, named, not at a do-not-mail home');
    console.log('  ' + bf);
    console.log('  ' + imf + '  (RealScout import shape)');
    console.log('\n  #  name / email / address / community / area / opener / source / type / name=email');
    batch.forEach((r, i) => {
      console.log('  ' + String(i + 1).padStart(2) + '  '
        + (r.first_name + ' ' + r.last_name).padEnd(24) + r.email.padEnd(32)
        + (r.home_address || '').padEnd(30) + (r.community || '-').padEnd(22)
        + (r.area || '-').padEnd(26)
        + (r.mailchimp_opener === 'yes' ? 'opener' : '      ').padEnd(8)
        + (r.lead_source || '').padEnd(12) + (r.property_type || '?').padEnd(15)
        + (r.name_matches_email === 'no' ? 'NAME DOES NOT MATCH EMAIL' : r.name_matches_email));
    });
    const mismatched = batch.filter((r) => r.name_matches_email === 'no'
      || r.name_matches_email === 'surname only');
    console.log('\n  Names that do not match the email: ' + mismatched.length);
    for (const r of mismatched) {
      console.log('    ' + (r.first_name + ' ' + r.last_name).padEnd(24) + r.email.padEnd(32)
        + (r.name_matches_email === 'surname only'
          ? 'surname matches, the given name does not'
          : 'neither name is in the address'));
    }
    if (noSurname.length) {
      console.log('\n  Held out of the batch for want of a surname: ' + noSurname.length);
      for (const r of noSurname) {
        console.log('    ' + (r.first_name || '?').padEnd(24) + r.email.padEnd(32) + (r.area || '-'));
      }
    }
    console.log('\n  Left in the pool after this batch, by area:');
    const rest = pool.slice(batch.length);
    const m = new Map();
    for (const r of rest) m.set(r.area || '(none)', (m.get(r.area || '(none)') || 0) + 1);
    for (const a of AREA_ORDER) if (m.get(a)) console.log('    ' + String(m.get(a)).padStart(4) + '  ' + a);
    for (const [k, v] of m) if (!AREA_ORDER.includes(k)) console.log('    ' + String(v).padStart(4) + '  ' + k);
    console.log('    ' + String(rest.length).padStart(4) + '  TOTAL');
  }

  const tally = (rows, key) => {
    const m = new Map();
    for (const r of rows) m.set(r[key] || '(none)', (m.get(r[key] || '(none)') || 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  };

  console.log('\nAlready uploaded to RealScout, held back: ' + alreadyUploaded);
  console.log('On the do-not-upload list, held back: ' + onDoNotUpload);
  console.log('Home already reached by RealScout, held back: ' + alreadyOnRealscout);
  console.log('Sold the home after we last saw them there, held back: ' + soldUp);
  console.log('Same person as one who already said no, held back: ' + alreadyGone);
  console.log('One person on their home twice, second address held back: ' + dropped.length);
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
