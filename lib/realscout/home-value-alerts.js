import { normalizeAddressKey } from '../mls';

// RealScout's schedule vocabulary, from the API's own enum. MANUAL is their
// word for paused: the alert exists and never sends by itself. The agent
// screen counts "Active" and "Manual" as if they were separate kinds of
// alert, but they are one field with five possible values.
export const SCHEDULES = ['MONTHLY', 'QUARTERLY', 'BIANNUALLY', 'ANNUALLY', 'MANUAL'];

export const SCHEDULE_LABELS = {
  MONTHLY: 'Monthly',
  QUARTERLY: 'Quarterly',
  BIANNUALLY: 'Twice a year',
  ANNUALLY: 'Yearly',
  MANUAL: 'Manual (paused)',
};

const str = (v) => {
  const s = v == null ? '' : String(v).trim();
  return s === '' ? null : s;
};
const int = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
};
const when = (v) => {
  const s = str(v);
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

// One alert from GET /home-value-alerts into one stored row. Returns null for
// a payload with no id, which there should never be -- id is required by the
// schema -- but a row with no primary key would fail the whole upsert batch
// and lose the 99 good alerts beside it.
export function alertRow(a) {
  if (!a || typeof a !== 'object') return null;
  const id = str(a.id);
  if (!id) return null;

  const address = str(a.address);
  const zipcode = str(a.zipcode);

  // The same key the MLS and the owner data use, so an alert can be placed on
  // a parcel at all. Needs both halves: "6658 Elegante Way" with no ZIP
  // matches a street name in four cities.
  const address_key = address && zipcode ? normalizeAddressKey(address, zipcode) : null;

  // schedule is a free string in the list response even though create and
  // update constrain it to the enum, so it is upper-cased here and anything
  // outside the five known values is kept verbatim rather than dropped -- a
  // sixth value RealScout adds later should show up as itself, not vanish.
  const rawSchedule = str(a.schedule);
  const schedule = rawSchedule ? rawSchedule.toUpperCase() : null;

  return {
    id,
    contact_id: str(a.contact?.id),
    contact_url: str(a.contact?.realscout_url),
    address,
    city: str(a.city),
    state: str(a.state),
    zipcode,
    address_key,
    // Filled in separately, once the addresses of a page are resolved in one
    // query instead of one per alert.
    resolved_apn: null,
    schedule,
    // Trusted from the API where it says, and worked out from the schedule
    // where it does not: MANUAL is paused by definition, per the update
    // endpoint ("MANUAL pauses it; any other value resumes it").
    disabled: typeof a.disabled === 'boolean'
      ? a.disabled
      : (schedule ? schedule === 'MANUAL' : null),
    agent_valuation: int(a.agent_valuation),
    agent_value_low: int(a.agent_value_low),
    agent_value_high: int(a.agent_value_high),
    agent_valuation_updated_at: when(a.agent_valuation_updated_at),
    last_sent_at: when(a.last_sent_at),
    next_send_at: when(a.next_send_at),
    rs_created_at: when(a.created_at),
    rs_updated_at: when(a.updated_at),
    realscout_url: str(a.realscout_url),
  };
}

// What Sez's Home Value Alerts screen counts, worked out from the stored
// rows, so the numbers here can be held against the ones he can see.
export function alertTotals(rows) {
  const out = { total: 0, active: 0, manual: 0, by_schedule: {}, no_schedule: 0 };
  for (const r of rows || []) {
    out.total += 1;
    const s = r.schedule || null;
    if (!s) { out.no_schedule += 1; continue; }
    out.by_schedule[s] = (out.by_schedule[s] || 0) + 1;
    if (s === 'MANUAL' || r.disabled === true) out.manual += 1;
    else out.active += 1;
  }
  return out;
}
