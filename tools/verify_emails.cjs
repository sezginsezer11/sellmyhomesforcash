// Verify email addresses with NeverBounce, one community at a time.
//
//   node tools/verify_emails.cjs estimate "Pacific Highlands Ranch"
//   node tools/verify_emails.cjs start <job_id>
//   node tools/verify_emails.cjs fetch <job_id>
//   node tools/verify_emails.cjs status [job_id]
//
// SEZ'S RULES:
//   1. Mark each email with exactly what NeverBounce says, and never delete or
//      change an email. This writes to public.email_verifications and
//      public.email_verification_history ONLY. farm.owner_contacts is never
//      touched, so no address can be lost by running this.
//   2. Keep our own copy: NeverBounce deletes job results after 45-90 days, so
//      every field of every record goes into the history table, append-only.
//
// Credits are spent by `start`, not by `estimate`. A job can be created and
// parsed for free, which is the only honest way to learn what it will cost, so
// estimate first and read the number before starting anything.
//
// Verifying is keyed on the address: the same address sits on several homes,
// and checking it once is one credit rather than several.
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const { createClient } = require(path.join(root, 'node_modules/@supabase/supabase-js/dist/index.cjs'));
for (const line of fs.readFileSync(path.join(root, '.env.local'), 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const KEY = (process.env.NEVERBOUNCE_API_KEY || '').trim();
if (!KEY) { console.error('NEVERBOUNCE_API_KEY is not set in .env.local'); process.exit(1); }
const pub = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false } });
const farm = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY,
  { auth: { persistSession: false }, db: { schema: 'farm' } });

// The key goes in the body or query of the call and nowhere else: never logged,
// never put in an error message.
async function nb(endpoint, body, method = 'POST') {
  const url = 'https://api.neverbounce.com/v4/' + endpoint;
  // A dropped connection on a long job is ordinary, so retry the transport a
  // few times. Only the transport: an answer from NeverBounce that says no is
  // returned as it is, never retried, because repeating a call they already
  // took could spend credits twice.
  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      let res;
      if (method === 'GET') {
        const q = new URLSearchParams({ key: KEY, ...body }).toString();
        res = await fetch(url + '?' + q);
      } else {
        res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: KEY, ...body }) });
      }
      const j = await res.json().catch(() => ({}));
      if (j.status && j.status !== 'success') {
        throw new Error('NeverBounce ' + endpoint + ': ' + (j.message || j.status));
      }
      return j;
    } catch (e) {
      // Their refusal is final; a network fault is worth another go.
      if (/^NeverBounce /.test(e.message)) throw e;
      lastErr = e;
      if (attempt < 4) await new Promise((r) => setTimeout(r, attempt * 3000));
    }
  }
  throw new Error(endpoint + ' failed after 4 tries: ' + (lastErr && lastErr.message));
}
const RESULTS = ['valid', 'invalid', 'disposable', 'catchall', 'unknown'];

// Gmail ignores dots in the local part and anything after a +, and treats
// googlemail.com as gmail.com, so john.smith@, johnsmith@ and john.smith+farm@
// are one inbox and worth one credit, not three.
//
// ONLY for Gmail. Everywhere else a dot is part of the address and folding it
// would merge two different people, so every other domain is left exactly as
// it is. Nothing here is written back: the stored addresses keep their dots,
// and the fold is used solely to decide which one to send and which verdicts
// to copy onto which rows.
function foldKey(raw) {
  const e = (raw || '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 1) return e;
  const domain = e.slice(at + 1);
  if (domain !== 'gmail.com' && domain !== 'googlemail.com') return e;
  const local = e.slice(0, at).split('+')[0].replace(/\./g, '');
  return local ? local + '@gmail.com' : e;
}
const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
// Paging a table needs a stable sort. Without ORDER BY, Postgres may return
// rows in a different order for each range, so the windows overlap and rows
// fall between them -- silently, with no error: an earlier version of this
// read 14,125 of the 18,794 parcels in 92130 and reported the short number as
// fact. orderBy must therefore be unique, or at least unique enough that no
// two rows can swap places between requests.
async function page(client, table, cols, filter, orderBy) {
  if (!orderBy) throw new Error('page(' + table + ') needs an orderBy: an unordered range read loses rows');
  const out = []; for (let i = 0; ; i += 1000) {
    let q = client.from(table).select(cols).order(orderBy, { ascending: true }).range(i, i + 999);
    if (filter) q = filter(q);
    const { data, error } = await q;
    if (error) throw new Error(table + ': ' + error.message);
    out.push(...data); if (data.length < 1000) break;
  } return out;
}

async function emailsFor(area) {
  // "zip:92130" scopes by postcode instead of by community, for the question
  // "everything left in this zip" rather than "this community".
  let apns;
  if (/^zip:/i.test(area)) {
    const zip = area.slice(4).trim();
    apns = new Set((await page(pub, 'mls_parcels_mapped', 'resolved_apn,postal_code',
      (q) => q.like('postal_code', zip + '%').not('resolved_apn', 'is', null), 'resolved_apn'))
      .map((r) => r.resolved_apn));
  } else {
    // Several areas at once, separated by "|". Run together rather than one
    // after another so an address shared by two of them is paid for once.
    const areas = String(area).split('|').map((a) => a.trim()).filter(Boolean);
    apns = new Set((await page(pub, 'parcel_communities', 'apn,area',
      (q) => q.in('area', areas), 'apn')).map((r) => r.apn));
  }
  if (!apns.size) throw new Error('no parcels in "' + area + '"');
  const rows = await page(farm, 'owner_contacts', 'id,apn,value,kind', (q) => q.eq('kind', 'email'), 'id');
  const mine = new Set();
  for (const r of rows) {
    if (!r.apn || !apns.has(r.apn)) continue;
    const e = (r.value || '').trim().toLowerCase();
    if (e.includes('@')) mine.add(e);
  }
  // One inbox, one credit: group the addresses by what Gmail actually
  // delivers to, and send a single representative of each group.
  const groups = new Map();
  for (const e of mine) {
    const k = foldKey(e);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  // Already checked, by inbox rather than by spelling: if any variant of an
  // inbox has a verdict, its twins need no credit either.
  const done = await page(pub, 'email_verifications', 'email', null, 'email');
  const doneFolds = new Set(done.map((r) => foldKey(r.email)));
  const todo = [];
  let foldedAway = 0;
  for (const [k, variants] of groups) {
    foldedAway += variants.length - 1;
    if (doneFolds.has(k)) continue;
    // Send the shortest spelling, which for Gmail is the dotless one.
    todo.push([...variants].sort((a, b) => a.length - b.length || a.localeCompare(b))[0]);
  }
  todo.sort();
  return { inArea: apns.size, found: mine.size, inboxes: groups.size,
    foldedAway, alreadyChecked: groups.size - todo.length, todo };
}

async function cmdEstimate(area) {
  const { inArea, found, inboxes, foldedAway, alreadyChecked, todo } = await emailsFor(area);
  console.log('area                :', area);
  console.log('parcels             :', inArea);
  console.log('distinct addresses  :', found);
  console.log('separate inboxes    :', inboxes, '(' + foldedAway + ' Gmail spellings folded in)');
  console.log('inboxes done already:', alreadyChecked);
  console.log('to check            :', todo.length);
  if (!todo.length) return console.log('\nnothing to do.');
  const before = await nb('account/info', {}, 'GET');
  console.log('credits before      :', before.credits_info.paid_credits_remaining);
  // auto_start false: created and parsed, but NOT run. Costs nothing.
  const job = await nb('jobs/create', {
    input: todo.map((email) => ({ email })),
    input_location: 'supplied',
    filename: ('farm-' + area.toLowerCase().replace(/[^a-z0-9]+/g, '-')).slice(0, 80)
      + '-' + new Date().toISOString().slice(0, 10) + '.csv',
    auto_parse: true,
    auto_start: false,
  });
  console.log('\njob created (NOT started):', job.job_id);
  const st = await nb('jobs/status', { job_id: job.job_id }, 'GET');
  // The counts sit under total.*, and billable is the one that costs money:
  // NeverBounce does not bill duplicates or bad syntax.
  const records = (st.total && st.total.records) ?? null;
  const billable = (st.total && st.total.billable) ?? records;
  console.log('records parsed      :', records);
  console.log('duplicates          :', st.total && st.total.duplicates);
  console.log('bad syntax          :', st.total && st.total.bad_syntax);
  console.log('credits it will use :', billable, '(billable records)');
  console.log('credits left after  :', before.credits_info.paid_credits_remaining - billable);
  console.log('job status          :', st.job_status, '(waiting = parsed but not running)');
  console.log('\nNothing has been spent. To run it:');
  console.log('  node tools/verify_emails.cjs start ' + job.job_id);
}

async function cmdStart(jobId) {
  // Starting a job twice is the one mistake here that costs money, so check
  // first. A run that died halfway is resumed by polling, not by starting again.
  const pre = await nb('jobs/status', { job_id: jobId }, 'GET');
  if (pre.started_at) {
    console.log('already started at', pre.started_at, '- status', pre.job_status);
    console.log('not starting it again; polling instead.');
    if (pre.job_status === 'complete') {
      console.log('totals:', JSON.stringify(pre.total));
      console.log('now: node tools/verify_emails.cjs fetch ' + jobId);
      return;
    }
  }
  const before = await nb('account/info', {}, 'GET');
  console.log('credits before:', before.credits_info.paid_credits_remaining);
  if (!pre.started_at) await nb('jobs/start', { job_id: jobId });
  console.log('started', jobId, '- polling');
  for (let i = 0; i < 240; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    const st = await nb('jobs/status', { job_id: jobId }, 'GET');
    process.stdout.write('\r  ' + st.job_status + ' ' + (st.percent_complete || 0) + '%   ');
    if (st.job_status === 'complete') {
      console.log('\ndone. totals:', JSON.stringify(st.total));
      const after = await nb('account/info', {}, 'GET');
      console.log('credits after :', after.credits_info.paid_credits_remaining);
      console.log('credits used  :', before.credits_info.paid_credits_remaining - after.credits_info.paid_credits_remaining);
      console.log('\nnow: node tools/verify_emails.cjs fetch ' + jobId);
      return;
    }
    if (st.job_status === 'failed') { console.log('\njob failed'); return; }
  }
  console.log('\nstill running; run `fetch` later.');
}

async function cmdFetch(jobId) {
  let items = [], page1 = 1;
  for (;;) {
    const r = await nb('jobs/results', { job_id: jobId, page: page1, items_per_page: 1000 }, 'GET');
    items = items.concat(r.results || []);
    if (!r.results || !r.results.length || page1 >= (r.total_pages || 1)) break;
    page1++;
  }
  console.log('records returned:', items.length);

  // One address was sent per inbox, so the verdict has to be copied back onto
  // every spelling of that inbox we hold. The grouping is recomputed from the
  // stored addresses rather than carried in a file: foldKey is deterministic,
  // so the same inbox groups the same way now as it did at estimate time, and
  // there is no state to go stale or be lost between the two commands.
  const allStored = await page(farm, 'owner_contacts', 'id,value,kind', (q) => q.eq('kind', 'email'), 'id');
  const variantsOf = new Map();
  for (const r of allStored) {
    const e = (r.value || '').trim().toLowerCase();
    if (!e.includes('@')) continue;
    const k = foldKey(e);
    if (!variantsOf.has(k)) variantsOf.set(k, new Set());
    variantsOf.get(k).add(e);
  }

  const verdicts = [], history = [];
  const counts = {};
  let copiedOn = 0;
  const now = new Date().toISOString();
  for (const it of items) {
    const sentAs = ((it.data && (it.data.email || it.data.Email)) || '').trim().toLowerCase();
    if (!sentAs) continue;
    const v = it.verification || {};
    let result = (v.result || '').toLowerCase();
    if (!RESULTS.includes(result)) result = 'unknown';
    counts[result] = (counts[result] || 0) + 1;

    // Every spelling of this inbox, the one that was sent included.
    const fold = foldKey(sentAs);
    const targets = new Set(variantsOf.get(fold) || []);
    targets.add(sentAs);
    copiedOn += targets.size - 1;

    for (const email of targets) {
      verdicts.push({ email, result,
        result_code: typeof v.result_integer === 'number' ? v.result_integer : null,
        flags: Array.isArray(v.flags) ? v.flags : null,
        suggested_correction: v.suggested_correction || null,
        job_id: jobId, checked_at: now });
      // The copy that outlives their retention records WHICH spelling was
      // actually sent, so a verdict on a folded twin can always be traced
      // back to the address the answer was really about.
      history.push({ email, job_id: jobId, result,
        raw: { ...it, _sent_as: sentAs, _folded_from: fold !== email ? fold : null },
        checked_at: now });
    }
  }
  if (copiedOn) console.log('verdicts copied onto folded twins:', copiedOn);
  // History first: the copy that outlives their retention is written before
  // anything that could be overwritten later.
  for (const part of chunk(history, 500)) {
    const { error } = await pub.from('email_verification_history').insert(part);
    if (error) throw new Error('history: ' + error.message);
  }
  for (const part of chunk(verdicts, 500)) {
    const { error } = await pub.from('email_verifications').upsert(part, { onConflict: 'email' });
    if (error) throw new Error('verifications: ' + error.message);
  }
  console.log('stored:', verdicts.length, 'verdicts and', history.length, 'history rows');
  console.log('by result:', JSON.stringify(counts));
}

// What a run would cover and cost, without creating anything at NeverBounce.
// Free, and it leaves no job parked at their end waiting to be started.
async function cmdCount(area) {
  const { inArea, found, inboxes, foldedAway, alreadyChecked, todo } = await emailsFor(area);
  console.log(String(area).padEnd(30),
    'parcels', String(inArea).padStart(6),
    '| addresses', String(found).padStart(6),
    '| inboxes', String(inboxes).padStart(6),
    '| folded', String(foldedAway).padStart(5),
    '| done', String(alreadyChecked).padStart(6),
    '| TO CHECK', String(todo.length).padStart(6));
  return todo.length;
}

async function cmdStatus(jobId) {
  const acct = await nb('account/info', {}, 'GET');
  console.log('credits remaining:', acct.credits_info.paid_credits_remaining);
  if (jobId) console.log(JSON.stringify(await nb('jobs/status', { job_id: jobId }, 'GET'), null, 1));
}

(async () => {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'count' && arg) await cmdCount(arg);
  else if (cmd === 'estimate' && arg) await cmdEstimate(arg);
  else if (cmd === 'start' && arg) await cmdStart(arg);
  else if (cmd === 'fetch' && arg) await cmdFetch(arg);
  else if (cmd === 'status') await cmdStatus(arg);
  else console.log('usage: count "<area|zip:92130>" | estimate "<area>" | start <job_id> | fetch <job_id> | status [job_id]');
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
