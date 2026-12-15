// The extension is spelled out so plain Node can load this module too: the
// bundler does not need it, but the scripts that check these numbers against
// the live data do.
import { mailingRow, isMailable } from './mailing-csv.js';

// Where RealScout has a contact in its own lifecycle.
//
// RealScout stores four values -- NURTURED, UNDESIGNATED, OVERAGE, ARCHIVED --
// and the three offered here cover all of them: anything that is neither
// nurtured nor archived is waiting for a nurture slot, which is what
// undesignated and overage both mean. A value RealScout adds later lands in
// "awaiting" rather than disappearing from every filter.
//
// One copy, imported by the RealScout page and by the Main Database's
// RealScout tab, so the two can never disagree about what "awaiting" means.

export const NURTURE_OPTIONS = [
  ['nurtured', 'Nurtured', 'In a nurture campaign in RealScout'],
  ['awaiting', 'Awaiting nurture', 'Synced but not in a campaign: undesignated, or overage when the plan is full'],
  ['archived', 'Archived', 'Archived in RealScout'],
];

export function nurtureOf(contact) {
  const v = (contact.status || '').toUpperCase();
  if (v === 'NURTURED') return 'nurtured';
  if (v === 'ARCHIVED') return 'archived';
  return 'awaiting';
}

// What the page opens on: the ones actually being nurtured.
export const NURTURE_DEFAULT = ['nurtured'];

export function nurtureCounts(contacts) {
  const n = { nurtured: 0, awaiting: 0, archived: 0 };
  for (const c of contacts) n[nurtureOf(c)] += 1;
  return n;
}

// ---- the mailing address ----
//
// RealScout cannot filter its contacts by home address at all, which is the
// one thing a mail drop is built on. The addresses are here, so the filter is
// here too -- and it has to agree with the export to the letter, so both go
// through the same row builder. "Has a mailing address" means exactly "this
// contact produces a line in the mailing CSV", never an approximation of it.


export function realscoutMailingRow(c) {
  return mailingRow({
    name: [c.first_name, c.last_name].filter(Boolean).join(' '),
    address: c.street,
    city: c.city,
    state: c.state,
    zip: c.zipcode,
  });
}

export const hasMailingAddress = (c) => isMailable(realscoutMailingRow(c));
