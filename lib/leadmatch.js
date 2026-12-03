import { supabaseAdmin } from './supabase';
import { farmDb } from './farm/db';
import { normalizeAddressKey } from './mls';
import { resolveApnsByAddress, apnKey, chunked } from './farm/resolve-apn';

// ===== matching leads to parcels =====
//
// Two rules, kept apart because they answer different questions.
//
//   address  "this lead lives in this home". The lead's own street address,
//            normalised by the same normalizeAddressKey() that keys the MLS
//            and the county's address points, then resolved to an APN.
//            Exact only -- street AND ZIP. A lead with no ZIP is left
//            unmatched rather than guessed at: one street name can exist in
//            two cities, and a wrong pairing is worse than none, because it
//            would put the wrong person's name on a parcel.
//
//   email    "this lead is on record as an owner of this home", through
//            farm.owner_contacts. This catches the owner whose mailing
//            address is somewhere else entirely, which the address rule by
//            definition cannot.
//
// Both write into public.lead_parcel_matches. A lead can hold several rows at
// once -- the home they live in, plus two they own -- and that is a true
// answer rather than a conflict to resolve.

const SOURCES = {
  realscout: {
    table: 'realscout_contacts',
    // RealScout calls the street "street" and the ZIP "zipcode".
    fields: 'id,street,zipcode,email',
    street: (r) => r.street,
    zip: (r) => r.zipcode,
  },
  realgeeks: {
    table: 'realgeeks_leads',
    fields: 'id,street,zip,email',
    street: (r) => r.street,
    zip: (r) => r.zip,
  },
};

export const LEAD_SOURCES = Object.keys(SOURCES);

async function readAllLeads(spec) {
  let all = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin
      .from(spec.table).select(spec.fields).order('id', { ascending: true }).range(from, from + 999);
    if (error) throw Object.assign(new Error(error.message), { code: error.code });
    all = all.concat(data || []);
    if (!data || data.length < 1000) break;
  }
  return all;
}

// Every owner email on file, lowercased, pointing at the parcels that owner is
// on. Read whole rather than queried per lead: one pass over a few thousand
// contacts beats two thousand round trips.
async function ownerEmailIndex() {
  const byEmail = new Map();
  const db = farmDb();
  try {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db
        .from('owner_contacts').select('apn,value')
        .eq('kind', 'email').order('id', { ascending: true }).range(from, from + 999);
      if (error) throw Object.assign(new Error(error.message), { code: error.code });
      for (const r of data || []) {
        const email = (r.value || '').trim().toLowerCase();
        const apn = apnKey(r.apn);
        if (!email || !apn) continue;
        if (!byEmail.has(email)) byEmail.set(email, new Set());
        byEmail.get(email).add(apn);
      }
      if (!data || data.length < 1000) break;
    }
  } catch (e) {
    // The owner contact table is not there yet, or holds nothing. Address
    // matching still works, so this is a note rather than a failure.
    return { byEmail, note: 'Email matching found no owner emails on file (' + e.message + '). Upload the owner contact file to match leads by email.' };
  }
  if (byEmail.size < 5) {
    // Five is not a threshold with meaning -- it is "so few that a reader
    // should be told rather than left to wonder why email matched nothing".
    return {
      byEmail,
      note: byEmail.size === 0
        ? 'No owner email addresses are on file, so nothing could match by email. Upload the owner contact file, then match again. Address matching is unaffected.'
        : `Only ${byEmail.size} owner email address(es) are on file, so email matching had almost nothing to work with. Upload the owner contact file, then match again.`,
    };
  }
  return { byEmail, note: null };
}

// Recomputes every match for one source and replaces what was stored.
// Replacing rather than adding is deliberate: a lead whose address was
// corrected in the CRM should lose its old parcel, not keep both.
export async function matchSource(source) {
  const spec = SOURCES[source];
  if (!spec) throw new Error('Unknown lead source: ' + source);

  const leads = await readAllLeads(spec);
  const notes = [];

  // ---- by address ----
  const keyByLead = new Map();
  for (const l of leads) {
    const street = spec.street(l);
    const zip = spec.zip(l);
    if (!street || !zip) continue;           // exact only: both or neither
    const key = normalizeAddressKey(street, zip);
    if (key) keyByLead.set(l.id, key);
  }
  const { found, sources: addrSources, note } = await resolveApnsByAddress([...keyByLead.values()]);
  if (note) notes.push(note);

  const rows = [];
  for (const [leadId, key] of keyByLead) {
    const apn = found.get(key);
    if (apn) rows.push({ source, lead_id: leadId, apn, method: 'address', matched_on: key });
  }
  const addressMatches = rows.length;

  // ---- by email ----
  const { byEmail, note: emailNote } = await ownerEmailIndex();
  if (emailNote) notes.push(emailNote);
  let emailMatches = 0;
  const ownerEmails = byEmail.size;
  for (const l of leads) {
    const email = (l.email || '').trim().toLowerCase();
    if (!email) continue;
    for (const apn of byEmail.get(email) || []) {
      rows.push({ source, lead_id: l.id, apn, method: 'email', matched_on: email });
      emailMatches++;
    }
  }

  // ---- store ----
  // Cleared and rewritten in one go. The window where this source has no
  // matches is a second on a table only the admin screens read.
  const { error: delErr } = await supabaseAdmin
    .from('lead_parcel_matches').delete().eq('source', source);
  if (delErr) throw Object.assign(new Error(delErr.message), { code: delErr.code });

  for (const part of chunked(rows, 500)) {
    const { error } = await supabaseAdmin
      .from('lead_parcel_matches').upsert(part, { onConflict: 'source,lead_id,method,apn' });
    if (error) throw Object.assign(new Error(error.message), { code: error.code });
  }

  const matchedLeads = new Set(rows.map((r) => r.lead_id));
  const parcels = new Set(rows.map((r) => r.apn));
  return {
    source,
    leads: leads.length,
    leads_with_an_address: keyByLead.size,
    matched_leads: matchedLeads.size,
    unmatched_leads: leads.length - matchedLeads.size,
    address_matches: addressMatches,
    email_matches: emailMatches,
    // How many owner emails there were to match against at all. Without this,
    // "0 by email" reads as "nobody matched" when it really means "there was
    // nothing on file to match with".
    owner_emails_on_file: ownerEmails,
    parcels: parcels.size,
    from_county_points: addrSources.sangis,
    from_mls: addrSources.mls,
    notes,
  };
}

// The matches for a given page of leads, so the list can show a parcel on
// each row without reading the whole table.
export async function matchesForLeads(source, leadIds) {
  const byLead = new Map();
  if (!leadIds.length) return byLead;
  for (const part of chunked(leadIds, 200)) {
    const { data, error } = await supabaseAdmin
      .from('lead_parcel_matches').select('lead_id,apn,method,matched_on')
      .eq('source', source).in('lead_id', part);
    if (error) return byLead;               // not migrated yet; show no matches
    for (const r of data || []) {
      if (!byLead.has(r.lead_id)) byLead.set(r.lead_id, []);
      byLead.get(r.lead_id).push(r);
    }
  }
  return byLead;
}

// Every APN that has a lead, for the parcel search's "has a lead" filter.
export async function matchedApns(sources) {
  const apns = new Set();
  // Built afresh for each page: a supabase-js query builder resolves once, so
  // reusing one across pages would return the first page every time.
  const page = (from) => {
    let q = supabaseAdmin.from('lead_parcel_matches').select('apn');
    if (sources?.length) q = q.in('source', sources);
    // Ordered by the whole primary key. Paging on a column with ties lets the
    // database return rows in a different order between pages, which repeats
    // some and skips others.
    return q.order('source', { ascending: true }).order('lead_id', { ascending: true })
            .order('method', { ascending: true }).order('apn', { ascending: true })
            .range(from, from + 999);
  };
  for (let from = 0; ; from += 1000) {
    const { data, error } = await page(from);
    if (error) return { apns, error };
    for (const r of data || []) apns.add(r.apn);
    if (!data || data.length < 1000) break;
  }
  return { apns, error: null };
}

// Every lead id that has at least one match, for the "matched / not matched"
// filter on the lead lists.
export async function matchedLeadIds(source) {
  const ids = new Set();
  const page = (from) => supabaseAdmin
    .from('lead_parcel_matches').select('lead_id')
    .eq('source', source)
    .order('lead_id', { ascending: true }).order('method', { ascending: true }).order('apn', { ascending: true })
    .range(from, from + 999);
  for (let from = 0; ; from += 1000) {
    const { data, error } = await page(from);
    if (error) return { ids, error };
    for (const r of data || []) ids.add(r.lead_id);
    if (!data || data.length < 1000) break;
  }
  return { ids, error: null };
}
