'use client';

import { Fragment, useState, useEffect, useRef, useCallback } from 'react';
import { supabaseBrowser } from '../../../lib/supabase-browser';
// The lead lists are mounted here as tabs, and on their own pages, from one
// copy -- seeing a lead beside the parcel it matches is the point of having
// them in the Main Database at all.
import CommunityMapPicker from '../../../components/admin/CommunityMapPicker';
// Cutting the file up happens in the browser, next to the parser that reads it,
// so the two can never disagree about where the header is.
import { splitFarmCsv } from '../../../lib/farm/import';
// The six columns a mail house merges against, built the same way here as on
// the lead lists so one mail drop can come from both.
import { mailingRow, mailingCsv, isMailable } from '../../../lib/mailing-csv';

// The Main Database: one row per parcel, keyed by APN. It merges the homeowner
// database (farm schema) with every parcel seen in an MLS export, so the page
// is useful before the first title import and shows import coverage after.

// How many rows a page holds. 50 by default because that is a screenful you
// can actually read; the larger sizes are there for the times you want to
// scan or export a whole community at once. 500 is the server's own cap.
const PAGE_SIZES = [50, 100, 250, 500];
const PAGE = 50;

const fmtDate = (v) => (v ? new Date(v + 'T00:00:00').toLocaleDateString() : '—');
const fmtMoney = (v) => (v == null ? '—' : '$' + Number(v).toLocaleString());
const fmtNum = (v) => (v == null ? '—' : Number(v).toLocaleString());

// Written with the dashes San Diego County uses, from the digits we store.
// Some MLS exports carry no APN at all; those rows say so rather than showing
// a number assembled out of the address.
const fmtApn = (a) =>
  !a ? 'no APN' : a.length === 10 ? `${a.slice(0, 3)}-${a.slice(3, 6)}-${a.slice(6, 8)}-${a.slice(8)}` : a;

const STATUS_LABEL = {
  active: 'Active', pending: 'Pending', sold: 'Sold',
  expired: 'Expired', canceled: 'Canceled', withdrawn: 'Withdrawn',
  unknown: 'Unknown', none: 'Never listed',
};

const SOURCES = [
  ['all', 'All parcels'],
  // The two halves of the parcel list: homes the MLS has seen, and homes only
  // the county knows -- bought once and never sold again.
  ['listed', 'Listed at some point'],
  ['unlisted', 'Never listed'],
  ['farm', 'In homeowner database'],
  ['mls', 'MLS only (not imported)'],
  ['owned', 'Has owner on file'],
];

// [sort key, heading, extra class]. A null key means the column can't be sorted
// server-side — owner, mailing address and "in database" come from the farm
// schema, fetched for the rows already chosen, so sorting by them would reorder
// this page alone and misrepresent the other 14,900 parcels.
const COLUMNS = [
  ['address', 'Address', 'f-addr'],
  ['apn', 'APN', null],
  // Near the front rather than out at the end with "In database": it is a
  // column you sort by and then read down, which you cannot do if it sits
  // past fourteen others off the right-hand edge.
  ['seller_score', 'Seller score', 'f-r'],
  [null, 'Owner', null],
  [null, 'Mailing address', null],
  ['community', 'Community', null],
  ['area', 'Area', null],
  ['zip', 'ZIP', null],
  ['beds', 'Beds', 'f-r'],
  ['baths', 'Baths', 'f-r'],
  ['sqft', 'Sq ft', 'f-r'],
  ['built', 'Built', 'f-r'],
  ['sale_date', 'Last sale', null],
  ['sale_price', 'Sale price', 'f-r'],
  ['status', 'MLS status', null],
  ['off_market', 'Off market', null],
  ['times_listed', 'Times listed', 'f-r'],
  [null, 'In database', null],
];

// Everything the filter bar can hold, in one place: the Search button copies
// this shape across to what's actually being queried.
const EMPTY = {
  q: '', address: '', community: '', mapped: [], elementary: [], middle: [], high: [],
  zip: '', zipNot: '', areas: [], statuses: [], offFrom: '', offTo: '', priceMin: '', priceMax: '',
  sqftMin: '', sqftMax: '', beds: '', baths: '', builtFrom: '', builtTo: '',
  subTypes: [], lists: [], tags: [], source: 'all',
  // The seller score. One of '' (any), 'none' (nobody has scored it), a band
  // like '40-49', or 'custom' -- and for 'custom' alone, the two boxes below.
  // The band is kept as the band rather than as the numbers it stands for, so
  // the dropdown can show which one is chosen after a reload.
  scoreBand: '', scoreMin: '', scoreMax: '', occupancy: '',
  // What you have to reach the owner with: any of ['owner','phone','email',
  // 'callable'], or the 'no-' form of the first three. ANDed, so picking phone
  // and email means both.
  contacts: [],
  // Which NeverBounce verdicts count, ORed: any of ['valid','invalid',
  // 'catchall','unknown','disposable','unchecked']. A home qualifies if one of
  // its addresses came back any of them.
  nb: [],
  // Which lead sources must point at a parcel for it to show: any of
  // ['realscout', 'realgeeks'], '-realscout' / '-realgeeks' for the ones that
  // must NOT, or ['none'] for the parcels no lead points at.
  leads: [],
  // Which styles of email address count, ORed: provider keys like 'gmail',
  // plus 'personal' for all of them at once, 'company' and 'edu'.
  emails: [],
};

// What the page opens on, and what Reset goes back to. Sez asked for Sterling
// in 92130: 25 parcels instead of 15,017, so the first screen is the one he
// actually works in rather than the top of the alphabet. The ZIP is kept
// alongside the community even though every Sterling parcel is in 92130 — it is
// the filter he named, and it costs nothing.
// "Clear all" on the chip empties it completely.
const DEFAULT_FILTERS = { ...EMPTY, zip: '92130', mapped: ['Sterling'] };

// "Has a lead" is a fixed little list rather than something fetched: there are
// only ever these answers, and asking the server for them would be a round trip
// to be told what we already know.
// What the page opens on: the usual view, unless a ?q= arrived on the URL.
function openingFilters() {
  if (typeof window === 'undefined') return DEFAULT_FILTERS;
  const q = new URLSearchParams(window.location.search).get('q');
  // A linked APN means "show me this one parcel", so the Sterling community
  // and ZIP would only hide it.
  return q ? { ...EMPTY, q } : DEFAULT_FILTERS;
}

// Both directions, because "everyone in RealScout who is not already in Real
// Geeks" is the list a campaign is actually built from. Picking several of the
// "has" options widens the answer (either one counts); picking a "not in"
// narrows it, and they stack: Has a RealScout contact + Not in Real Geeks is
// the homes only RealScout knows.
// What the homeowner database holds for a parcel. These are ANDed: "Has a
// phone number" + "Has an email address" is the list you can both call and
// write to, not either.
//
// "not on DNC" is its own option because it has to be: the owner files mark
// numbers Public DNC, and "has a phone number" and "has a number you may call"
// should be very different lists.
//
// IT FILTERS PROPERLY NOW, AS OF 22 DECEMBER. 41,931 of the 73,348 stored
// numbers are marked on DNC -- 57.2% -- and 1,910 homes have a phone number
// but not one anyone may call. "Has a phone not on DNC" returns 13,807 parcels
// where "Has a phone number" returns 15,717. This morning the two were
// identical, because only 6 numbers in the whole table were flagged.
//
// What was wrong was never the logic: it was that nothing had read the column.
// Both owner files were imported on 4 December, at 01:17 and 07:30 UTC, and the
// commit that taught the importer to read "Phone n DNC" landed at 08:01 that
// morning -- 31 minutes after the second. The flags sat in the raw rows in
// farm.import_rows the whole time: 81,683 "Public DNC" values across the two
// title files, plus 15,381 more from the PropStream export.
//
// So the flags were taken from the raw rows of all three batches and matched
// onto the stored numbers by digits alone, with a leading 1 dropped, which is
// how 41,043 distinct DNC numbers reached 36,866 title rows that had none.
// A number carries its own DNC status, so flagging it on one home flags it on
// every home it appears on, whatever file it came from. Nothing was ever
// unflagged.
//
// WHAT IT STILL CANNOT SEE: a number that appears in no file's DNC column is
// treated as callable. That is an absence of evidence, not a clean number, and
// it is the one thing this filter still cannot tell you.
const CONTACT_TITLES = {
  'owner-1': 'PropStream resolved a real person as Owner 1 -- it has a first name for them, not just the trust. 6,317 homes.',
  'owner-2': 'PropStream resolved a real person as Owner 2, a second name on title. 5,903 homes.',
  'named-person': 'Somebody is named here as a person: Owner 1, Owner 2, or the buyer on the last sale. 13,148 homes.',
  'no-named-person': 'Only a trust, an LLC or a company -- no person resolved behind it. 18,434 homes.',
  owner: 'A name is on file for this parcel from the title data.',
  phone: 'At least one phone number is on file.',
  callable: 'Filters properly as of 22 December. 41,931 of the 73,348 stored numbers are marked on DNC (57.2%), and 1,910 homes have a phone but none you may call, so this returns 13,807 parcels against 15,717 for "Has a phone number". The flags had been sitting unread in the raw import rows since 4 December; they were matched onto the stored numbers by digits, so a number flagged on one home is flagged on every home it appears on. The remaining limit: a number no file marks is treated as callable, which is an absence of evidence rather than a clean number.',
  email: 'At least one email address is on file.',
  'no-owner': 'No name on file for this parcel.',
  'no-phone': 'No phone number on file.',
  'no-email': 'No email address on file.',
  // Pacific Highlands Ranch only, verified 22 December. Every other community
  // is unchecked, so "no verified email" mostly means "not looked at yet".
  'verified-email': 'NeverBounce accepted at least one address here. Checked for Pacific Highlands Ranch on 22 December: 6,171 addresses, of which 3,368 came back good, covering 2,250 homes on this tab. No other community has been checked, so this is a PHR filter in practice.',
  'no-verified-email': 'No address here has been accepted. Read it as "not yet checked" rather than "bad": only Pacific Highlands Ranch has been run, so every home elsewhere lands here whatever the state of its email.',
  'doubtful-email': 'NeverBounce could not settle an address here \u2014 a catch-all domain that accepts anything, or a server that would not answer. 2,189 of the 6,171 PHR addresses came back unknown and 261 catch-all, which is 1,744 homes. Not evidence of a bad address, and not evidence of a good one.',
  'invalid-email': 'NeverBounce rejected an address here: the mailbox does not exist. 349 of the 6,171 PHR addresses, across 354 homes, 86 of which have no good address left. The address is kept, as you asked \u2014 it is marked, never deleted.',
};

const CONTACT_OPTIONS = [
  { value: 'owner', label: 'Has an owner on file' },
  { value: 'phone', label: 'Has a phone number' },
  { value: 'callable', label: 'Has a phone not on DNC' },
  { value: 'email', label: 'Has an email address' },
  { value: 'no-phone', label: 'No phone number' },
  { value: 'no-email', label: 'No email address' },
  { value: 'no-owner', label: 'No owner on file' },
  { value: 'verified-email', label: 'Has a verified email' },
  { value: 'no-verified-email', label: 'No verified email' },
  { value: 'doubtful-email', label: 'Email could not be settled' },
  { value: 'invalid-email', label: 'Has an email that is dead' },
  { value: 'owner-1', label: 'Owner 1 is a person' },
  { value: 'owner-2', label: 'Owner 2 is a person' },
  { value: 'named-person', label: 'Has a named person, not just a trust' },
  { value: 'no-named-person', label: 'Only a trust or company' },
];

// What NeverBounce said about the addresses on a home.
//
// These OR each other, unlike the contact boxes: Sez picks the verdicts he is
// willing to work with, and a home qualifies if ANY address on it came back
// one of them. Ticking valid and catch-all means "either", because "a home
// holding one of each" is not a list anybody wants.
const NB_OPTIONS = [
  { value: 'valid', label: 'Valid' },
  { value: 'invalid', label: 'Invalid (dead)' },
  { value: 'catchall', label: 'Catch-all' },
  { value: 'unknown', label: 'Unproven (unknown)' },
  { value: 'disposable', label: 'Disposable' },
  { value: 'unchecked', label: 'Not checked' },
];
const NB_TITLES = {
  valid: 'NeverBounce delivered to this address and the mailbox accepted it. 11,546 homes.',
  invalid: 'The mailbox does not exist. Still fine to post a letter to -- the house is real, the inbox is not. 2,227 homes.',
  catchall: 'The domain accepts anything sent to it, so NeverBounce could not tell whether this particular mailbox exists. 1,706 homes.',
  unknown: 'The mail server would not answer either way. Not a verdict, just no answer -- these may well be live. 9,543 homes.',
  disposable: 'A throwaway address from a temporary-mailbox service. 16 homes.',
  unchecked: 'An address on this home has never been sent to NeverBounce. 57 homes.',
};

// What sort of email address the owner uses. Ordered by how many parcels in
// the four ZIPs actually have one, because a list ordered by anything else
// makes you hunt for Gmail.
//
// These OR each other: Gmail + AOL is either, not both. A home can hold
// several -- two owners, or one who writes from work as well -- so a parcel
// shows up under each style it has.
//
// The groupings follow who runs the mailbox, not the spelling: Hotmail,
// Outlook, MSN and Live are all Microsoft, but Hotmail is kept apart because
// an address someone has kept since Hotmail was Hotmail says something that
// a new outlook.com does not.
const EMAIL_OPTIONS = [
  { value: 'gmail', label: 'Gmail' },
  { value: 'yahoo', label: 'Yahoo' },
  { value: 'hotmail', label: 'Hotmail' },
  { value: 'aol', label: 'AOL' },
  { value: 'att', label: 'AT&T / SBC / Pacbell' },
  { value: 'spectrum', label: 'Road Runner / Spectrum' },
  { value: 'microsoft', label: 'Outlook / MSN / Live' },
  { value: 'comcast', label: 'Comcast' },
  { value: 'apple', label: 'iCloud / me.com' },
  { value: 'verizon', label: 'Verizon / Frontier' },
  { value: 'cox', label: 'Cox' },
  { value: 'other_personal', label: 'Another personal provider' },
  { value: 'personal', label: 'Any personal provider' },
  { value: 'company', label: 'Company domain' },
  { value: 'edu', label: '.edu address' },
];

const EMAIL_TITLES = {
  aol: 'aol.com, and the rest of what AOL ran: CompuServe, Netscape, AIM.',
  att: 'att.net, sbcglobal.net, pacbell.net, bellsouth.net, prodigy.net and the other Bell names.',
  spectrum: 'san.rr.com and every other rr.com, plus roadrunner.com and charter.net.',
  apple: 'icloud.com, me.com, mac.com.',
  verizon: 'verizon.net, frontier, GTE, CenturyTel and the old US West names.',
  other_personal: 'A consumer provider outside the big names — EarthLink, Juno, NetZero, Excite, a regional cable or DSL account, Proton, or a provider from outside the US.',
  personal: 'Any of the consumer providers above, in one pick.',
  company: 'A domain that is none of the consumer providers and not a .edu — in practice an employer or the owner\u2019s own business. Qualcomm, Scripps Health and a long tail of law and finance firms lead it here. A small provider nobody has listed yet would land here too: add it to public.email_domain_styles and it moves.',
  edu: 'Any address ending .edu — UCSD leads it by a distance.',
  gmail: 'gmail.com and googlemail.com.',
};

// The full label for a style, for tooltips: built from the options above so
// there is one place to rename a provider.
const EMAIL_LABELS = Object.fromEntries(EMAIL_OPTIONS.map((o) => [o.value, o.label]));

// A parcel's styles, for the row drawer. Short labels: the drawer has no room
// for "AT&T / SBC / Pacbell".
const EMAIL_SHORT = {
  gmail: 'Gmail', yahoo: 'Yahoo', hotmail: 'Hotmail', aol: 'AOL',
  att: 'AT&T', spectrum: 'Spectrum', microsoft: 'Outlook', comcast: 'Comcast',
  apple: 'iCloud', verizon: 'Verizon', cox: 'Cox',
  other_personal: 'Other personal', company: 'Company', edu: '.edu',
};

// Keep a pick and its opposite from being asked for at once, the same way the
// lead filter does.
// Ticking "Owner 1 is a person" and "Only a trust" at once asks for nothing,
// so the newer pick wins, as it does for the other opposed pairs.
function normalizeContacts(prev, next) {
  const added = next.filter((v) => !prev.includes(v));
  let out = next;
  for (const a of added) {
    const opposite = a.startsWith('no-') ? a.slice(3) : 'no-' + a;
    out = out.filter((v) => v !== opposite);
    // A parcel with no owner has nothing else either.
    if (a === 'no-owner') out = out.filter((v) => v === 'no-owner' || v.startsWith('no-'));
    if (a === 'owner' || a === 'phone' || a === 'callable' || a === 'email') out = out.filter((v) => v !== 'no-owner');
    // Every callable number is a phone number, so asking for both says nothing
    // the stricter one does not already say.
    if (a === 'callable') out = out.filter((v) => v !== 'phone');
    if (a === 'phone') out = out.filter((v) => v !== 'callable');
    // A home with no person named cannot have Owner 1 or Owner 2 as a person.
    if (a === 'no-named-person') out = out.filter((v) => v !== 'owner-1' && v !== 'owner-2' && v !== 'named-person');
    if (a === 'owner-1' || a === 'owner-2' || a === 'named-person') out = out.filter((v) => v !== 'no-named-person');
  }
  return out;
}

// Minimums, not closed bands: "40+" is every parcel worth at least a 40,
// which is the question being asked of this list -- who is worth the call.
// A closed 40-49 answers a different one, and made you pick several bands to
// ask the only question you wanted.
//
// So each option sets a floor and no ceiling. The value is the floor itself;
// the label wears the plus.
//
// 'none' is its own answer and not the bottom of the scale: 28,528 of the
// 31,492 parcels in the four ZIPs have never been scored, and letting a floor
// sweep them in would make every option mean "almost everything". A floor
// matches scored parcels only.
// Owner occupied, or not. One choice, not a multi-select: a home cannot be
// both, and two ticks that ANDed to nothing would be a filter that looks set
// and matches zero.
//
// Three states, and the third is the point. The rule is the one the "lives
// elsewhere" label on the owner panel already uses -- the earliest-filed
// current owner's mailing address, stripped of punctuation, against the
// property's own address key -- and it can only answer where there IS an
// owner on file. 16,752 of the 31,911 parcels have none. Calling those owner
// occupied, as a two-way split would have to, states something about 16,752
// homes that nothing in the data supports, so they get their own choice and
// neither of the other two includes them.
const OCCUPANCY = [
  ['', 'Any occupancy'],
  ['owner', 'Owner occupied'],
  ['absentee', 'Non owner occupied'],
  ['unknown', 'Occupancy not known'],
];
const OCCUPANCY_TITLES = {
  '': 'Owner occupied or not, by whether the owner on file mails to the property itself.',
  owner: 'The owner on file mails to this property, so they appear to live in it. 11,683 parcels.',
  absentee: 'The owner on file mails somewhere else — the same test as the "lives elsewhere" label on the owner panel. 3,476 parcels. Includes the 17 parcels carrying the Airoso owner pileup, which read as non owner occupied until that is fixed.',
  unknown: 'No owner on file, so there is nothing to compare. 16,752 parcels — more than half the farm, and the reason this is not a two-way split.',
};

const SCORE_BANDS = [
  ['', 'Any score'],
  ...Array.from({ length: 9 }, (_, i) => {
    const min = (i + 1) * 10;
    return [String(min), `${min}+`];
  }),
  ['custom', 'Custom…'],
  ['none', 'No score'],
];

// What a chosen option asks the server for. The two boxes are only read for
// 'custom'; a minimum carries its own number, so the one cannot contradict
// the other. A minimum sends no ceiling at all -- "80+" has to keep matching
// a 93 the day a rescore produces one.
function scoreQuery(f) {
  if (f.scoreBand === 'none') return { none: true };
  if (f.scoreBand === 'custom') return { min: f.scoreMin, max: f.scoreMax };
  if (f.scoreBand) return { min: f.scoreBand };
  return {};
}

// Three lists a person can already be on, and the things they have done.
//
// EVERY TICK IS AN "AND". RealScout contact + In Mailchimp gives the homes
// that are both, not either. Sez asked for this on 21 December, replacing the
// old reading where the three lists widened each other -- and it is the right
// way round: "on either list" has 5,379 answers and tells you nothing, while
// "on the list AND reads it AND neither CRM has them" is a morning's calls.
//
// Which means the only picks that cannot sit together are the ones that
// contradict outright: a thing and its "not", and "No lead at all" against
// either CRM. normalizeLeads below resolves exactly those and leaves every
// other combination alone.
//
// "No lead at all" still means no RealScout contact and no Real Geeks lead --
// Mailchimp is not folded into it. Under AND it is simply the two exclusions
// at once, and it now combines with the rest, so "In Mailchimp" + "No lead at
// all" reads as "on the email list, and neither CRM has them".
const LEAD_OPTIONS = [
  { value: 'realscout', label: 'Has a RealScout contact' },
  { value: 'realgeeks', label: 'Has a Real Geeks lead' },
  { value: 'mailchimp', label: 'In Mailchimp' },
  { value: '-realscout', label: 'Not in RealScout' },
  { value: '-realgeeks', label: 'Not in Real Geeks' },
  { value: '-mailchimp', label: 'Not in Mailchimp' },
  { value: 'none', label: 'No lead at all' },
  { value: 'failed_listing', label: "Listing that didn't sell" },
  { value: 'value_interest', label: 'Home value interest' },
  { value: 'mailchimp_open', label: 'Opened a Mailchimp email at least once' },
  { value: 'mailchimp_subscribed', label: 'Still subscribed in Mailchimp' },
  { value: 'realgeeks_subscribed', label: 'Still subscribed to Real Geeks' },
  // The two do-not-add blocks. The "not" form is the one worth having and so
  // it comes first: the question is who may still be added, not who was
  // archived. Both read live, so someone archived this morning is blocked
  // this afternoon without a rebuild.
  { value: '-rs_archived', label: 'Not archived on RealScout' },
  { value: 'rs_archived', label: 'Archived on RealScout' },
  { value: '-mc_unsubscribed', label: 'Not unsubscribed in Mailchimp' },
  { value: 'mc_unsubscribed', label: 'Unsubscribed in Mailchimp' },
  { value: '-mc_bounced', label: 'Mailchimp address has not bounced' },
  { value: 'mc_bounced', label: 'Mailchimp address bounced' },
];

// What each one means, where there is room to say it. The two signals need it
// most: both are a claim about this owner rather than about the house.
const LEAD_TITLES = {
  realscout: 'A RealScout contact is matched to this parcel. Combines with every other tick as AND.',
  realgeeks: 'A Real Geeks lead is matched to this parcel. Combines with every other tick as AND.',
  mailchimp: 'Someone in the Mailchimp audience matched this parcel — by an owner email on file, or by their own address. Subscribed, unsubscribed and cleaned all count as being in the audience.',
  '-mailchimp': 'Nobody in the Mailchimp audience matched this parcel.',
  '-realscout': 'No RealScout contact is matched to this parcel.',
  '-realgeeks': 'No Real Geeks lead is matched to this parcel.',
  none: 'No RealScout contact and no Real Geeks lead — the same as ticking both "Not in" boxes. Mailchimp is not counted here, so add "Not in Mailchimp" as well if you want homes on none of the three.',
  failed_listing: "Listed and did not sell since the owner bought it: expired, canceled or withdrawn after the last recorded purchase. A listing that failed under a previous owner doesn't count.",
  value_interest: 'Someone matched to this parcel asked what it is worth — a RealScout home report view, or a Real Geeks valuation request.',
  mailchimp_open: 'Someone on this parcel has opened at least one Mailchimp email, from the "Opened at least once" segment of 21 December. Narrows rather than widens: an opener is always in the audience, so this is "In Mailchimp, and they read it". Counts people who have since unsubscribed — they still read one.',
  mailchimp_subscribed: 'Someone on this parcel is still subscribed, as against unsubscribed or cleaned, in the 19 December audience export. Tick it with "Opened at least once" for the homes you may still write to that have shown they read. On a home with two members those can be two different people — 38 homes are like that.',
  realgeeks_subscribed: 'A Real Geeks lead on this parcel has not opted out of email, has an address on file, and that address has not been marked bad. Sales status is not counted: "Dead" means the deal died, not that they asked you to stop, and those are often the ones worth a second try.',
  '-rs_archived': 'Safe to add to RealScout: nobody archived on RealScout lives here. 121 homes are blocked — 121 because an archived contact is matched to them, 36 because an owner on file uses an archived contact\u2019s email (all 36 are inside the 121). The mailing export already holds these back on its own.',
  rs_archived: 'Someone archived on RealScout is matched to this home, or an owner here uses an archived contact\u2019s email. Blocking the home and not only the address is deliberate: a spouse or a work address at the same door is the same doorstep to the person who archived themselves. 374 contacts are archived; they cover 121 homes.',
  '-mc_unsubscribed': 'Nobody here unsubscribed in Mailchimp. 196 homes are blocked. Bounced addresses are a separate pick, because the reason is different.',
  mc_unsubscribed: 'Someone on this home unsubscribed in Mailchimp — 260 member rows across 196 homes, 81 of them matched by their own email address and the rest by the home. Bounced ("cleaned") members are counted under the bounced pick instead, so this label stays true.',
  '-mc_bounced': 'No Mailchimp address here has bounced. 759 homes are blocked, which is the largest of the three blocks by some way.',
  mc_bounced: 'A Mailchimp address on this home bounced — "cleaned" in the audience, 1,007 member rows across 759 homes, 195 distinct addresses matched by email. Nobody refused anything here: the address is simply dead. Blocked on your instruction of 22 December, and kept apart from "unsubscribed" because the two are not the same fact.',
};

// Which picks are a claim about what the owner DID rather than about which
// list they are on. Kept apart only because a signal has no "not" form, so
// nothing can contradict it.
const LEAD_SIGNALS = ['failed_listing', 'value_interest', 'mailchimp_open', 'mailchimp_subscribed',
  'realgeeks_subscribed'];

// Under AND the only impossible combinations are the self-contradictory ones,
// and there are just two kinds: a pick against its own "not", and "No lead at
// all" against a CRM it says you do not have. Everything else is a legitimate
// narrowing and is left exactly as ticked -- this used to drop picks that are
// now the whole point of the dropdown.
//
// Resolved in favour of what was just clicked, so a click never does nothing.
function normalizeLeads(prev, next) {
  const added = next.filter((v) => !prev.includes(v));
  let out = next;
  for (const a of added) {
    if (a === 'none') {
      // "No lead at all" says both CRMs are absent, so it cannot sit beside
      // either one being present. It leaves Mailchimp and the signals alone.
      out = out.filter((v) => v !== 'realscout' && v !== 'realgeeks');
    } else if (a === 'realscout' || a === 'realgeeks') {
      out = out.filter((v) => v !== 'none');
    }
    if (!LEAD_SIGNALS.includes(a)) {
      const opposite = a.startsWith('-') ? a.slice(1) : '-' + a;
      out = out.filter((v) => v !== opposite);
    }
  }
  return out;
}

// ===== one home, everything on file =====
//
// The table has one line per parcel and cannot hold a person's four phone
// numbers and three email addresses. Clicking the address asks for them.
//
// The DNC badge is not decoration. A number marked Public DNC is one the law
// says not to call, and 44,381 of the first owner file's numbers carried that
// mark -- so it is shown on the number itself, where the decision to dial is
// made, not summarised somewhere above.
function outsideLinks(row) {
  const full = [row.address, row.city, row.zip].filter(Boolean).join(', ');
  const q = encodeURIComponent(full || row.address || '');
  return {
    maps: `https://www.google.com/maps/search/?api=1&query=${q}`,
    // Zillow has no public search API; this is its own search URL shape, so
    // it lands on the home when Zillow knows the address and on a search for
    // it when they don't.
    zillow: `https://www.zillow.com/homes/${q}_rb/`,
  };
}

// Everything on file for one parcel, fetched once per APN. The drawer and the
// row that opens under the table both run this, so the two can never end up
// describing the same home differently.
function useParcelDetail(token, apn) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let live = true;
    setLoading(true); setErr(''); setData(null);
    if (!apn) { setLoading(false); setErr('This parcel has no APN, so nothing in the homeowner database can be keyed to it.'); return; }
    (async () => {
      try {
        const res = await fetch('/api/farm?detail=' + encodeURIComponent(apn), {
          headers: { Authorization: 'Bearer ' + token },
        });
        const j = await res.json();
        if (!live) return;
        if (!res.ok) setErr(j.error || 'Could not load this home.');
        else setData(j);
      } catch (e) { if (live) setErr(e.message || 'Could not load this home.'); }
      if (live) setLoading(false);
    })();
    return () => { live = false; };
  }, [apn, token]);

  return { data, err, loading };
}

// A figure the MLS does not have, taken from the county record instead.
//
// Sez's rule: the MLS always wins where it has a value. A home that was never
// listed has no MLS value at all, which is why 10437 Abalone Landing Ter sat
// blank on every line while the county had all of it. The county figure is
// labelled, never silently mixed in with the MLS ones.
function Fact({ label, mls, county, fmt = (v) => v }) {
  const hasMls = mls !== null && mls !== undefined && mls !== '';
  const hasCounty = !hasMls && county !== null && county !== undefined && county !== '';
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {hasMls ? fmt(mls) : hasCounty ? fmt(county) : '—'}
        {hasCounty && (
          <span className="f-fromcounty" title="The MLS has no figure for this home, so this is the county record as PropStream reports it. It is not from a listing.">county</span>
        )}
      </dd>
    </div>
  );
}

// A lot size the county cannot be right about. Six homes in the farm carry a
// figure that is impossible for the parcel, so a blank is better than a number
// that would be quoted back to a seller.
const LOT_FLOOR = 300, LOT_CEILING = 10000000;
const saneLot = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= LOT_FLOOR && n <= LOT_CEILING ? n : null;
};

function ParcelFacts({ row, county }) {
  const c = county || {};
  const cv = (k) => { const v = c[k]; return v === '' || v == null ? null : v; };
  const cnum = (k) => { const v = Number(cv(k)); return Number.isFinite(v) ? v : null; };
  return (
    <>
      <dl className="f-facts">
        <Fact label="Beds" mls={row.beds} county={cnum('Bedrooms')} />
        <Fact label="Baths" mls={row.baths} county={cnum('Total Bathrooms')} />
        <Fact label="Living area" mls={row.living_sqft} county={cnum('Building Sqft')} fmt={fmtNum} />
        <Fact label="Lot" mls={row.lot_sqft} county={saneLot(cv('Lot Size Sqft'))} fmt={fmtNum} />
        <Fact label="Built" mls={row.year_built} county={cnum('Year Built')} />
        <Fact label="Type" mls={row.property_type} county={cv('Property Type')} />
        <div><dt>Last sale</dt><dd>{fmtDate(row.last_sale_date)}</dd></div>
        <div><dt>Sale price</dt><dd>{fmtMoney(row.last_sale_price)}</dd></div>
        <div><dt>MLS status</dt><dd>{STATUS_LABEL[row.last_status] || (row.last_status || 'Never listed')}</dd></div>
        <div><dt>Times listed</dt><dd>{row.total_listings ?? '—'}</dd></div>
        <div>
          <dt>Seller score</dt>
          <dd>{row.seller_score == null ? '—'
            : row.scored_contacts
              ? `${row.seller_score} · ${fmtNum(row.scored_contacts)} contact${row.scored_contacts === 1 ? '' : 's'}`
              : String(row.seller_score)}</dd>
        </div>
      </dl>
      {/* What this home IS. What has happened with it as a lead moved under
          the contacts, where Sez asked for it -- it belongs next to the
          people, not next to the lot size, and it was only ever showing the
          facts that were true. */}
      <div className="f-drawertags">
        {row.never_listed && <span className="f-pill">Never listed</span>}
        {row.owner_lives_elsewhere === true && (
          <span className="f-pill" title="The owner on file mails somewhere else">Non owner occupied</span>
        )}
        {row.owner_lives_elsewhere === false && (
          <span className="f-pill on" title="The owner on file mails to this property">Owner occupied</span>
        )}
        {(row.email_kinds || []).map((k) => (
          <span key={k} className="f-pill" title={'Email address on file: ' + (EMAIL_LABELS[k] || k)}>
            {EMAIL_SHORT[k] || k}
          </span>
        ))}
      </div>
    </>
  );
}

// Where this home stands as a lead, under the contacts, as yes or no on every
// line rather than a handful of pills for whatever happened to be true. "Not
// in Mailchimp" is worth knowing before you pick up the phone, and a pill that
// is simply absent never said it.
//
// Every line reads the same column its filter reads, so the panel and the
// filter bar can never tell Sez different things about the same home. The
// labels are the filters' own words for the same reason.
const LEAD_STATUS_ROWS = [
  ['has_realscout', 'Has a RealScout contact', 'Matched to a contact in RealScout.'],
  ['has_realgeeks', 'Has a Real Geeks lead', 'Matched to a lead in Real Geeks.'],
  ['has_mailchimp', 'In Mailchimp', 'Matched to someone in the Mailchimp audience.'],
  ['failed_to_sell', 'Listing that didn\u2019t sell', 'Expired, canceled or withdrawn since the owner bought it.'],
  ['has_value_interest', 'Home value interest', 'Viewed a RealScout home report, or asked Real Geeks what it is worth.'],
  ['has_mailchimp_open', 'Opened a Mailchimp email', 'Has opened at least one Mailchimp email.'],
  ['has_mailchimp_subscribed', 'Still subscribed in Mailchimp', 'Subscribed, and not unsubscribed or cleaned.'],
  ['has_realgeeks_subscribed', 'Still subscribed to Real Geeks', 'A Real Geeks lead here has not opted out of email and has a working address.'],
];

// The three that say what you may NOT do. Red when true, and said plainly.
const LEAD_BLOCK_ROWS = [
  ['rs_archived', 'Archived on RealScout', 'Do not add this home back. Either an archived contact is matched to it, or an owner here uses an archived contact\u2019s email. The mailing export holds it back on its own.'],
  ['mc_unsubscribed', 'Unsubscribed in Mailchimp', 'Someone on this home unsubscribed. The mailing export holds it back on its own.'],
  ['mc_bounced', 'Mailchimp address bounced', 'An address here bounced and was cleaned from the audience. The mailing export holds it back on its own.'],
  ['has_invalid_email', 'Email address is dead', 'NeverBounce says the mailbox does not exist. The address is still on file \u2014 marked, not deleted. This does NOT hold the home out of the mailing export, because that export posts letters and a dead mailbox says nothing about whether a letter arrives.'],
];

function ParcelLeadStatus({ row }) {
  // The same rule the "No lead at all" filter uses: none of the three lists
  // knows this home.
  const noLead = !row.has_realscout && !row.has_realgeeks && !row.has_mailchimp;
  const blocked = LEAD_BLOCK_ROWS.filter(([k]) => row[k]);
  return (
    <div className="f-leadstatus">
      <div className="f-peoplehead">Where this home stands</div>
      {noLead && (
        <p className="f-leadnone" title="Not in RealScout, not in Real Geeks and not in Mailchimp.">
          No lead at all. Nobody here is in RealScout, Real Geeks or Mailchimp.
        </p>
      )}
      {!!blocked.length && (
        <ul className="f-leadblocks">
          {blocked.map(([k, label, why]) => (
            <li key={k} title={why}><span className="f-pill warn">{label}</span></li>
          ))}
        </ul>
      )}
      <dl className="f-leadgrid">
        {LEAD_STATUS_ROWS.map(([k, label, why]) => (
          <div key={k} className={row[k] ? 'yes' : undefined} title={why}>
            <dt>{label}</dt>
            <dd>{row[k] ? 'Yes' : 'No'}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function ParcelLinks({ row }) {
  const links = outsideLinks(row);
  return (
    <div className="f-drawerlinks">
      <a href={links.maps} target="_blank" rel="noopener noreferrer">📍 Google Maps</a>
      <a href={links.zillow} target="_blank" rel="noopener noreferrer">🏠 Zillow</a>
    </div>
  );
}

// What NeverBounce said about one address, as a small label beside it.
// Display only: the address itself is never changed, whatever the verdict.
//
// Valid and invalid are facts. Catch-all and unknown are NOT bad addresses --
// one is a domain that accepts any name, the other a server that would not
// answer -- so they share an amber that says "unproven", not "wrong". Anything
// never checked stays grey and silent rather than looking like a pass.
const VERDICTS = {
  valid:      ['ok',    'Valid',      'The mailbox exists and accepts mail.'],
  invalid:    ['bad',   'Dead',       'The mailbox does not exist. Mail to it will bounce. The address is kept on file, not deleted.'],
  catchall:   ['maybe', 'Catch-all',  'The domain accepts mail for any name, so this particular mailbox cannot be confirmed either way.'],
  unknown:    ['maybe', 'Unproven',   'The mail server did not answer the check. The address may be perfectly good; it simply is not proven.'],
  disposable: ['bad',   'Disposable', 'A throwaway address from a temporary email service. Not worth mailing.'],
};

// Who an address looks like it belongs to. A likely match, never proof: it
// says only that the part before the @ carries that person's name.
function EmailPerson({ p }) {
  if (!p) return <span className="f-whose none" title="Nothing in the part before the @ matches any name we hold for this home, and there is no unpaired person left to pair it with.">no name match</span>;
  // Two different strengths of claim, and they are NOT shown alike. A name in
  // the address is evidence; a position in a list is an assumption, and the
  // lighter type is there so it never gets read as the first kind.
  // Three strengths of claim, and they are not shown alike. A name in the
  // address is evidence. A short surname at the end of it is thin evidence. A
  // position in a list is an assumption. Only the first is firm enough to put
  // on something that greets the person by name.
  const byName = p.basis === 'name' && !p.weak;
  const label = p.basis !== 'name' ? 'paired by order: ' : p.weak ? 'may be ' : 'looks like ';
  const why = p.basis !== 'name'
    ? 'Paired by position, not by name: ' + p.name + ' \u2014 ' + p.why
      + '. Nothing in the address supports this, so it is kept off upload lists.'
    : p.weak
      ? 'Possibly ' + p.name + ' \u2014 ' + p.why
        + '. Thin enough that it is kept off upload lists.'
      : 'Looks like ' + p.name + ' \u2014 ' + p.why
        + '. A likely match from the name alone, not proof the address is theirs.';
  return (
    <span className={'f-whose' + (byName ? '' : ' guess')} title={why}>
      {label}{p.name}
      {p.labels && p.labels.length ? <span className="f-whosefrom"> ({p.labels.join(', ')})</span> : null}
    </span>
  );
}

function EmailVerdict({ v }) {
  if (!v || !v.result) {
    return <span className="f-pill vq none" title="This address has not been checked yet. Only Pacific Highlands Ranch has been run.">Not checked</span>;
  }
  const spec = VERDICTS[v.result];
  if (!spec) return null;
  const [tone, label, why] = spec;
  const when = v.checked_at
    ? new Date(v.checked_at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    : null;
  const fix = v.suggested_correction ? ` NeverBounce suggests ${v.suggested_correction}.` : '';
  return (
    <span className={'f-pill vq ' + tone}
      title={why + (when ? ` Checked ${when}.` : '') + fix}>
      {label}
    </span>
  );
}

function ParcelOwners({ data, err, loading }) {
  const owners = data?.owners || [];
  const people = data?.people || [];
  // Numbers and addresses filed against the parcel rather than against a name
  // on the deed. A skip trace is keyed by APN, so these are all a home without
  // a title owner has.
  const loosePhones = data?.contacts?.phones || [];
  const looseEmails = data?.contacts?.emails || [];
  const roster = data?.roster || [];
  const anyLoose = loosePhones.length + looseEmails.length > 0;
  return (
    <>
      {loading && <p className="f-drawernote">Loading…</p>}
      {err && <p className="f-drawererr">{err}</p>}
      {(data?.warnings || []).map((w) => <p className="f-drawererr" key={w}>{w}</p>)}
      {!loading && !err && !owners.length && !people.length && !anyLoose && (
        <p className="f-drawernote">
          No owner on file for this parcel. Owners come from the files on the Upload tab;
          a home the county knows but no owner file has covered shows nothing here.
        </p>
      )}
      {!loading && !err && !owners.length && !!people.length && (
        <p className="f-drawernote">
          No name on title for this parcel, but a data vendor has supplied the people below.
        </p>
      )}
      {owners.map((o) => (
        <div className="f-ownercard" key={o.id}>
          <div className="f-ownername">
            {o.owner_name || '—'}
            {o.litigator && <span className="f-pill warn" title="Has sued over unsolicited contact">Litigator</span>}
            {o.is_trust && <span className="f-pill">Trust</span>}
            {o.is_entity && <span className="f-pill">Entity</span>}
            {o.is_current === false && <span className="f-pill">Former owner</span>}
          </div>
          {o.company_name && <div className="f-drawersub">{o.company_name}</div>}
          {o.mailing_address_line && (
            <div className="f-drawersub">
              Mail to: {o.mailing_address_line}
              {[o.mailing_city, o.mailing_state, o.mailing_zip].filter(Boolean).length
                ? ', ' + [o.mailing_city, o.mailing_state, o.mailing_zip].filter(Boolean).join(' ')
                : ''}
            </div>
          )}
          {!!o.phones?.length && (
            <ul className="f-contacts">
              {o.phones.map((c) => (
                <li key={c.value}>
                  <a href={'tel:' + c.value.replace(/[^0-9+]/g, '')}>{c.value}</a>
                  {c.label && <span className="f-contactlabel">{c.label}</span>}
                  {c.dnc && <span className="f-pill warn" title="On the Do Not Call list. Do not cold-call this number.">DNC</span>}
                  {c.source === 'propstream' && <span className="f-pill ps">PropStream</span>}
                </li>
              ))}
            </ul>
          )}
          {!!o.emails?.length && (
            <ul className="f-contacts">
              {o.emails.map((c) => (
                <li key={c.value}>
                  <a href={'mailto:' + c.value}>{c.value}</a>
                  <EmailVerdict v={c.verification} />
                  {c.label && <span className="f-contactlabel">{c.label}</span>}
                  {c.source === 'propstream' && <span className="f-pill ps">PropStream</span>}
                  <EmailPerson p={c.person} />
                </li>
              ))}
            </ul>
          )}
          {!o.phones?.length && !o.emails?.length && (
            <div className="f-drawernote">No phone number or email on file.</div>
          )}
        </div>
      ))}

      {!!roster.length && (
        <div className="f-ownercard">
          <div className="f-ownername">
            Everyone named on this home
            <span className="f-pill" title="Gathered from the deed, PropStream's owner and buyer fields, and the skip trace. Shown as recorded.">{roster.length}</span>
          </div>
          <div className="f-drawersub">
            The buyer names are the dependable ones. They are recorded surname
            first, and which word is the surname cannot be told reliably, so
            they are shown in the order the record has them.
          </div>
          <ul className="f-roster">
            {roster.map((r, i) => (
              <li key={r.name + i} className={r.is_entity ? 'ent' : ''}>
                <span className="f-rostername">{r.name}</span>
                <span className="f-rosterfrom">{r.labels.join(', ')}</span>
                {r.is_entity && <span className="f-pill" title="A trust or other entity rather than a person. PropStream cuts this field to 30 characters, so it can stop mid-word; it is shown exactly as recorded and never split into names.">not a person</span>}
              </li>
            ))}
          </ul>
        </div>
      )}

      {anyLoose && (
        <div className="f-ownercard">
          <div className="f-ownername">
            On this home
            <span className="f-pill" title="Filed against the parcel, not against a name on the deed.">by APN</span>
          </div>
          <div className="f-drawersub">
            {owners.length
              ? 'Also on file for this parcel, over and above the owner above.'
              : 'No name on title for this parcel, so these are filed against the parcel itself.'}
          </div>
          {!!loosePhones.length && (
            <ul className="f-contacts">
              {loosePhones.map((c) => (
                <li key={c.value}>
                  <a href={'tel:' + c.value.replace(/[^0-9+]/g, '')}>{c.value}</a>
                  {c.label && <span className="f-contactlabel">{c.label}</span>}
                  {c.dnc && <span className="f-pill warn" title="On the Do Not Call list. Do not cold-call this number.">DNC</span>}
                  {c.source === 'propstream' && <span className="f-pill ps">PropStream</span>}
                </li>
              ))}
            </ul>
          )}
          {!!looseEmails.length && (
            <ul className="f-contacts">
              {looseEmails.map((c) => (
                <li key={c.value}>
                  <a href={'mailto:' + c.value}>{c.value}</a>
                  <EmailVerdict v={c.verification} />
                  {c.source === 'propstream' && <span className="f-pill ps">PropStream</span>}
                  <EmailPerson p={c.person} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {!!people.length && (
        <div className="f-people">
          <div className="f-peoplehead">
            {people.length === 1 ? 'The person behind the name' : 'The people behind the name'}
            {people.some((c) => c.from_propstream) && <span className="f-pill ps">PropStream</span>}
          </div>
          <ul className="f-contacts">
            {people.slice(0, 2).map((c) => (
              <li key={c.id}>
                <strong>{[c.first_name, c.last_name].filter(Boolean).join(' ') || '\u2014'}</strong>
                {c.relationship && c.relationship !== 'owner'
                  ? <span className="f-contactlabel">{c.relationship}</span> : null}
                {c.email
                  ? <> &middot; <a href={'mailto:' + c.email}>{c.email}</a></>
                  : <span className="f-contactlabel">no email</span>}
                {c.email && c.email_opt_in === false && (
                  <span className="f-pill warn" title="Nobody has said this address may be emailed. It came from a data vendor, not from the owner.">no opt-in</span>
                )}
              </li>
            ))}
          </ul>
          {people.length > 2 && (
            <div className="f-drawernote">
              {people.length - 2} more {people.length - 2 === 1 ? 'person' : 'people'} on this home.
            </div>
          )}
        </div>
      )}
    </>
  );
}

// The PropStream profile, laid out the way their export groups a property:
// a strip of the headline numbers, then cards of label-above-value fields.
// Sez asked for it to feel like their property profile; it is built from the
// export's own columns and nothing else, in his site's styling, with no
// PropStream mark on it beyond the source badge.
//
// Only what the export actually carries. Their web profile also shows stories,
// pool, liens, pre-foreclosure, bankruptcy, divorce and condition scores -- this
// export has no such columns, so there are no sections for them. A section with
// nothing in it does not render, and nor does a field with no value.
const psMoney = (v) => {
  const n = Number(v);
  return v == null || v === '' || Number.isNaN(n) ? null : fmtMoney(Math.round(n));
};
const psPct = (v) => {
  const n = Number(v);
  return v == null || v === '' || Number.isNaN(n) ? null : n.toFixed(1) + '%';
};
const psNum = (v) => {
  const n = Number(v);
  return v == null || v === '' || Number.isNaN(n) ? null : n.toLocaleString();
};

// A card of fields. Drops the ones with no value, and renders nothing at all
// when that leaves it empty.
function PsCard({ title, note, rows, children }) {
  const kept = (rows || []).filter(([, v]) => v != null && v !== '');
  if (!kept.length && !children) return null;
  return (
    <section className="f-pscard">
      <h5>{title}</h5>
      {note && <p className="f-psnote">{note}</p>}
      {!!kept.length && (
        <dl className="f-psgrid">
          {kept.map(([k, v]) => (
            <div key={k}><dt>{k}</dt><dd>{v}</dd></div>
          ))}
        </dl>
      )}
      {children}
    </section>
  );
}

function ParcelPropstream({ data, row }) {
  const ps = data?.propstream;
  if (!ps) return null;
  const f = ps.fields || {};
  const g = (k) => {
    const x = f[k];
    if (x === undefined || x === null) return null;
    const t = String(x).trim();
    return t === '' ? null : t;
  };
  const loans = (ps.loans || []).filter((l) => l.amount || l.balance || l.lender);
  const buyers = ps.last_sale_buyers || [];
  const yesNo = (k) => {
    const t = g(k);
    return t ? t : null;
  };

  // The headline figures, as their profile leads with them.
  const strip = [
    ['Est. value', psMoney(g('Est. Value'))],
    ['Est. equity', psMoney(g('Est. Equity'))],
    ['Loan-to-value', psPct(g('Est. Loan-to-Value'))],
    ['Open loan balance', psMoney(g('Est. Remaining balance of Open Loans'))],
  ].filter(([, v]) => v != null);

  const ownerNames = [
    [g('Owner 1 First Name'), g('Owner 1 Last Name')].filter(Boolean).join(' '),
    [g('Owner 2 First Name'), g('Owner 2 Last Name')].filter(Boolean).join(' '),
  ].filter(Boolean);

  const mailing = [
    g('Mailing Address'),
    [g('Mailing City'), g('Mailing State'), [g('Mailing Zip'), g('Mailing Zip+4')].filter(Boolean).join('-')]
      .filter(Boolean).join(' '),
  ].filter(Boolean).join(', ');

  const dnm = g('Do Not Mail');
  const flagged = dnm && /^(y|t|1|true|yes)/i.test(dnm);

  return (
    <div className="f-ps">
      <h4>Property profile <span className="f-pill ps">PropStream</span></h4>

      {!!strip.length && (
        <div className="f-psstrip">
          {strip.map(([k, v]) => (
            <div key={k}><span className="f-psstripval">{v}</span><span className="f-psstripkey">{k}</span></div>
          ))}
        </div>
      )}
      <p className="f-psnote">
        <strong>Estimates only.</strong> The value, equity, loan balances and rent above and below are
        PropStream&rsquo;s own models, not recorded amounts. Anything headed <em>county record</em> is
        the recorded deed rather than a listing, so where the MLS has a sale for this home the MLS
        figure under <em>The home</em> is the better one and overrides it.
      </p>

      {flagged && (
        <p className="f-drawererr">
          Marked <strong>Do Not Mail</strong> in the export. That is not one of the three mailing
          blocks, so the export will not hold this home back on its own &mdash; leave it out by hand.
        </p>
      )}

      {/* The cards sit two or three across where there is room and fall to one
          where there is not -- the same markup serves the wide modal and the
          narrow row that opens under the table. */}
      <div className="f-pscards">
      <PsCard title="Property &amp; owner" rows={[
        ['Address', g('Address')],
        ['City', [g('City'), g('State'), [g('Zip'), g('Zip+4')].filter(Boolean).join('-')].filter(Boolean).join(' ')],
        ['County', g('County')],
        ['APN', g('APN')],
        ['Owner', ownerNames.join(' · ') || null],
        ['Owner occupied', yesNo('Owner Occupied')],
        ['Vacant', yesNo('Vacant')],
        ['Mailing address', mailing || null],
        ['Do Not Mail', dnm],
        ['Litigator', yesNo('Litigator')],
      ]} />

      <PsCard title="Property characteristics" rows={[
        ['Type', g('Property Type')],
        ['Class', g('Property Class')],
        ['Beds', psNum(g('Bedrooms'))],
        ['Baths', psNum(g('Total Bathrooms'))],
        ['Building sqft', psNum(g('Building Sqft'))],
        ['Lot sqft', psNum(g('Lot Size Sqft'))],
        ['Year built', g('Year Built')],
        ['Effective year built', g('Effective Year Built')],
        ['HOA present', yesNo('HOA Present')],
      ]} />

      <PsCard title="Tax assessment" rows={[
        ['Total assessed', psMoney(g('Total Assessed Value'))],
        ['Land', psMoney(g('Assessed Land Value'))],
        ['Improvements', psMoney(g('Assessed Improvement Value'))],
      ]} />

      <PsCard
        title="Sale history"
        note="The MLS sale is this site's own and is shown first. The county record below is the recorded deed."
        rows={[
          ['MLS sale', row?.last_sale_date ? fmtDate(row.last_sale_date) : null],
          ['MLS sale price', row?.last_sale_price != null ? fmtMoney(row.last_sale_price) : null],
        ]}
      >
        {(g('Last Sale Date') || buyers.length > 0) && (
          <div className="f-pssale">
            <div className="f-peoplehead">County record (PropStream)</div>
            <dl className="f-psgrid">
              {[
                ['Sale date', g('Last Sale Date')],
                ['Sale amount', psMoney(g('Last Sale Amount'))],
                ['Recorded', g('Last Sale Recording Date')],
                [buyers.length > 1 ? 'Buyers' : 'Buyer', buyers.join(' and ') || null],
                ['Cash buyer', yesNo('Last Cash Buyer')],
              ].filter(([, v]) => v != null && v !== '').map(([k, v]) => (
                <div key={k}><dt>{k}</dt><dd>{v}</dd></div>
              ))}
            </dl>
          </div>
        )}
      </PsCard>

      <PsCard title="Mortgage" rows={[
        ['Open loans', psNum(g('Total Open Loans'))],
        ['Remaining balance', psMoney(g('Est. Remaining balance of Open Loans'))],
      ]}>
        {!!loans.length && (
          <div className="f-psloans">
            {loans.map((l) => (
              <div className="f-psloan" key={l.n}>
                <div className="f-peoplehead">Loan {l.n}{l.type ? ' · ' + l.type : ''}</div>
                <dl className="f-psgrid">
                  {[
                    ['Lender', l.lender],
                    ['Amount', psMoney(l.amount)],
                    ['Balance', psMoney(l.balance)],
                    ['Rate', psPct(l.rate)],
                    ['Date', l.date],
                  ].filter(([, v]) => v != null && v !== '').map(([k, v]) => (
                    <div key={k}><dt>{k}</dt><dd>{v}</dd></div>
                  ))}
                </dl>
              </div>
            ))}
          </div>
        )}
      </PsCard>

      <PsCard title="Calculations" note="PropStream's own models, not recorded figures." rows={[
        ['Est. value', psMoney(g('Est. Value'))],
        ['Est. equity', psMoney(g('Est. Equity'))],
        ['Loan-to-value', psPct(g('Est. Loan-to-Value'))],
        ['Est. monthly rent', psMoney(g('Monthly Rent'))],
      ]} />

      <PsCard title="Contacts in the export" note="The same people as above, as the export numbered them.">
        {!!ps.phones?.length && (
          <ul className="f-contacts">
            {ps.phones.map((p) => (
              <li key={p.n}>
                <a href={'tel:' + p.value.replace(/[^0-9+]/g, '')}>{p.value}</a>
                {p.type && <span className="f-contactlabel">{p.type}</span>}
                {p.dnc && <span className="f-pill warn" title="On the Do Not Call list. Do not cold-call this number.">DNC</span>}
                <span className="f-pill ps">PropStream</span>
              </li>
            ))}
          </ul>
        )}
        {!!ps.emails?.length && (
          <ul className="f-contacts">
            {ps.emails.map((e) => (
              <li key={e.n}>
                <a href={'mailto:' + e.value}>{e.value}</a>
                <span className="f-pill ps">PropStream</span>
              </li>
            ))}
          </ul>
        )}
        {!ps.phones?.length && !ps.emails?.length && (
          <p className="f-drawernote">No phone number or email in the export for this home.</p>
        )}
      </PsCard>

      <PsCard title="List activity" note="What PropStream records about this home in your own lists." rows={[
        ['Added to list', g('Date Added to List')],
        ['How', g('Method of Add')],
        ['Marketing lists', g('Marketing Lists')],
        ['Campaigns', g('Marketing Campaigns')],
        ['Postcards', g('Postcards')],
        ['Skip traces', g('Skip Traces')],
        ['Emails', g('E-Mails')],
        ['Voicemail drops', g('Voicemail Drops')],
      ]} />
      </div>
    </div>
  );
}
// The same facts, opened in place under the row rather than over the page.
// Sez works down a list ticking homes; a drawer that covers the list every
// time is the wrong shape for that.
function ParcelDetailRow({ token, row, colSpan }) {
  const { data, err, loading } = useParcelDetail(token, row.apn);
  const owners = data?.owners || [];
  return (
    <tr className="f-detailrow">
      <td colSpan={colSpan}>
        <div className="f-detail">
          <div className="f-detailcol">
            <h4>The home</h4>
            <ParcelFacts row={row} county={data?.propstream?.fields} />
            <ParcelLinks row={row} />
          </div>
          <div className="f-detailcol f-detailwide">
            <h4>Owners {owners.length ? <span className="f-count">{owners.length}</span> : null}</h4>
            <ParcelOwners data={data} err={err} loading={loading} />
            <ParcelLeadStatus row={row} />
          </div>
          {data?.propstream && (
            <div className="f-detailcol f-detailwide">
              <ParcelPropstream data={data} row={row} />
            </div>
          )}
        </div>
      </td>
    </tr>
  );
}

function ParcelDetail({ token, row, onClose, onStep, position }) {
  const { data, err, loading } = useParcelDetail(token, row.apn);
  const owners = data?.owners || [];
  const canPrev = !!onStep && position && position.index > 0;
  const canNext = !!onStep && position && position.index < position.total - 1;

  // Escape closes; the arrow keys walk the results. They are ignored while a
  // field has focus, so typing in a box inside the panel still moves the
  // cursor rather than jumping to another home.
  useEffect(() => {
    const onKey = (e) => {
      const t = e.target;
      const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT'
        || t.isContentEditable);
      if (e.key === 'Escape') { onClose(); return; }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'ArrowLeft' && canPrev) { e.preventDefault(); onStep(-1); }
      if (e.key === 'ArrowRight' && canNext) { e.preventDefault(); onStep(1); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, onStep, canPrev, canNext]);

  // The page behind does not scroll while this is open: with the profile
  // scrolling inside its own box, a wheel that ran out of panel and started
  // moving the list underneath would lose his place in both.
  useEffect(() => {
    const was = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = was; };
  }, []);

  return (
    // Closes on the backdrop itself, not on anything inside it. Tested by
    // target rather than by stopping the click from bubbling, so selecting
    // text in the panel and letting go outside it does not shut the panel.
    <div className="f-modalwrap" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className="f-modal" role="dialog" aria-modal="true" aria-label={row.address || 'Home'}>
        <div className="f-modalhead">
          <div>
            <h3>{row.address || '—'}</h3>
            <div className="f-drawersub">
              {[row.city, row.zip].filter(Boolean).join(', ')}
              {row.apn ? <span className="f-mono"> · APN {fmtApn(row.apn)}</span> : null}
            </div>
            <div className="f-drawersub">
              {row.community || (row.community_unmapped ? 'Outside every map polygon' : 'Not tested against the map')}
              {row.area ? ' · ' + row.area : ''}
            </div>
          </div>
          <div className="f-modalnav">
            {onStep && (
              <>
                <button type="button" className="f-stepbtn" disabled={!canPrev}
                  onClick={() => onStep(-1)} aria-label="Previous home"
                  title="Previous home in these results (left arrow)">‹</button>
                <span className="f-stepcount">
                  {position ? fmtNum(position.index + 1) + ' of ' + fmtNum(position.total) : ''}
                </span>
                <button type="button" className="f-stepbtn" disabled={!canNext}
                  onClick={() => onStep(1)} aria-label="Next home"
                  title="Next home in these results (right arrow)">›</button>
              </>
            )}
            <button type="button" className="f-drawerclose" onClick={onClose} aria-label="Close">✕</button>
          </div>
        </div>

        <div className="f-modalbody">
          <ParcelLinks row={row} />

          {/* Side by side now there is width for it: the facts and the people
              are what he reads together. */}
          <div className="f-modalcols">
            <div className="f-drawersection">
              <h4>The home</h4>
              <ParcelFacts row={row} county={data?.propstream?.fields} />
              {/* Moved here from beside the owners, where Sez asked for it. */}
              <ParcelLeadStatus row={row} />
            </div>

            <div className="f-drawersection">
              <h4>Owners {owners.length ? <span className="f-count">{owners.length}</span> : null}</h4>
              <ParcelOwners data={data} err={err} loading={loading} />
            </div>
          </div>

          {data?.propstream && (
            <div className="f-drawersection">
              <ParcelPropstream data={data} row={row} />
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}

// The address box's dropdown. Sez types a house number and wants the homes it
// could be, not a guess at the rest of the street.
//
// It offers homes, and picking one opens that home. It does NOT change the
// filter: the search box still searches when he presses Enter, because a
// dropdown that hijacked Enter would break the way he already works. Escape
// closes the list and leaves what he typed alone.
function AddressSuggest({ token, value, onChange, onPick }) {
  const [matches, setMatches] = useState([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [busy, setBusy] = useState(false);
  const boxRef = useRef(null);
  // What the user typed last, so a slow answer for an older string cannot
  // overwrite the list for the string they are looking at now.
  const askedFor = useRef('');

  useEffect(() => {
    const text = (value || '').trim();
    askedFor.current = text;
    if (text.length < 3) { setMatches([]); setBusy(false); return; }
    // A quarter of a second: long enough that typing an address is one query
    // and not fifteen, short enough that it still feels like it is keeping up.
    const t = setTimeout(async () => {
      setBusy(true);
      try {
        const res = await fetch('/api/farm?suggest=' + encodeURIComponent(text), {
          headers: { Authorization: 'Bearer ' + token },
        });
        const j = await res.json();
        if (askedFor.current !== text) return;
        setMatches(res.ok ? (j.matches || []) : []);
        setOpen(true);
        setActive(-1);
      } catch { if (askedFor.current === text) setMatches([]); }
      if (askedFor.current === text) setBusy(false);
    }, 250);
    return () => clearTimeout(t);
  }, [value, token]);

  // Clicking anywhere else puts the list away.
  useEffect(() => {
    const away = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, []);

  const choose = (m) => { setOpen(false); setActive(-1); onPick(m); };

  const onKeyDown = (e) => {
    if (!open || !matches.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => (i + 1) % matches.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => (i <= 0 ? matches.length - 1 : i - 1)); }
    else if (e.key === 'Escape') { setOpen(false); setActive(-1); }
    else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); choose(matches[active]); }
  };

  return (
    <span className="f-suggestwrap" ref={boxRef}>
      <input className="f-search" placeholder="Address, owner, phone or APN…" value={value}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => { if (matches.length) setOpen(true); }}
        onKeyDown={onKeyDown} />
      {busy && <span className="f-suggestbusy" aria-hidden="true">…</span>}
      {open && !!matches.length && (
        <ul className="f-suggest" role="listbox">
          {matches.map((m, i) => (
            <li key={m.key} role="option" aria-selected={i === active}
              className={i === active ? 'on' : undefined}
              onMouseEnter={() => setActive(i)}
              onMouseDown={(e) => { e.preventDefault(); choose(m); }}>
              <span className="f-suggestaddr">{m.address || '—'}</span>
              {/* Why this home came up, when it wasn't the address: the
                  owner or contact whose name matches what is being typed, or
                  the number. A list of streets in answer to a typed name
                  tells you nothing. */}
              {m.matched && (
                <span className={'f-suggestwho' + (m.matched.kind === 'phone' ? ' f-mono' : '')}>
                  {m.matched.label}
                  {m.matched.via?.length
                    ? <span className="f-suggestvia"> · {m.matched.via.join(', ')}</span>
                    : null}
                </span>
              )}
              <span className="f-suggestmeta">
                {[m.community, m.zip].filter(Boolean).join(' · ')}
                {m.apn ? <span className="f-mono"> · {fmtApn(m.apn)}</span> : null}
              </span>
            </li>
          ))}
        </ul>
      )}
      {open && !matches.length && !busy && (value || '').trim().length >= 3 && (
        <ul className="f-suggest"><li className="f-suggestnone">No home in the farm matches that.</li></ul>
      )}
    </span>
  );
}

// Typed date entry, three boxes, as on the Off Market search. A date picker
// is slower than typing when the date is already known.
function TypedDateInput({ value, onChange, title }) {
  const [yy, mm, dd] = value ? value.split('-') : ['', '', ''];
  const [m, setM] = useState(mm || '');
  const [d, setD] = useState(dd || '');
  const [y, setY] = useState(yy || '');
  const dRef = useRef(null);
  const yRef = useRef(null);

  useEffect(() => {
    const [ny, nm, nd] = value ? value.split('-') : ['', '', ''];
    setM(nm || ''); setD(nd || ''); setY(ny || '');
  }, [value]);

  const commit = (nm, nd, ny) => {
    if (nm && nd && ny && ny.length === 4) onChange(`${ny}-${nm.padStart(2, '0')}-${nd.padStart(2, '0')}`);
    else if (!nm && !nd && !ny) onChange('');
  };

  return (
    <span className="f-typeddate" title={title}>
      <input className="f-datemm" placeholder="MM" inputMode="numeric" maxLength={2} value={m}
        onChange={(e) => { const v = e.target.value.replace(/\D/g, '').slice(0, 2); setM(v); if (v.length === 2) dRef.current?.focus(); }}
        onBlur={() => commit(m, d, y)} />
      <span>/</span>
      <input ref={dRef} className="f-datedd" placeholder="DD" inputMode="numeric" maxLength={2} value={d}
        onChange={(e) => { const v = e.target.value.replace(/\D/g, '').slice(0, 2); setD(v); if (v.length === 2) yRef.current?.focus(); }}
        onBlur={() => commit(m, d, y)} />
      <span>/</span>
      <input ref={yRef} className="f-dateyy" placeholder="YYYY" inputMode="numeric" maxLength={4} value={y}
        onChange={(e) => { const v = e.target.value.replace(/\D/g, '').slice(0, 4); setY(v); }}
        onBlur={() => commit(m, d, y)} />
    </span>
  );
}

// Checkbox list in a popover — several communities, schools or statuses at
// once, which a <select> can't do without becoming a multi-line box.
function MultiSelect({ placeholder, options, selected, onChange, pending, error, titles, note }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const ref = useRef(null);
  const searchRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    setSearch('');
    const t = setTimeout(() => searchRef.current?.focus(), 0);
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => { document.removeEventListener('mousedown', onDoc); clearTimeout(t); };
  }, [open]);

  const toggle = (val) => {
    const next = new Set(selected);
    if (next.has(val)) next.delete(val); else next.add(val);
    onChange(Array.from(next));
  };

  const bareLabel = placeholder.replace(/^Any /, '').replace(/^All /, '');
  const label = selected.length === 0 ? placeholder
    : selected.length === 1 ? (options.find((o) => o.value === selected[0])?.label || selected[0])
    : `${bareLabel} (${selected.length})`;

  const filteredOptions = search.trim()
    ? options.filter((o) => o.label.toLowerCase().includes(search.trim().toLowerCase()))
    : options;

  return (
    <div className="f-multiselect" ref={ref}>
      <button type="button" className={'f-multiselectbtn' + (selected.length ? ' on' : '')} onClick={() => setOpen((o) => !o)}>
        {label}<span className="f-multiselectcaret">▾</span>
      </button>
      {open && (
        <div className="f-multiselectpanel">
          {/* How several ticks combine. Worth a line rather than only a
              tooltip: a filter that quietly means "either" when you read it as
              "both" gives you a plausible wrong list, and nothing on screen
              would tell you. */}
          {note && <div className="f-multiselectnote">{note}</div>}
          {options.length === 0 && (
            <div className="f-multiselectempty">
              {pending ? 'Loading…' : error ? error : 'No options.'}
            </div>
          )}
          {options.length > 5 && (
            <input ref={searchRef} type="text" className="f-multiselectsearch" placeholder="Type to search…"
              value={search} onChange={(e) => setSearch(e.target.value)} onClick={(e) => e.stopPropagation()} />
          )}
          {selected.length > 0 && <button type="button" className="f-multiselectclear" onClick={() => onChange([])}>Clear</button>}
          {filteredOptions.length === 0 && options.length > 0 && <div className="f-multiselectempty">No matches.</div>}
          {filteredOptions.map((o) => (
            <label key={o.value} className="f-multiselectopt" title={titles?.[o.value]}>
              <input type="checkbox" checked={selected.includes(o.value)} onChange={() => toggle(o.value)} />
              {o.label}
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

function Th({ sortKey, label, cls, sort, dir, onSort }) {
  const className = [cls, sortKey ? 'f-sortable' : null].filter(Boolean).join(' ') || undefined;
  if (!sortKey) {
    return (
      <th className={className} title="Sorting this column would only reorder the parcels already on screen">
        {label}
      </th>
    );
  }
  const on = sort === sortKey;
  return (
    <th className={className} aria-sort={on ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className={'f-sortbtn' + (on ? ' on' : '')} onClick={() => onSort(sortKey)}>
        {label}
        <span className="f-arrow" aria-hidden="true">{on ? (dir === 'asc' ? '▲' : '▼') : '↕'}</span>
      </button>
    </th>
  );
}

export default function FarmPage() {
  const [session, setSession] = useState(null);
  const [checking, setChecking] = useState(true);
  const [tab, setTab] = useState('search');

  useEffect(() => {
    let done = false;
    supabaseBrowser.auth.getSession().then(({ data }) => {
      if (done) return;
      setSession(data.session); setChecking(false);
    });
    const t = setTimeout(() => { if (!done) setChecking(false); }, 6000);
    const { data: sub } = supabaseBrowser.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => { done = true; clearTimeout(t); sub.subscription.unsubscribe(); };
  }, []);

  if (checking) return <div className="f-wrap"><p>Loading…</p><style>{css}</style></div>;
  if (!session) return (
    <div className="f-wrap"><p>Please <a href="/admin">sign in</a> first.</p><style>{css}</style></div>
  );

  return (
    <div className="f-wrap">
      <div className="f-head">
        <h1>Main Database</h1>
        <div className="f-headright">
          <a className="f-link on" aria-current="page" href="/admin/farm">Main Database</a>
          <a className="f-link" href="/admin/map">MB Map</a>
          <a className="f-link" href="/admin/market-data">Off Market</a>
          <a className="f-link" href="/admin/realscout">RealScout</a>
          <a className="f-link" href="/admin/realgeeks">Real Geeks</a>
          <a className="f-link" href="/admin/comps">Comps</a>
          <a className="f-link" href="/admin">Leads</a>
          <span className="f-me">{session.user.email}</span>
          <button className="f-uploadbtn" onClick={() => setTab('upload')}>⬆ Upload CSV</button>
        </div>
      </div>

      {tab === 'upload' ? (
        <>
          <button type="button" className="f-backlink" onClick={() => setTab('search')}>
            ← Back to the parcels
          </button>
          <UploadTab token={session.access_token} />
        </>
      ) : <Table token={session.access_token} />}
      <style>{css}</style>
    </div>
  );
}

function Table({ token }) {
  // The filter grid is a drop-down, shut on arrival, so the results start near
  // the top of the page instead of below two rows of controls. The draft
  // filters live out here, so closing the panel keeps whatever was typed.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [rows, setRows] = useState([]);
  const [matched, setMatched] = useState(0);
  // The row whose detail drawer is open, or null. Holding the row itself, not
  // an id, so the drawer can show what the table already knows while the
  // owner's phone numbers are still being fetched.
  const [detail, setDetail] = useState(null);
  const [open, setOpen] = useState(null);                 // key of the row opened in place
  // The ticked rows, kept whole rather than as ids: the table pages on the
  // server, so a row that scrolls out of the page has to carry its own APN and
  // address with it or the selection would mean nothing once you turn the page.
  const [picked, setPicked] = useState(() => new Map());
  const [totals, setTotals] = useState(null);
  const [zips, setZips] = useState(null);
  const [warnings, setWarnings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');

  // What's typed into the bar, and what's actually being queried. They part
  // company until Search is pressed, so half-finished filters don't fire a
  // query on every keystroke the way the old single search box did.
  // A Match pill on the RealScout or Real Geeks tab links here as
  // /admin/farm?q=<apn>, so arriving with one opens on that parcel instead of
  // the usual Sterling view. Read once, at first render, rather than watched:
  // after that the filter bar owns the state.
  const [draft, setDraft] = useState(openingFilters);
  const [applied, setApplied] = useState(openingFilters);
  const [sort, setSort] = useState('address');
  const [dir, setDir] = useState('asc');
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(PAGE);
  const [mailing, setMailing] = useState(false);
  const [mailNote, setMailNote] = useState('');

  const [opts, setOpts] = useState({
    communities: [], areas: [], sub_types: [], statuses: [], tags: [], lists: [],
    schools: { elementary: [], middle: [], high: [] }, never_listed: 0,
  });
  const [optsPending, setOptsPending] = useState(false);
  const [optsError, setOptsError] = useState('');
  const [mapOpen, setMapOpen] = useState(false);
  const [sortable, setSortable] = useState(null);
  const optsRequested = useRef(false);

  const set = (key) => (v) => setDraft((d) => ({ ...d, [key]: v }));

  // The pick-lists come from the parcels themselves, so they only ever offer
  // values that match something. Building them reads every parcel in the four
  // ZIPs, so it waits until the filter bar is actually touched rather than
  // spending the time on a page that opens on a saved search, and then happens
  // once per visit.
  //
  // A failure here used to leave every list silently empty, which reads as
  // "there are no communities" when it actually means "the request died". The
  // reason is kept and shown in the empty popover instead.
  const ensureOptions = useCallback(async () => {
    if (optsRequested.current) return;
    optsRequested.current = true;
    setOptsPending(true);
    setOptsError('');
    try {
      const res = await fetch('/api/farm?options=1', { headers: { Authorization: 'Bearer ' + token } });
      const j = await res.json().catch(() => null);
      if (res.ok && j) setOpts((o) => ({ ...o, ...j }));
      else {
        setOptsError((j && j.error) || `Could not load the lists (${res.status}). Reload to try again.`);
        optsRequested.current = false;
      }
    } catch (e) {
      setOptsError('Could not load the lists: ' + ((e && e.message) || 'the request failed') + '. Reload to try again.');
      optsRequested.current = false;
    }
    setOptsPending(false);
  }, [token]);

  // Everything the filter bar is asking for, as a query string. Shared by the
  // table and by the mailing export, so the file can never describe a
  // different set of homes than the one on screen.
  const filterParams = useCallback(() => {
    const a = applied;
    const p = new URLSearchParams({
      q: a.q, address: a.address, community: a.community, zip: a.zip,
      mapped_community: a.mapped.join(','),
      area: a.areas.join(','),
      elementary_school: a.elementary.join(','),
      middle_school: a.middle.join(','),
      high_school: a.high.join(','),
      status: a.statuses.join(','),
      off_from: a.offFrom, off_to: a.offTo,
      price_min: a.priceMin, price_max: a.priceMax,
      sqft_min: a.sqftMin, sqft_max: a.sqftMax,
      beds: a.beds, baths: a.baths,
      built_from: a.builtFrom, built_to: a.builtTo,
      zip_not: a.zipNot,
      sub_type: a.subTypes.join(','),
      filter_list_id: a.lists.join(','),
      source: a.source, sort,
    });
    // The score, as the server asks for it: an inclusive band, or "the ones
    // nobody has scored". A band chosen and then left blank in the Custom
    // boxes sends no bound at all rather than a 0, which would be a filter.
    const score = scoreQuery(a);
    if (score.none) p.set('score', 'none');
    else {
      if (score.min !== '' && score.min != null) p.set('score_min', String(score.min));
      if (score.max !== '' && score.max != null) p.set('score_max', String(score.max));
    }
    if (a.occupancy) p.set('occupancy', a.occupancy);
    // Repeated params, not comma-joined — a hand-typed tag may contain a comma.
    for (const t of a.tags) p.append('tag_in', t);
    for (const v of a.leads) p.append('lead', v);
    for (const v of a.contacts) p.append('contact', v);
    for (const v of a.nb) p.append('nb', v);
    for (const v of a.emails) p.append('email', v);
    // dir is null right after switching column: leave it off so the server
    // applies that column's own default rather than receiving "null".
    if (dir) p.set('dir', dir);
    return p;
  }, [applied, sort, dir]);

  // Picking an address from the dropdown opens that home. The suggestion
  // carries only enough to list it, so the full row is fetched the same way the
  // table fetches one -- the panel then shows exactly what it would show if he
  // had searched for it and clicked the row, rather than a thinner copy.
  const openSuggested = useCallback(async (m) => {
    setErr('');
    try {
      const res = await fetch('/api/farm?q=' + encodeURIComponent(m.apn || m.address || '') + '&limit=25', {
        headers: { Authorization: 'Bearer ' + token },
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Could not open that home.');
      // Matched on the key, not taken off the top. A home with no APN is looked
      // up by its address, and "6670 Kenmar" is a prefix of other addresses on
      // the same street -- taking the first row would open the wrong house.
      const rows = json.rows || [];
      const row = rows.find((r) => r.key === m.key) || (m.apn ? rows.find((r) => r.apn === m.apn) : null);
      if (row) setDetail(row);
      else setErr('That home is in the farm but the search could not fetch it. Try searching for it.');
    } catch (e) {
      setErr(e.message || 'Could not open that home.');
    }
  }, [token]);

  const load = useCallback(async () => {
    setLoading(true); setErr('');
    try {
      const p = filterParams();
      p.set('limit', String(pageSize));
      p.set('offset', String(page * pageSize));
      const res = await fetch('/api/farm?' + p.toString(), {
        headers: { Authorization: 'Bearer ' + token },
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Request failed');
      setRows(json.rows || []);
      setMatched(json.matched || 0);
      setTotals(json.totals || null);
      setZips(json.zips || null);
      if (json.sort) setSort(json.sort);
      if (json.dir) setDir(json.dir);
      // Community and Area can only be sorted once the joined view exists, so
      // the server says which columns it will accept rather than the page
      // guessing and quietly sorting by something else.
      setSortable(json.sortable || null);
      setWarnings(json.warnings || []);
    } catch (e) {
      setErr(e.message);
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [token, filterParams, page, pageSize]);

  useEffect(() => { load(); }, [load]);

  // ---- arriving with a home to open ----
  //
  // A pin on the Map view links here as /admin/farm?q=<apn>&open=<apn>: ?q=
  // narrows to the one home, ?open= opens its panel so the click lands on the
  // profile rather than on a one-row table the person then has to click again.
  //
  // Fires once, on the first page of rows that contains the asked-for home,
  // and then clears itself off the URL -- otherwise pressing Search or turning
  // a page would keep reopening the panel. Matched on the row key, the same
  // way openSuggested matches: "6670 Kenmar" is a prefix of other addresses on
  // the same street, so taking the first row would open the wrong house.
  const openedRef = useRef(false);
  useEffect(() => {
    if (openedRef.current || loading || typeof window === 'undefined') return;
    const wanted = new URLSearchParams(window.location.search).get('open');
    if (!wanted) { openedRef.current = true; return; }
    const row = rows.find((r) => r.apn === wanted || r.key === wanted);
    openedRef.current = true;
    if (!row) {
      // The search has finished and the home is not in it. Said out loud
      // rather than leaving the link looking as though it did nothing.
      setErr('That home was linked to but is not in this search. It may have no APN, or sit outside the farm.');
      return;
    }
    setDetail(row);
    const url = new URL(window.location.href);
    url.searchParams.delete('open');
    window.history.replaceState({}, '', url);
  }, [rows, loading]);

  // The pick-lists are wanted the moment the filter bar is touched, and
  // building them is the slowest thing this page asks for. Started as soon as
  // the table is on screen, they are usually there before the popover is
  // opened -- and a page opened only to read a saved search still pays nothing
  // for them until its rows have arrived. ensureOptions only ever runs once.
  useEffect(() => { if (!loading && !err) ensureOptions(); }, [loading, err, ensureOptions]);

  const setSorting = (key) => {
    if (key === sort) setDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    else { setSort(key); setDir(null); }   // null = let the server pick the sensible default
    setPage(0);
  };

  // A new search is a new set of homes, so the ticks from the last one go with
  // it -- carrying them over is how a mail drop ends up with addresses nobody
  // meant to include.
  const freshSearch = () => { setPage(0); setOpen(null); setPicked(new Map()); setMailNote(''); };
  const submit = (e) => { if (e) e.preventDefault(); setApplied(draft); freshSearch(); };
  const apply = (next) => { setDraft(next); setApplied(next); freshSearch(); };
  const reset = () => apply(DEFAULT_FILTERS);
  const clearAll = () => apply(EMPTY);

  // Only the statuses the data actually holds. "Never listed" is a null rather
  // than a value, so it can't be read off the rows as one — and today every
  // parcel here came from a listing, so it is offered only once there is
  // something behind it (once SanGIS parcels that were never listed land).
  const statusOptions = [
    ...opts.statuses.map((s) => ({ value: s, label: STATUS_LABEL[s] || s })),
    ...(opts.never_listed > 0
      ? [{ value: 'none', label: `Never listed (${fmtNum(opts.never_listed)})` }]
      : []),
  ];

  // scoreMin and scoreMax are left out on purpose: they are the Custom band's
  // own two boxes, and scoreBand already counts that choice. Counting all
  // three would report "3 filters on" for one filter.
  const activeCount = Object.keys(EMPTY).filter((k) => {
    const v = applied[k];
    if (k === 'source') return v !== 'all';
    if (k === 'scoreMin' || k === 'scoreMax') return false;
    return Array.isArray(v) ? v.length > 0 : !!v;
  }).length;

  const lastPage = Math.max(Math.ceil(matched / pageSize) - 1, 0);

  // ---- the ticked rows ----
  const pickedRows = Array.from(picked.values());
  const toggleOne = (r) => setPicked((prev) => {
    const next = new Map(prev);
    if (next.has(r.key)) next.delete(r.key); else next.set(r.key, r);
    return next;
  });
  const pageAllPicked = rows.length > 0 && rows.every((r) => picked.has(r.key));
  const togglePage = () => setPicked((prev) => {
    const next = new Map(prev);
    if (pageAllPicked) for (const r of rows) next.delete(r.key);
    else for (const r of rows) next.set(r.key, r);
    return next;
  });
  const clearPicked = () => setPicked(new Map());

  const exportCSV = () => {
    const cols = ['apn', 'address', 'city', 'zip', 'community', 'property_type', 'owner_names',
      'mail_address_line', 'mail_city', 'mail_state', 'mail_zip', 'owner_lives_elsewhere',
      'beds', 'baths', 'living_sqft', 'lot_sqft', 'year_built', 'last_sale_date', 'last_sale_price',
      'last_status', 'last_off_market_date', 'last_list_price', 'total_listings', 'times_sold',
      'seller_score', 'scored_contacts', 'has_mailchimp', 'failed_to_sell', 'has_value_interest',
      'email_kinds', 'has_mailchimp_open', 'has_mailchimp_subscribed',
      'has_realgeeks_subscribed',
      'hoa_fee', 'hoa_fee_frequency', 'mello_roos_annual', 'lat', 'lng', 'source'];
    const esc = (v) => '"' + (v == null ? '' : String(v).replace(/"/g, '""')) + '"';
    // The ticked rows if any are ticked, otherwise the page you are looking at.
    const out = pickedRows.length ? pickedRows : rows;
    const body = [cols.join(',')].concat(out.map((r) => cols.map((c) => esc(r[c])).join(',')));
    const blob = new Blob([body.join('\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = pickedRows.length
      ? 'main-database-selected-' + new Date().toISOString().slice(0, 10) + '.csv'
      : 'main-database-page-' + (page + 1) + '-' + new Date().toISOString().slice(0, 10) + '.csv';
    a.click();
    URL.revokeObjectURL(url);
    setMailNote(`${fmtNum(out.length)} parcel${out.length === 1 ? '' : 's'} written to a spreadsheet CSV.`);
  };

  // The mailing list, in the six columns a mail house merges against:
  // Name, Address1, Address2, city, state, zip. Built on the server from
  // every parcel the filters match -- not the page -- because a mail drop
  // is the whole search or it is nothing.
  //
  // It cannot be a plain download link: this screen authenticates with a
  // bearer token, and a browser download sends no headers. So the file is
  // fetched like any other request and handed to the browser as a blob.
  const exportMailing = async () => {
    // Ticked rows win over the filters. The APNs go up rather than the
    // addresses, so the server still builds every line out of the homeowner
    // database -- same suppression list, same owner of record, same six
    // columns as the whole-search export.
    const apns = pickedRows.map((r) => r.apn).filter(Boolean);
    if (pickedRows.length && !apns.length) {
      setMailNote('None of the selected parcels has an APN, so none of them can be matched to an owner.');
      return;
    }
    setMailing(true); setMailNote('');
    try {
      const p = filterParams();
      p.set('export', 'mailing');
      if (apns.length) p.set('apn_in', apns.join(','));
      const res = await fetch('/api/farm?' + p.toString(), {
        headers: { Authorization: 'Bearer ' + token },
      });
      if (!res.ok) {
        const j = await res.json().catch(() => null);
        setMailNote((j && j.error) || `Could not build the mailing list (${res.status}).`);
        return;
      }
      const h = (k) => Number(res.headers.get(k) || 0);
      const kept = h('X-Mailing-Rows');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'mailing-list-' + new Date().toISOString().slice(0, 10) + '.csv';
      a.click();
      URL.revokeObjectURL(url);

      // Say what was left out and why. A mailing list that quietly drops a
      // third of the search is the kind of thing you find out about from the
      // mail house, which is far too late.
      const dropped = [];
      if (h('X-Mailing-No-Owner')) dropped.push(`${fmtNum(h('X-Mailing-No-Owner'))} with no owner on file`);
      if (h('X-Mailing-No-Apn')) dropped.push(`${fmtNum(h('X-Mailing-No-Apn'))} with no APN to match on`);
      if (h('X-Mailing-Unmailable')) dropped.push(`${fmtNum(h('X-Mailing-Unmailable'))} with an incomplete address`);
      // A record whose owner is "Living Trust" and nothing more names no one
      // to write to, so it is left out rather than printed as paperwork.
      if (h('X-Mailing-No-Person')) dropped.push(`${fmtNum(h('X-Mailing-No-Person'))} whose owner is only a trust name`);
      // The two blocks are said in their own sentence rather than in the list
      // of skips above. Everything in that list is a record the file could not
      // use; these are homes it chose to leave out, which is a different fact
      // and the one Sez asked for a guarantee about.
      const held = [];
      if (h('X-Mailing-Held-Archived')) held.push(`${fmtNum(h('X-Mailing-Held-Archived'))} archived on RealScout`);
      if (h('X-Mailing-Held-Unsubscribed')) held.push(`${fmtNum(h('X-Mailing-Held-Unsubscribed'))} unsubscribed in Mailchimp`);
      if (h('X-Mailing-Held-Bounced')) held.push(`${fmtNum(h('X-Mailing-Held-Bounced'))} whose Mailchimp address bounced`);
      setMailNote(
        `${fmtNum(kept)} address${kept === 1 ? '' : 'es'} of ${fmtNum(h('X-Mailing-Matched'))} `
        + (apns.length ? 'selected' : 'matching') + ' parcels'
        + (dropped.length ? ' — skipped ' + dropped.join(', ') + '.' : '.')
        + (held.length
          ? ` Held back ${held.length > 1
              ? held.slice(0, -1).join(', ') + ' and ' + held[held.length - 1]
              : held[0]}.`
          : ''),
      );
    } catch (e) {
      setMailNote('Could not build the mailing list: ' + ((e && e.message) || 'the request failed'));
    } finally {
      setMailing(false);
    }
  };

  return (
    <>
      {/* Opening it loads the boundaries once; the dropdown and the map share
          draft.mapped, so a shape clicked here shows as a chip there. */}
      <CommunityMapPicker open={mapOpen} onClose={() => setMapOpen(false)}
        selected={draft.mapped} onChange={set('mapped')} token={token} />
      {totals && (
        <div className="f-stats">
          <span><b>{fmtNum(totals.all)}</b> parcels</span>
          <span><b>{fmtNum(totals.with_apn)}</b> with an APN</span>
          <span><b>{fmtNum(totals.farm)}</b> in homeowner database</span>
          <span className="f-dim">
            {zips ? zips.join(' · ') : ''}
          </span>
        </div>
      )}

      {warnings.map((w, i) => <p className="f-warn" key={i}>{w}</p>)}

      <div className="f-filterhead">
        <button type="button" className={'f-filtertoggle' + (filtersOpen ? ' on' : '')}
          aria-expanded={filtersOpen}
          onClick={() => { if (!filtersOpen) ensureOptions(); setFiltersOpen((o) => !o); }}>
          <span className="f-caret">{filtersOpen ? '▾' : '▸'}</span>
          Filters
          {activeCount > 0 && <span className="f-filtercount">{activeCount}</span>}
        </button>
      </div>

      {filtersOpen && (
      <form className="f-filters" onSubmit={(e) => { submit(e); setFiltersOpen(false); }}
        onFocusCapture={ensureOptions} onMouseDownCapture={ensureOptions}>
        <AddressSuggest token={token} value={draft.q} onChange={set('q')} onPick={openSuggested} />
        <input placeholder="Community (MLS text search)…" value={draft.community}
          title="Searches the MLS's own subdivision / neighborhood text, kept on the back end. The Community column itself comes from your Google My Maps boundaries."
          onChange={(e) => set('community')(e.target.value)} />
        {/* Both of these come from the Google My Maps boundaries — the same
            source as the Community and Area columns. */}
        <span className="f-mappick">
          <MultiSelect placeholder="Any community (your map)"
            options={opts.communities.map((c) => ({ value: c.name, label: `${c.name} (${c.count})` }))}
            selected={draft.mapped} onChange={set('mapped')} pending={optsPending} error={optsError} />
          {/* The dropdown stays: with 161 communities, typing a name you know
              beats hunting for its shape. The map is for the ones you don't. */}
          <button type="button" className="f-mapbtn" onClick={() => setMapOpen(true)}
            title="Pick communities by pointing at them on your My Maps boundaries">Map</button>
        </span>
        <MultiSelect placeholder="Any area (your map)"
          options={opts.areas.map((a) => ({ value: a.name, label: `${a.name} (${a.count})` }))}
          selected={draft.areas} onChange={set('areas')} pending={optsPending} error={optsError} />
        <MultiSelect placeholder="Any elementary school"
          options={opts.schools.elementary.map((s) => ({ value: s, label: s }))}
          selected={draft.elementary} onChange={set('elementary')} pending={optsPending} error={optsError} />
        <MultiSelect placeholder="Any middle school"
          options={opts.schools.middle.map((s) => ({ value: s, label: s }))}
          selected={draft.middle} onChange={set('middle')} pending={optsPending} error={optsError} />
        <MultiSelect placeholder="Any high school"
          options={opts.schools.high.map((s) => ({ value: s, label: s }))}
          selected={draft.high} onChange={set('high')} pending={optsPending} error={optsError} />
        <input className="f-zipinput" placeholder="Zip(s)…"
          title="One or more zip codes, separated by commas or spaces"
          value={draft.zip} onChange={(e) => set('zip')(e.target.value)} />
        <input className="f-zipinput" placeholder="Not zip(s)…"
          title={'Zip codes to leave out, separated by commas or spaces. The farm is '
            + '92130, 92067, 92014 and 92091, so "not 92130" is often shorter than naming '
            + 'the other three. A zip in both boxes is left out.'}
          value={draft.zipNot} onChange={(e) => set('zipNot')(e.target.value)} />

        <MultiSelect placeholder="All statuses" options={statusOptions}
          selected={draft.statuses} onChange={set('statuses')} pending={optsPending} error={optsError} />
        <div className="f-datefield">
          <span className="f-datelabel">Off-market date</span>
          <div className="f-daterange">
            <TypedDateInput value={draft.offFrom} onChange={set('offFrom')} title="Off-market from" />
            <span>to</span>
            <TypedDateInput value={draft.offTo} onChange={set('offTo')} title="Off-market to" />
            {(draft.offFrom || draft.offTo) && (
              <button type="button" className="f-dateclear" title="Clear dates"
                onClick={() => setDraft((d) => ({ ...d, offFrom: '', offTo: '' }))}>✕</button>
            )}
          </div>
        </div>
        <input type="number" placeholder="Min sale price" title="Last recorded sale price"
          value={draft.priceMin} onChange={(e) => set('priceMin')(e.target.value)} />
        <input type="number" placeholder="Max sale price" title="Last recorded sale price"
          value={draft.priceMax} onChange={(e) => set('priceMax')(e.target.value)} />
        <input type="number" placeholder="Min sqft" value={draft.sqftMin}
          onChange={(e) => set('sqftMin')(e.target.value)} />
        <input type="number" placeholder="Max sqft" value={draft.sqftMax}
          onChange={(e) => set('sqftMax')(e.target.value)} />

        <input type="number" placeholder="Beds (min)" value={draft.beds}
          onChange={(e) => set('beds')(e.target.value)} />
        <input type="number" placeholder="Baths (min)" value={draft.baths}
          onChange={(e) => set('baths')(e.target.value)} />
        <input type="number" placeholder="Built from" value={draft.builtFrom}
          onChange={(e) => set('builtFrom')(e.target.value)} />
        <input type="number" placeholder="Built to" value={draft.builtTo}
          onChange={(e) => set('builtTo')(e.target.value)} />
        <MultiSelect placeholder="Any property type"
          options={opts.sub_types.map((t) => ({ value: t, label: t }))}
          selected={draft.subTypes} onChange={set('subTypes')} pending={optsPending} error={optsError} />
        <MultiSelect placeholder="Any list"
          options={opts.lists.map((l) => ({ value: l.id, label: `${l.name} (${l.item_count})` }))}
          selected={draft.lists} onChange={set('lists')} pending={optsPending} error={optsError} />
        <MultiSelect placeholder="Any tag"
          options={opts.tags.map((t) => ({ value: t.tag, label: `${t.tag} (${t.count})` }))}
          selected={draft.tags} onChange={set('tags')} pending={optsPending} error={optsError} />
        <select value={draft.source} onChange={(e) => set('source')(e.target.value)}>
          {SOURCES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        {/* Parcels a lead points at, or the ones none does. The match is made
            on the RealScout and Real Geeks tabs and stored, so this is a
            lookup rather than something computed per search. */}
        <MultiSelect placeholder="Any lead"
          options={LEAD_OPTIONS}
          titles={LEAD_TITLES}
          note="Every box you tick must be true — two ticks means both."
          selected={draft.leads}
          onChange={(v) => set('leads')(normalizeLeads(draft.leads, v))} />
        {/* What you hold for the owner: a name, a number, an address to write
            to. Filled by the owner imports on the Upload tab. */}
        <select className={'f-scoreband' + (draft.occupancy ? ' on' : '')}
          value={draft.occupancy}
          title={OCCUPANCY_TITLES[draft.occupancy]}
          onChange={(e) => set('occupancy')(e.target.value)}>
          {OCCUPANCY.map(([v, l]) => <option key={v || 'any'} value={v}>{l}</option>)}
        </select>

        <MultiSelect placeholder="Any contact info"
          options={CONTACT_OPTIONS}
          titles={CONTACT_TITLES}
          note="Every box you tick must be true — two ticks means both."
          selected={draft.contacts}
          onChange={(v) => set('contacts')(normalizeContacts(draft.contacts, v))} />
        {/* What NeverBounce said. Beside the contact filter because it narrows
            the same thing -- not whether an address is on file, but whether
            anyone is behind it. */}
        <MultiSelect placeholder="Any NeverBounce result"
          options={NB_OPTIONS}
          titles={NB_TITLES}
          note="Any box you tick will do — a home qualifies if one of its addresses came back that way."
          selected={draft.nb}
          onChange={(v) => set('nb')(v)} />
        {/* The style of the owner's email address, by who runs the mailbox.
            Next to the contact filter because it narrows the same thing: not
            whether you have an address, but what kind you have. */}
        <MultiSelect placeholder="Any email"
          options={EMAIL_OPTIONS}
          titles={EMAIL_TITLES}
          note="Any box you tick counts — Gmail plus AOL means either."
          selected={draft.emails}
          onChange={set('emails')} />
        {/* How likely the owner is to sell, 0-100. Beside the lead and contact
            filters because it answers the same question they do: who is worth
            the call. */}
        <span className="f-scorefield">
          <select className={'f-scoreband' + (draft.scoreBand ? ' on' : '')}
            value={draft.scoreBand}
            title="Seller score, 0-100. 2,956 parcels have one; the rest have none, which is not a zero."
            onChange={(e) => {
              const v = e.target.value;
              // Leaving Custom throws its two boxes away rather than keeping
              // numbers that are no longer being asked for: a stale 40 in a
              // hidden box is how a search quietly stops matching.
              setDraft((d) => ({ ...d, scoreBand: v, ...(v === 'custom' ? {} : { scoreMin: '', scoreMax: '' }) }));
            }}>
            {SCORE_BANDS.map(([v, l]) => <option key={v || 'any'} value={v}>{v && v !== 'custom' && v !== 'none' ? `Score ${l}` : l}</option>)}
          </select>
          {draft.scoreBand === 'custom' && (
            <span className="f-scorerange">
              <input className="f-scorenum" type="number" min="0" max="100" placeholder="Min"
                title="Lowest score to include (inclusive). Leave blank for no floor."
                value={draft.scoreMin} onChange={(e) => set('scoreMin')(e.target.value)} />
              <span>to</span>
              <input className="f-scorenum" type="number" min="0" max="100" placeholder="Max"
                title="Highest score to include (inclusive). Leave blank for no ceiling."
                value={draft.scoreMax} onChange={(e) => set('scoreMax')(e.target.value)} />
            </span>
          )}
        </span>

        <button className="f-searchbtn" type="submit" disabled={loading}>
          {loading ? 'Searching…' : 'Search'}
        </button>
        <button className="f-resetbtn" type="button" onClick={reset} disabled={loading}
          title="Back to the opening view: Sterling, 92130">Reset</button>
        <button className="f-resetbtn" type="button" onClick={clearAll} disabled={loading}
          title="Every parcel in all four ZIPs">Show all</button>
      </form>
      )}

      <div className="f-resultbar">
        <span>{fmtNum(matched)} parcel{matched === 1 ? '' : 's'} match</span>
        {activeCount > 0 && (
          <span className="f-filterchip">
            {activeCount} filter{activeCount === 1 ? '' : 's'} on
            <button type="button" onClick={clearAll} title="Clear every filter">✕</button>
          </span>
        )}
        {pickedRows.length > 0 && (
          <>
            <span className="f-selcount">{fmtNum(pickedRows.length)} selected</span>
            <button type="button" className="f-textbtn" onClick={clearPicked}>Clear selection</button>
          </>
        )}
        {/* The exports sit at the right-hand end of this row: they act on what
            the count in front of them describes. */}
        <span className="f-resultexports">
          {rows.length > 0 && (
            <button className="f-exportbtn" type="button" onClick={exportCSV}
              title={pickedRows.length
                ? 'Every column, for the parcels you ticked'
                : 'Every column, for the parcels on this page'}>
              {pickedRows.length ? `Export ${fmtNum(pickedRows.length)} selected` : 'Export page CSV'}
            </button>
          )}
          {matched > 0 && (
            <button className="f-exportbtn" type="button" onClick={exportMailing} disabled={mailing}
              title={pickedRows.length
                ? "Name, Address1, Address2, city, state, zip — only the parcels you ticked, addressed to the owner's mailing address"
                : "Name, Address1, Address2, city, state, zip — every parcel these filters match, addressed to the owner's mailing address"}>
              {mailing ? 'Building…'
                : pickedRows.length ? `Mailing list for ${fmtNum(pickedRows.length)}`
                : 'Export mailing list'}
            </button>
          )}
        </span>
      </div>

      {mailNote && <p className="f-mailnote">{mailNote}</p>}

      {err && <p className="f-err">{err}</p>}

      {!err && !loading && rows.length === 0 && (
        <p className="f-dim">No parcels match that.</p>
      )}

      {rows.length > 0 && (
        <>
          <div className="f-tablewrap">
            <table className="f-table">
              <thead>
                <tr>
                  <th className="f-check">
                    <span className="f-cellpad">
                      <input type="checkbox" checked={pageAllPicked} onChange={togglePage}
                        ref={(el) => { if (el) el.indeterminate = !pageAllPicked && rows.some((r) => picked.has(r.key)); }}
                        title={pageAllPicked ? 'Unpick this page' : 'Pick every parcel on this page'} />
                    </span>
                  </th>
                  <th className="f-expand" />
                  {COLUMNS.map(([key, label, cls]) => (
                    <Th key={label} sortKey={key && (!sortable || sortable.includes(key)) ? key : null}
                        label={label} cls={cls}
                        sort={sort} dir={dir} onSort={setSorting} />
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const isOpen = open === r.key;
                  return (
                  <Fragment key={r.key}>
                  <tr className={[isOpen ? 'f-open' : null, picked.has(r.key) ? 'f-picked' : null].filter(Boolean).join(' ') || undefined}>
                    <td className="f-check">
                      <span className="f-cellpad">
                        <input type="checkbox" checked={picked.has(r.key)} onChange={() => toggleOne(r)}
                          title="Pick this parcel for the export" />
                      </span>
                    </td>
                    <td className="f-expand">
                      <span className="f-cellpad">
                        <button type="button" className="f-expandbtn" onClick={() => setOpen(isOpen ? null : r.key)}
                          title={isOpen ? 'Hide the owners and the facts' : 'Show the owners and the facts without leaving the list'}>
                          {isOpen ? '−' : '+'}
                        </button>
                      </span>
                    </td>
                    <td className="f-addr">
                      <button type="button" className="f-addrbtn" onClick={() => setDetail(r)}
                        title="Everything on file for this home">
                        {r.address || '—'}
                      </button>
                    </td>
                    <td className={'f-mono' + (r.apn ? '' : ' f-noapn')}>{fmtApn(r.apn)}</td>
                    {/* A dash, not a zero, for a parcel nobody has scored. The
                        contact count rides in the tooltip: a score worked out
                        from one contact and one from six are not the same
                        claim, and the column has no room to say so. */}
                    <td className="f-r">
                      {r.seller_score == null
                        ? <span className="f-noscore" title="Nobody has scored this parcel yet — which is not the same as a low score">—</span>
                        : <span title={r.scored_contacts
                            ? `From ${fmtNum(r.scored_contacts)} contact${r.scored_contacts === 1 ? '' : 's'} on file`
                            : 'Scored with no contacts on file'}>{r.seller_score}</span>}
                    </td>
                    <td className="f-owner">{r.owner_names || '—'}</td>
                    <td className="f-addr">
                      {r.mail_address_line
                        ? <>
                            {r.mail_address_line}
                            <span className="f-addr2">
                              {[[r.mail_city, r.mail_state].filter(Boolean).join(', '), r.mail_zip]
                                .filter(Boolean).join(' ')}
                            </span>
                            {r.owner_lives_elsewhere && <span className="f-away">lives elsewhere</span>}
                          </>
                        : '—'}
                    </td>
                    {/* The map's name or nothing. "not in your map" says the
                        parcel was tested and sits outside every polygon --
                        Del Mar and Rancho Santa Fe have none drawn. The MLS's
                        own subdivision text is deliberately not shown here. */}
                    <td>{r.community || (r.community_unmapped
                      ? <span className="f-unmapped-cell" title="Tested against your Google My Maps boundaries and outside every one of them">not in your map</span>
                      : '—')}</td>
                    <td>{r.area || '—'}</td>
                    <td>{r.zip || '—'}</td>
                    <td className="f-r">{r.beds ?? '—'}</td>
                    <td className="f-r">{r.baths ?? '—'}</td>
                    <td className="f-r">{fmtNum(r.living_sqft)}</td>
                    <td className="f-r">{r.year_built ?? '—'}</td>
                    <td>{fmtDate(r.last_sale_date)}</td>
                    <td className="f-r">{fmtMoney(r.last_sale_price)}</td>
                    <td>{STATUS_LABEL[r.last_status] || (r.last_status ? r.last_status : 'Never listed')}</td>
                    <td>{fmtDate(r.last_off_market_date)}</td>
                    <td className="f-r">{r.total_listings ?? '—'}</td>
                    <td>
                      <span className={'f-pill f-' + r.source}>
                        {r.source === 'both' ? 'Imported + MLS'
                          : r.source === 'farm' ? 'Imported'
                          : r.source === 'county' ? 'Never listed'
                          : 'MLS only'}
                      </span>
                    </td>
                  </tr>
                  {isOpen && <ParcelDetailRow token={token} row={r} colSpan={COLUMNS.length + 2} />}
                  </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="f-pager">
            <button onClick={() => setPage((p) => Math.max(p - 1, 0))} disabled={page === 0 || loading}>
              ← Previous
            </button>
            <span className="f-dim">
              {fmtNum(page * pageSize + 1)}–{fmtNum(Math.min((page + 1) * pageSize, matched))} of {fmtNum(matched)}
            </span>
            <button onClick={() => setPage((p) => p + 1)} disabled={page >= lastPage || loading}>
              Next →
            </button>
            <label className="f-pagesize">
              Rows
              <select value={pageSize} onChange={(e) => { setPageSize(Number(e.target.value)); setPage(0); }}
                disabled={loading}>
                {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
          </div>

          {detail && (() => {
            // Where this home sits in the results Sez is looking at, so Prev
            // and Next walk them in the order on screen and keep his filters.
            // A home opened from the address box is not in this page's rows,
            // and then there is nothing to step through.
            const idx = rows.findIndex((r) => r.apn === detail.apn);
            return (
              <ParcelDetail token={token} row={detail} onClose={() => setDetail(null)}
                position={idx >= 0 ? { index: idx, total: rows.length } : null}
                onStep={idx >= 0 ? (d) => {
                  const next = rows[idx + d];
                  if (next) setDetail(next);
                } : null} />
            );
          })()}
        </>
      )}
    </>
  );
}

// ===== Upload tab =====
// Same shape as the Off Market upload: name the file, drop it, see what
// happened to every row. What differs is underneath — these exports are keyed
// by street address, so the server looks the APN up before anything is written.

const SOURCES_IN = [
  ['title', 'Title company export'],
  ['county', 'County / assessor export'],
  ['other', 'Skip trace / other'],
  ['manual', 'Hand-built list'],
];

// How many rows go in one request. Vercel refuses a request body over 4.5 MB
// outright, and a 19,000-row owner export is about 5 MB, so a whole file was
// never reaching the code: the 413 it answered with is plain text, reading it
// as JSON threw, and the page showed its catch-all "Upload error." A thousand
// rows is roughly 150 KB and a few seconds of work -- well inside both the
// size limit and the function's time limit, whatever the file turns out to be.
// Measured on the 19,000-row owner export: looking up 1,000 addresses against
// the county points took 8.7 seconds on a cold connection, which is already
// past the platform's own 10-second default, so the piece is half that.
// Measured on the real 19,000-row file: a 500-row piece took about 40 seconds
// against a 60-second ceiling, which is too little room. Halved.
const CHUNK_ROWS = 250;

// A reply that isn't JSON is the platform answering, not the route: say what it
// was rather than losing it in a catch.
async function readReply(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { /* not JSON: fall through */ }
  if (res.status === 413) {
    return { ok: false, error: 'That piece of the file was still too big for one request (413). Fewer rows per request would fix it.' };
  }
  return { ok: false, error: `The server answered ${res.status} with something that wasn't JSON${res.status === 504 ? ' — it ran out of time' : ''}.` };
}

function UploadTab({ token }) {
  const [dragOver, setDragOver] = useState(false);
  const [results, setResults] = useState([]);   // [{filename, status, summary, error}]
  const [uploadName, setUploadName] = useState('');
  const [source, setSource] = useState('title');
  const [pastUploads, setPastUploads] = useState([]);
  const [loadingPast, setLoadingPast] = useState(true);
  const [pastErr, setPastErr] = useState('');
  const fileInputRef = useRef(null);
  const nameReady = uploadName.trim().length > 0;

  const loadPastUploads = async () => {
    try {
      const res = await fetch('/api/farm?uploads=1', { headers: { Authorization: 'Bearer ' + token } });
      const j = await res.json();
      if (res.ok) { setPastUploads(j.uploads || []); setPastErr(''); }
      else setPastErr(j.error || 'Could not load past uploads.');
    } catch { setPastErr('Could not load past uploads.'); }
    setLoadingPast(false);
  };
  useEffect(() => { loadPastUploads(); }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  const processFiles = async (fileList) => {
    if (!nameReady) return;
    const files = Array.from(fileList).filter((f) => /\.csv$/i.test(f.name));
    if (!files.length) return;
    for (const file of files) {
      setResults((rs) => [...rs, { filename: file.name, status: 'working', done: 0, total: 0 }]);
      const mark = (fields) => setResults((rs) => rs.map((r) => (
        r.filename === file.name && r.status === 'working' ? { ...r, ...fields } : r)));
      try {
        const text = await file.text();
        const { chunks, totalRows } = splitFarmCsv(text, CHUNK_ROWS);
        mark({ total: totalRows });

        // One batch, however many requests it takes. The first makes it; the
        // rest name it, so the import reads as one file in the list below.
        let batchId = null;
        let summary = null;
        let failure = null;
        let done = 0;
        for (const part of chunks) {
          const res = await fetch('/api/farm', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify({
              action: 'upload_csv', filename: file.name, csv_text: part.text,
              name: uploadName.trim(), source,
              batch_id: batchId, row_offset: part.row_offset,
            }),
          });
          const j = await readReply(res);
          if (!j.ok) { failure = j.error || 'Upload failed.'; summary = j.summary || summary; break; }
          batchId = j.summary?.batch_id || batchId;
          summary = j.summary;
          done += part.rows;
          mark({ done });
        }

        setResults((rs) => rs.map((r) => (r.filename === file.name && r.status === 'working')
          ? (failure
            ? { ...r, status: 'error', error: failure, summary, done, total: totalRows }
            : { ...r, status: 'ok', summary })
          : r));
        if (!failure) loadPastUploads();
      } catch (e) {
        // Never a bare "Upload error." again. That message said nothing, and
        // the one time it mattered it was hiding a 413 from the platform --
        // so say what was thrown, and put the whole thing in the console.
        console.error('farm upload failed:', e);
        const why = (e && (e.message || e.name)) || String(e) || 'no reason given';
        setResults((rs) => rs.map((r) => (r.filename === file.name && r.status === 'working')
          ? { ...r, status: 'error', error: 'Upload stopped: ' + why } : r));
      }
    }
  };

  const onDrop = (e) => {
    e.preventDefault(); setDragOver(false);
    if (e.dataTransfer.files?.length) processFiles(e.dataTransfer.files);
  };

  const fmtWhen = (v) => (v ? new Date(v).toLocaleString() : '—');

  return (
    <div className="f-upload">
      <div className="f-uploadrow">
        <input className="f-uploadname" placeholder="Client / upload name (e.g. Smith Family)…"
          value={uploadName} onChange={(e) => setUploadName(e.target.value)} />
        <select value={source} onChange={(e) => setSource(e.target.value)}>
          {SOURCES_IN.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
      </div>

      <div
        className={'f-dropzone' + (dragOver ? ' over' : '') + (nameReady ? '' : ' disabled')}
        onDragOver={(e) => { e.preventDefault(); if (nameReady) setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
        onClick={() => { if (nameReady) fileInputRef.current?.click(); }}
      >
        <p className="f-droptitle">Drag &amp; drop CSV export(s) here</p>
        <p className="f-dropsub">
          {nameReady
            ? 'Owner lists, title or county exports — keyed by APN or by street address, any column order. Click to browse.'
            : 'Enter a client / upload name above first.'}
        </p>
        <input ref={fileInputRef} type="file" accept=".csv" multiple style={{ display: 'none' }} disabled={!nameReady}
          onChange={(e) => { if (e.target.files?.length) processFiles(e.target.files); e.target.value = ''; }} />
      </div>

      {results.length > 0 && (
        <div className="f-results">
          {results.slice().reverse().map((r, i) => (
            <div className={'f-result' + (r.status === 'error' ? ' err' : '')} key={i}>
              <div className="f-resultname">{r.filename}</div>
              {r.status === 'working' && (
                <div className="f-resultstat">
                  {r.total
                    ? `Uploading… ${r.done.toLocaleString()} of ${r.total.toLocaleString()} rows`
                    : 'Reading the file…'}
                </div>
              )}
              {r.status === 'error' && <div className="f-resultstat">{r.error}</div>}
              {r.summary && (
                <>
                  <div className="f-resultgrid">
                    <span>Read <b>{fmtNum(r.summary.read)}</b></span>
                    <span>Homes added <b>{fmtNum(r.summary.properties_inserted)}</b></span>
                    <span>Homes updated <b>{fmtNum(r.summary.properties_updated)}</b></span>
                    <span>Owners added <b>{fmtNum(r.summary.owners_added)}</b></span>
                    <span>Owners already on file <b>{fmtNum(r.summary.owners_matched)}</b></span>
                    <span>Phones + emails <b>{fmtNum(r.summary.contacts_added)}</b></span>
                  </div>
                  <div className="f-resultgrid f-resultgrid2">
                    <span>APN looked up from the address <b>{fmtNum(r.summary.apn_from_address)}</b></span>
                    <span>No APN found <b>{fmtNum(r.summary.unplaced)}</b></span>
                    <span>Rejected <b>{fmtNum(r.summary.rejected)}</b></span>
                    {r.summary.litigators > 0 && <span className="f-flag">Litigators <b>{fmtNum(r.summary.litigators)}</b></span>}
                    {r.summary.dnc_phones > 0 && <span className="f-flag">DNC numbers <b>{fmtNum(r.summary.dnc_phones)}</b></span>}
                  </div>
                  {(r.summary.notes || []).map((n, j) => <p className="f-warn" key={j}>{n}</p>)}
                  {(r.summary.unmapped || []).length > 0 && (
                    <p className="f-dim f-unmapped">
                      Columns kept in the raw import but not filed into a field:{' '}
                      {r.summary.unmapped.join(', ')}
                    </p>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="f-pasthead">Past uploads</div>
      {pastErr && <p className="f-warn">{pastErr}</p>}
      {loadingPast ? <p className="f-dim">Loading…</p> : pastUploads.length === 0 ? (
        <p className="f-dim">No uploads yet.</p>
      ) : (
        <div className="f-tablewrap">
          <table className="f-table">
            <thead>
              <tr>
                <th>Name</th><th>Source</th><th>When</th>
                <th className="f-r">Read</th><th className="f-r">Homes added</th><th className="f-r">Homes updated</th>
                <th className="f-r">Owners added</th><th className="f-r">Phones + emails</th><th className="f-r">No APN</th>
              </tr>
            </thead>
            <tbody>
              {pastUploads.map((u) => (
                <tr key={u.id}>
                  <td className="f-addr">{u.file_name || '—'}</td>
                  <td>{u.source}</td>
                  <td>{fmtWhen(u.imported_at)}</td>
                  <td className="f-r">{fmtNum(u.row_count)}</td>
                  <td className="f-r">{u.summary ? fmtNum(u.summary.properties_inserted) : '—'}</td>
                  <td className="f-r">{u.summary ? fmtNum(u.summary.properties_updated) : '—'}</td>
                  <td className="f-r">{u.summary ? fmtNum(u.summary.owners_added) : '—'}</td>
                  <td className="f-r">{u.summary ? fmtNum(u.summary.contacts_added) : '—'}</td>
                  <td className="f-r">{u.summary ? fmtNum(u.summary.unplaced) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}


const css = `
  .f-wrap { max-width: 1100px; margin: 0 auto; padding: 24px 16px 60px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a2630; }
  .f-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 20px; }
  .f-head h1 { font-size: 26px; margin: 0; }
  .f-headright { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
  .f-link { color: #296190; text-decoration: none; font-size: 14px; }
  .f-link:hover { text-decoration: underline; }
  .f-link.on { color: #1a2630; font-weight: 700; cursor: default; }
  .f-link.on:hover { text-decoration: none; }
  .f-me { font-size: 13px; color: #6a7a82; }
  .f-dim { color: #6a7a82; font-size: 14px; }
  .f-err { color: #8a2020; font-size: 14px; }
  .f-warn { background: #fbf6e9; border: 1px solid #e0cf8f; border-radius: 8px; padding: 10px 14px; font-size: 13.5px; color: #6a5a20; }

  /* The community dropdown and its map button travel together. */
  .f-mappick { display: inline-flex; align-items: stretch; gap: 0; }
  .f-mapbtn { border: 1px solid #ccd6dd; border-left: none; background: #f7f9fa; color: #2c4a5e;
    border-radius: 0 7px 7px 0; padding: 0 11px; font-size: 13px; font-weight: 600; cursor: pointer; }
  .f-mapbtn:hover { background: #eef3f6; color: #0b5c8a; }
  .f-mappick > :first-child > * { border-radius: 7px 0 0 7px; }

  /* Picking communities on the map. The shapes are the same Google My Maps
     boundaries that fill the Community column, drawn the way the public
     neighbourhood maps draw them. */
  .cmp-backdrop { position: fixed; inset: 0; background: rgba(14, 26, 34, 0.45);
    display: flex; align-items: center; justify-content: center; z-index: 900; padding: 24px; }
  .cmp-panel { background: #fff; border-radius: 12px; width: min(1180px, 100%); height: min(760px, 92vh);
    display: flex; flex-direction: column; overflow: hidden; box-shadow: 0 24px 60px rgba(0,0,0,.3); }
  .cmp-head { display: flex; align-items: center; gap: 12px; padding: 13px 16px; border-bottom: 1px solid #e6ecef; }
  .cmp-head b { font-size: 15px; color: #1a2630; }
  .cmp-dim { font-size: 12.5px; color: #6b7b85; }
  .cmp-base { margin-left: auto; display: flex; border: 1px solid #ccd6dd; border-radius: 7px; overflow: hidden; }
  .cmp-base button { border: none; background: #fff; padding: 5px 12px; font-size: 12.5px; cursor: pointer; color: #46535a; }
  .cmp-base button.on { background: #0b5c8a; color: #fff; }
  .cmp-x { border: none; background: none; font-size: 24px; line-height: 1; color: #6b7b85; cursor: pointer; padding: 0 4px; }
  .cmp-areas { display: flex; gap: 7px; flex-wrap: wrap; padding: 11px 16px; border-bottom: 1px solid #eef2f4; }
  .cmp-areas button { border: 1px solid #d6dfe4; background: #fff; border-radius: 999px;
    padding: 4px 12px; font-size: 12.5px; color: #42525c; cursor: pointer; }
  .cmp-areas button.on { background: #0b5c8a; border-color: #0b5c8a; color: #fff; }
  .cmp-body { flex: 1; display: flex; min-height: 0; }
  .cmp-side { width: 272px; border-right: 1px solid #eef2f4; display: flex; flex-direction: column; min-height: 0; }
  .cmp-search { margin: 11px; padding: 7px 10px; border: 1px solid #ccd6dd; border-radius: 7px; font-size: 13px; }
  .cmp-bulk { display: flex; align-items: center; gap: 6px; padding: 0 11px 9px; }
  .cmp-bulk button { border: 1px solid #d6dfe4; background: #fff; border-radius: 6px;
    padding: 4px 9px; font-size: 12px; color: #2b3a44; cursor: pointer; }
  .cmp-bulk button:hover:not(:disabled) { background: #f1f6f9; border-color: #b9c9d3; }
  .cmp-bulk button:disabled { opacity: 0.45; cursor: default; }
  .cmp-count { margin-left: auto; font-size: 11.5px; color: #6b7a85; white-space: nowrap; }
  .cmp-list { flex: 1; overflow: auto; padding: 0 7px 11px; }
  .cmp-item { display: flex; align-items: center; gap: 8px; width: 100%; border: none; background: none;
    padding: 6px 8px; border-radius: 6px; cursor: pointer; text-align: left; font-size: 13px; color: #2b3a44; }
  .cmp-item:hover { background: #f1f6f9; }
  .cmp-item.on { background: #e7f0fb; color: #0b4c8a; font-weight: 600; }
  .cmp-dot { width: 11px; height: 11px; border-radius: 3px; flex: none; }
  .cmp-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cmp-n { font-size: 12px; color: #78868f; font-variant-numeric: tabular-nums; }
  .cmp-empty { padding: 14px 10px; font-size: 13px; color: #78868f; }
  .cmp-mapwrap { flex: 1; position: relative; min-width: 0; }
  .cmp-map { position: absolute; inset: 0; }
  .cmp-state { position: absolute; z-index: 5; top: 12px; left: 12px; background: #fff; border: 1px solid #e0e7eb;
    border-radius: 7px; padding: 7px 12px; font-size: 13px; color: #46535a; }
  .cmp-err { color: #a3331f; border-color: #e7c3bb; }
  .cmp-foot { display: flex; align-items: center; gap: 12px; padding: 11px 16px; border-top: 1px solid #e6ecef; }
  .cmp-note { font-size: 12px; color: #6b7b85; max-width: 760px; line-height: 1.45; }
  .cmp-spacer { flex: 1; }
  .cmp-clear { border: 1px solid #ccd6dd; background: #fff; border-radius: 7px; padding: 6px 13px; font-size: 13px; cursor: pointer; color: #46535a; }
  .cmp-done { border: none; background: #0b5c8a; color: #fff; border-radius: 7px; padding: 7px 18px; font-size: 13px; font-weight: 600; cursor: pointer; }
  .leaflet-container { font: inherit; }
  .f-stats { display: flex; gap: 18px; flex-wrap: wrap; font-size: 13.5px; color: #46535a; margin-bottom: 16px; }
  .f-stats b { color: #1a2630; font-size: 15px; }

  .f-filters { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-bottom: 12px; }
  .f-filters input, .f-filters select { padding: 8px 10px; border: 1px solid #d3dade; border-radius: 8px; font-size: 14px; font-family: inherit; background: #fff; color: #1a2630; }
  .f-filters input[type=number] { width: 140px; }
  .f-search { flex: 1 1 240px; min-width: 180px; }
  .f-zipinput { width: 140px; }
  .f-searchbtn { padding: 8px 18px; border: none; border-radius: 8px; background: #296190; color: #fff; font-size: 14px; font-family: inherit; cursor: pointer; }
  .f-searchbtn:disabled { opacity: .6; cursor: default; }
  .f-mailnote { margin: 8px 0 0; padding: 8px 12px; border-radius: 8px; background: #eef5fa; color: #28526f; font-size: 13px; }
  .f-pagesize { display: inline-flex; align-items: center; gap: 6px; margin-left: 12px; color: #69757c; font-size: 13px; }
  .f-pagesize select { padding: 4px 6px; border: 1px solid #d3dade; border-radius: 6px; background: #fff; color: #46535a; font-size: 13px; font-family: inherit; }
  .f-resetbtn, .f-exportbtn { padding: 8px 16px; border: 1px solid #d3dade; border-radius: 8px; background: #fff; color: #46535a; font-size: 14px; font-family: inherit; cursor: pointer; }
  .f-resetbtn:hover, .f-exportbtn:hover { border-color: #296190; color: #296190; }
  .f-exportbtn { color: #296190; }

  /* Date range: label above, three typed boxes below, as on Off Market. */
  .f-datefield { display: flex; flex-direction: column; gap: 2px; }
  .f-datelabel { font-size: 10.5px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: #8a97a0; }
  .f-daterange { display: flex; align-items: center; gap: 6px; font-size: 13px; color: #6a7a82; }
  .f-typeddate { display: inline-flex; align-items: center; gap: 2px; padding: 5px 8px; border: 1px solid #d3dade; border-radius: 8px; background: #fff; color: #9aa4ab; font-size: 13px; }
  .f-typeddate input { border: 0 !important; padding: 0 !important; border-radius: 0 !important; font-size: 13px !important; text-align: center; background: none; }
  .f-typeddate input:focus { outline: none; }
  .f-datemm, .f-datedd { width: 22px; }
  .f-dateyy { width: 38px; }
  .f-dateclear { border: 0; background: none; color: #9aa4ab; cursor: pointer; font-size: 13px; padding: 0 2px; }
  .f-dateclear:hover { color: #8a2020; }

  /* Seller score: a band dropdown, and two boxes only when Custom is picked. */
  .f-multiselectnote {
  padding: 7px 10px 8px; margin: -4px -4px 4px; border-bottom: 1px solid #e3e9ec;
  background: #f7fafb; color: #5a6a72; font-size: 12px; line-height: 1.35;
}
.f-scorefield { display: inline-flex; align-items: center; gap: 6px; }
  .f-scoreband.on { border-color: #296190; color: #1a2630; font-weight: 600; }
  .f-scorerange { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: #6a7a82; }
  .f-filters .f-scorenum[type=number] { width: 76px; }
  .f-noscore { color: #b4bdc3; }

  /* Multi-select popover */
  .f-multiselect { position: relative; }
  .f-multiselectbtn { display: inline-flex; align-items: center; gap: 8px; padding: 8px 10px; border: 1px solid #d3dade; border-radius: 8px; background: #fff; color: #6a7a82; font-size: 14px; font-family: inherit; cursor: pointer; max-width: 240px; }
  .f-multiselectbtn.on { border-color: #296190; color: #1a2630; font-weight: 600; }
  .f-multiselectcaret { font-size: 10px; color: #9aa4ab; }
  .f-multiselectpanel { position: absolute; z-index: 30; top: calc(100% + 4px); left: 0; min-width: 240px; max-height: 300px; overflow-y: auto; background: #fff; border: 1px solid #d3dade; border-radius: 10px; box-shadow: 0 8px 24px rgba(20,40,60,.14); padding: 6px; }
  .f-multiselectsearch { width: 100%; margin-bottom: 4px; }
  .f-multiselectopt { display: flex; align-items: center; gap: 8px; padding: 6px 8px; font-size: 13.5px; border-radius: 6px; cursor: pointer; white-space: nowrap; }
  .f-multiselectopt:hover { background: #f2f6f9; }
  .f-multiselectopt input { width: auto; }
  .f-multiselectclear { display: block; width: 100%; text-align: left; padding: 6px 8px; border: 0; background: none; color: #296190; font-size: 13px; font-family: inherit; cursor: pointer; }
  .f-multiselectempty { padding: 8px; font-size: 13px; color: #9aa4ab; }

  /* The results row carries the exports at its far end. flex-wrap so a narrow
     screen drops them to their own line rather than squeezing the count. */
  .f-resultbar { display: flex; align-items: center; gap: 10px; font-size: 13.5px; color: #46535a; margin-bottom: 12px; flex-wrap: wrap; }
  .f-resultexports { margin-left: auto; display: inline-flex; gap: 8px; }

  /* The Filters drop-down. Shut, it is one line, so the table starts straight
     under the title. The count rides on the button because a shut panel
     otherwise says nothing about what is filtering the rows. */
  .f-filterhead { margin-bottom: 12px; }
  .f-filtertoggle { display: inline-flex; align-items: center; gap: 8px; font-family: inherit; font-size: 14px;
    font-weight: 600; color: #23557f; background: #fff; border: 1px solid #d3dade; border-radius: 8px;
    padding: 8px 14px; cursor: pointer; }
  .f-filtertoggle:hover { border-color: #296190; }
  .f-filtertoggle.on { background: #f4f8fb; border-color: #296190; }
  .f-caret { font-size: 11px; color: #6a7a82; }
  .f-filtercount { background: #296190; color: #fff; border-radius: 999px; min-width: 18px; padding: 1px 6px;
    font-size: 11.5px; font-weight: 700; text-align: center; }
  .f-filterchip { display: inline-flex; align-items: center; gap: 6px; background: #eaf2fa; color: #23557f; border-radius: 999px; padding: 2px 6px 2px 10px; font-size: 12px; font-weight: 600; }
  .f-filterchip button { border: 0; background: none; color: #23557f; cursor: pointer; font-size: 12px; padding: 0 2px; }

  .f-tablewrap { overflow-x: auto; border: 1px solid #e3e8ea; border-radius: 10px; }
  .f-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .f-table th, .f-table td { padding: 9px 12px; border-bottom: 1px solid #eef1f2; text-align: left; white-space: nowrap; }
  .f-table th { background: #f7f9fa; font-weight: 600; color: #46535a; }
  .f-table .f-r { text-align: right; }
  .f-table th.f-sortable { padding: 0; }
  .f-sortbtn { display: inline-flex; align-items: center; gap: 6px; width: 100%; padding: 9px 12px; border: 0; background: none; font: inherit; font-weight: 600; color: #46535a; cursor: pointer; white-space: nowrap; }
  .f-table th.f-r .f-sortbtn { justify-content: flex-end; }
  .f-sortbtn:hover { color: #296190; }
  .f-sortbtn.on { color: #296190; }
  .f-sortbtn:focus-visible { outline: 2px solid #296190; outline-offset: -2px; }
  .f-arrow { font-size: 9px; color: #b3bdc4; }
  .f-sortbtn.on .f-arrow { color: #296190; }

  .f-mono { font-variant-numeric: tabular-nums; }
  .f-noapn { color: #9aa4ab; font-style: italic; font-variant-numeric: normal; }
  /* Addresses wrap rather than stretch the table sideways; min-width stops the
     layout squeezing them to one word per line. */
  .f-table td.f-addr, .f-table td.f-owner { white-space: normal; min-width: 180px; }
  .f-addr2 { display: block; color: #6a7a82; font-size: 12px; }
  .f-away { display: inline-block; margin-top: 2px; font-size: 11px; font-weight: 600; color: #8a5a20; background: #fbf1dd; border-radius: 4px; padding: 1px 6px; }
  /* Keep the tick, the opener and the address visible while scrolling the rest
     sideways. The three offsets have to add up to the widths above them, so
     they are set together rather than each near its own rule. */
  /* No padding on these two: their width comes from the span inside, so the
     34 and 30 below are exact however hard the auto layout squeezes the table.
     The sticky offsets depend on that -- padding the browser is free to drop
     would leave a gap between the tick and the opener. */
  .f-table th.f-check, .f-table td.f-check { padding: 0; width: 34px; position: sticky; left: 0; background: #fff; z-index: 1; }
  .f-table th.f-expand, .f-table td.f-expand { padding: 0; width: 30px; position: sticky; left: 34px; background: #fff; z-index: 1; }
  .f-cellpad { display: flex; align-items: center; justify-content: center; width: 34px; min-height: 36px; }
  .f-expand .f-cellpad { width: 30px; }
  .f-table td.f-addr { position: sticky; left: 64px; z-index: 1; background: #fff; }
  .f-table th.f-check, .f-table th.f-expand, .f-table th.f-addr { background: #f7f9fa; z-index: 2; }
  .f-table th.f-addr { position: sticky; left: 64px; }
  .f-table td.f-check input, .f-table th.f-check input { cursor: pointer; margin: 0; }
  .f-expandbtn { width: 20px; height: 20px; line-height: 1; border: 1px solid #cfd8dd; border-radius: 5px; background: #fff; color: #5a6a72; cursor: pointer; font-size: 13px; padding: 0; }
  .f-expandbtn:hover { border-color: #1c5b34; color: #1c5b34; }
  /* A ticked or opened row has to repaint the sticky cells too: they carry
     their own background, so the row colour would stop at the third column. */
  .f-table tr.f-picked td, .f-table tr.f-picked td.f-check, .f-table tr.f-picked td.f-expand, .f-table tr.f-picked td.f-addr { background: #eef5f0; }
  .f-table tr.f-open td, .f-table tr.f-open td.f-check, .f-table tr.f-open td.f-expand, .f-table tr.f-open td.f-addr { background: #f4f8f6; }

  /* The facts and the owners, opened in place under the row. */
  .f-suggestwrap { position: relative; display: inline-flex; align-items: center; }
  .f-suggestbusy { position: absolute; right: 8px; color: #8a97a3; pointer-events: none; }
  .f-suggest { position: absolute; top: calc(100% + 2px); left: 0; z-index: 40;
    min-width: 300px; max-width: 420px; max-height: 320px; overflow-y: auto;
    margin: 0; padding: 4px; list-style: none;
    background: #fff; border: 1px solid #cfd8e0; border-radius: 8px;
    box-shadow: 0 8px 24px rgba(16,32,48,.14); }
  .f-suggest li { padding: 6px 8px; border-radius: 6px; cursor: pointer;
    display: flex; flex-direction: column; gap: 1px; }
  .f-suggest li.on { background: #eaf4ee; }
  .f-suggestaddr { font-weight: 600; font-size: 13px; color: #16321f; }
  /* The person or number that matched. Green, to read as the answer to what
     was typed rather than as one more fact about the house. */
  .f-suggestwho { font-size: 12px; color: #2f6b45; font-weight: 600; }
  .f-suggestvia { font-weight: 400; color: #5a6672; font-size: 11px; }
  .f-suggestmeta { font-size: 11px; color: #5a6672; }
  .f-suggestnone { color: #5a6672; font-size: 12px; cursor: default; }
  .f-suggestnone:hover { background: none; }
  .f-psstrip { display: flex; gap: 10px; flex-wrap: wrap; margin: 10px 0 2px; }
  .f-psstrip > div { flex: 1 1 120px; min-width: 110px; padding: 10px 12px;
    background: #f3f7f4; border: 1px solid #e0e9e3; border-radius: 10px;
    display: flex; flex-direction: column; gap: 2px; }
  .f-psstripval { font-size: 17px; font-weight: 700; color: #16321f; line-height: 1.15; }
  .f-psstripkey { font-size: 10px; text-transform: uppercase; letter-spacing: .05em; color: #5a6672; }
  .f-pscard { margin: 12px 0 0; padding: 10px 12px; background: #f9fafb;
    border: 1px solid #e4e9ee; border-radius: 10px; }
  .f-pscard h5 { margin: 0 0 6px; font-size: 11px; text-transform: uppercase;
    letter-spacing: .05em; color: #1c5b34; font-weight: 700; }
  .f-psnote { margin: 4px 0 8px; font-size: 11px; color: #5a6672; line-height: 1.45; }
  .f-psgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
    gap: 8px 14px; margin: 0; }
  .f-psgrid > div { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
  .f-psgrid dt { font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: #6b7883; }
  .f-psgrid dd { margin: 0; font-size: 13px; color: #16321f; overflow-wrap: anywhere; }
  .f-psloans { margin-top: 8px; display: flex; flex-direction: column; gap: 8px; }
  .f-psloan { padding-top: 8px; border-top: 1px solid #e4e9ee; }
  .f-pill.ps { background: #ede4fb; color: #4a2a7a; border-color: #d4c2f0; }
  .f-leadstatus { margin: 12px 0 0; padding: 10px 12px; background: #f6f8fa; border-radius: 8px; }
  .f-leadnone { margin: 0 0 8px; font-size: 12px; color: #7a3b14; background: #fdf1e6;
    border: 1px solid #f3d9bf; border-radius: 6px; padding: 6px 8px; }
  .f-leadblocks { list-style: none; margin: 0 0 8px; padding: 0; display: flex;
    gap: 6px; flex-wrap: wrap; }
  .f-leadgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 4px 14px; margin: 0; }
  .f-leadgrid > div { display: flex; align-items: baseline; justify-content: space-between;
    gap: 10px; padding: 3px 0; border-bottom: 1px dotted #e1e7ec; min-width: 0; }
  .f-leadgrid dt { font-size: 12px; color: #5a6672; overflow-wrap: anywhere; }
  .f-leadgrid dd { margin: 0; font-size: 12px; font-weight: 600; color: #98a4ae; flex: 0 0 auto; }
  .f-leadgrid > div.yes dt { color: #1a2630; }
  .f-leadgrid > div.yes dd { color: #1c5b34; }
  .f-people { margin: 12px 0 0; padding: 10px 12px; background: #f6f8fa; border-radius: 8px; }
  .f-peoplehead { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: #5a6672; margin-bottom: 6px; display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .f-people .f-contacts { margin: 0; }
  .f-ps { margin: 0; }
  .f-ps h4 { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .f-pssale { margin-top: 10px; padding-top: 8px; border-top: 1px solid #e4e9ee; }
  .f-detailrow td { background: #fbfcfd; white-space: normal; }
  .f-detail { display: flex; gap: 28px; flex-wrap: wrap; padding: 4px 2px 12px; }
  .f-detailcol { min-width: 260px; flex: 1 1 260px; }
  .f-detailwide { flex: 2 1 420px; }
  .f-detail h4 { margin: 8px 0 8px; font-size: 12px; text-transform: uppercase; letter-spacing: .05em; color: #1c5b34; }
  .f-detail .f-drawerlinks { margin: 12px 0 0; }
  .f-selcount { font-weight: 600; color: #1c5b34; }
  .f-textbtn { background: none; border: none; padding: 0; color: #296190; font-size: 13px; cursor: pointer; text-decoration: underline; }

  .f-pill { font-size: 11.5px; font-weight: 600; border-radius: 999px; padding: 2px 9px; white-space: nowrap; }
  .f-pill.f-farm { background: #e6f1e8; color: #2d5a36; }
  .f-pill.f-both { background: #eaf2fa; color: #23557f; }
  .f-pill.f-mls  { background: #f1f3f4; color: #67737a; }

  .f-backlink { border: 0; background: none; font-family: inherit; font-size: 14px; color: #296190;
    cursor: pointer; padding: 0; margin: 0 0 14px; }
  .f-backlink:hover { text-decoration: underline; }
  .f-uploadbtn { padding: 7px 14px; border: none; border-radius: 8px; background: #296190; color: #fff; font-family: inherit; font-size: 13.5px; cursor: pointer; }

  .f-uploadrow { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; }
  .f-uploadname { flex: 1 1 320px; padding: 11px 14px; border: 1px solid #d3dade; border-radius: 10px; font-size: 15px; font-family: inherit; }
  .f-uploadrow select { padding: 11px 12px; border: 1px solid #d3dade; border-radius: 10px; font-size: 14px; font-family: inherit; background: #fff; color: #1a2630; }
  .f-dropzone { border: 2px dashed #cfe0ea; border-radius: 14px; background: #f8fbfc; padding: 54px 20px; text-align: center; cursor: pointer; transition: background .15s, border-color .15s; }
  .f-dropzone.over { border-color: #296190; background: #eef5fa; }
  .f-dropzone.disabled { cursor: default; opacity: .75; }
  .f-droptitle { margin: 0 0 8px; font-size: 22px; color: #7f8e97; }
  .f-dropsub { margin: 0; font-size: 14px; color: #9aa4ab; }

  .f-results { display: flex; flex-direction: column; gap: 10px; margin-top: 16px; }
  .f-result { border: 1px solid #e3e8ea; border-left: 4px solid #296190; border-radius: 10px; padding: 12px 16px; }
  .f-result.err { border-left-color: #8a2020; }
  .f-resultname { font-weight: 600; font-size: 14px; margin-bottom: 6px; }
  .f-resultstat { font-size: 13.5px; color: #6a7a82; }
  .f-resultgrid { display: flex; gap: 18px; flex-wrap: wrap; font-size: 13px; color: #46535a; }
  .f-resultgrid b { color: #1a2630; font-size: 14.5px; }
  .f-resultgrid2 { margin-top: 6px; color: #6a7a82; }
  .f-resultgrid .f-flag b { color: #8a5a20; }
  .f-unmapped { margin: 8px 0 0; font-size: 12.5px; }
  .f-unmapped-cell { color: #9aa4ab; font-style: italic; }
  .f-result .f-warn { margin: 8px 0 0; }

  .f-pasthead { font-size: 19px; font-weight: 600; margin: 28px 0 12px; }

  /* The detail drawer: one home, everything on file. */
  .f-addrbtn { border: 0; background: none; padding: 0; font: inherit; color: #296190; text-align: left; cursor: pointer; text-decoration: underline; text-decoration-color: #c6d4de; text-underline-offset: 3px; }
  .f-addrbtn:hover { text-decoration-color: #296190; }
  /* Centred over the page, dimmed behind, scrolling inside its own box. */
  .f-modalwrap { position: fixed; inset: 0; background: rgba(20,32,40,.48); z-index: 50;
    display: flex; align-items: center; justify-content: center; padding: 24px;
    overflow-y: auto; }
  .f-modal { width: min(1120px, 100%); max-height: calc(100vh - 48px);
    background: #fff; border-radius: 14px; overflow: hidden;
    display: flex; flex-direction: column;
    box-shadow: 0 18px 60px rgba(20,32,40,.32); }
  /* The header stays put, so the X and the address are still there however
     far down the profile he has scrolled. */
  .f-modalhead { display: flex; align-items: flex-start; justify-content: space-between;
    gap: 12px; padding: 20px 22px 16px; border-bottom: 1px solid #eef2f4;
    background: #fff; flex: 0 0 auto; }
  /* The address had no size of its own.
     .f-drawerhead h3 set 19px for the side drawer, and when the profile
     became a centred modal that selector stopped matching -- nothing
     replaced it, so the street address fell back to the browser's default
     h3, about 16px, and ended up SMALLER than it had been in the drawer.
     It is the first thing Sez reads on the panel and the one line that says
     which house he is looking at, so it leads now. */
  .f-modalhead h3 { margin: 0 0 6px; font-size: 28px; line-height: 1.2;
    font-weight: 700; color: #16212b; letter-spacing: -.01em; }
  /* City, zip, APN, community and area: a step up in size and well darker
     than the #6a7a82 they shared with every other caption on the page.
     These are facts he checks, not labels he skims past. */
  .f-modalhead .f-drawersub { font-size: 15px; line-height: 1.55; color: #44565f; }
  .f-modalhead .f-drawersub .f-mono { font-size: 14px; color: #3c4d56; }
  @media (max-width: 760px) {
    .f-modalhead h3 { font-size: 22px; }
    .f-modalhead .f-drawersub { font-size: 14px; }
  }
  .f-modalbody { overflow-y: auto; padding: 4px 22px 28px; flex: 1 1 auto;
    -webkit-overflow-scrolling: touch; }
  /* Sized for a 460px drawer, these became two enormous buttons across a
     wide modal. They keep their shape instead. */
  .f-modalbody .f-drawerlinks a { flex: 0 0 auto; min-width: 150px; }
  .f-modalcols { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
    gap: 0 28px; align-items: start; }
  /* 270px is chosen against the modal's own width: three fit from roughly a
     900px body upward, and four never do, because four would be too narrow to
     hold a label above its value. */
  .f-pscards { display: grid; grid-template-columns: repeat(auto-fit, minmax(270px, 1fr));
    gap: 12px; align-items: start; }
  .f-pscards .f-pscard { margin: 0; }
  @media (max-width: 760px) {
    .f-modalwrap { padding: 0; }
    .f-modal { width: 100%; max-height: 100vh; border-radius: 0; }
  }
  .f-drawerhead { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
  .f-drawerhead h3 { margin: 0 0 4px; font-size: 19px; color: #1a2630; }
  .f-drawersub { color: #6a7a82; font-size: 13px; line-height: 1.5; }
  .f-drawerclose { border: 0; background: none; font-size: 18px; color: #6a7a82; cursor: pointer; padding: 2px 4px; }
  .f-drawerlinks { display: flex; gap: 10px; margin: 14px 0 4px; }
  .f-drawerlinks a { flex: 1; text-align: center; padding: 9px 12px; border: 1px solid #c6d4de; border-radius: 8px; color: #296190; text-decoration: none; font-size: 14px; font-weight: 600; }
  .f-drawerlinks a:hover { background: #f3f7fa; }
  .f-drawersection { margin-top: 22px; border-top: 1px solid #eef2f4; padding-top: 16px; }
  .f-drawersection h4 { margin: 0 0 10px; font-size: 13px; letter-spacing: .06em; text-transform: uppercase; color: #6a7a82; }
  .f-count { background: #eef2f4; color: #4a5b66; border-radius: 10px; padding: 1px 7px; font-size: 12px; margin-left: 6px; letter-spacing: 0; }
  .f-facts { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 16px; margin: 0; }
  .f-facts div { display: flex; justify-content: space-between; gap: 8px; border-bottom: 1px dotted #e6ecef; padding-bottom: 5px; }
  .f-facts dt { color: #6a7a82; font-size: 13px; }
  .f-facts dd { margin: 0; color: #1a2630; font-size: 13px; font-weight: 600; }
  .f-drawertags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 12px; }
  .f-pill { display: inline-block; background: #eef2f4; color: #4a5b66; border-radius: 10px; padding: 2px 8px; font-size: 12px; margin-left: 6px; }
  .f-pill.on { background: #e4f0e6; color: #2f6b3a; }
  .f-pill.warn { background: #fae7e4; color: #9d2f22; font-weight: 600; }
  /* The email verdicts. Amber for unproven sits deliberately between the
     green and the red: a catch-all domain is not a bad address. */
  .f-pill.vq { font-weight: 600; font-size: 11.5px; }
  .f-pill.vq.ok    { background: #e4f0e6; color: #2f6b3a; }
  .f-pill.vq.maybe { background: #fcefd9; color: #8a5a10; }
  .f-pill.vq.bad   { background: #fae7e4; color: #9d2f22; }
  .f-pill.vq.none  { background: #f1f3f4; color: #76838a; font-weight: 500; }
  .f-roster { list-style: none; margin: 6px 0 0; padding: 0; }
  .f-roster li { display: flex; align-items: baseline; gap: 8px; padding: 3px 0; flex-wrap: wrap; }
  .f-roster li.ent .f-rostername { color: #67737a; font-style: italic; }
  .f-rostername { font-weight: 600; }
  .f-rosterfrom { font-size: 12px; color: #76838a; }
  /* Said quietly: it is a guess from the name, not a fact about the address. */
  .f-whose { font-size: 12px; color: #4a5b66; margin-left: 6px; }
  .f-whose.none { color: #9aa6ad; font-style: italic; }
  .f-whose.guess { color: #9aa6ad; font-style: italic; }
  .f-modalnav { display: flex; align-items: center; gap: 6px; }
  .f-stepbtn { width: 30px; height: 30px; border: 1px solid #d8dee2; background: #fff; border-radius: 7px;
    font-size: 18px; line-height: 1; color: #33424c; cursor: pointer; }
  .f-stepbtn:hover:not(:disabled) { background: #f1f4f6; }
  .f-stepbtn:disabled { opacity: .35; cursor: default; }
  .f-stepcount { font-size: 12px; color: #76838a; min-width: 74px; text-align: center; }
  /* Said quietly, and only where it applies: this line is not from a listing. */
  .f-fromcounty { font-size: 10px; text-transform: uppercase; letter-spacing: .04em;
    color: #8a969d; margin-left: 5px; }
  .f-whosefrom { color: #8a969d; }
  .f-ownercard { border: 1px solid #e6ecef; border-radius: 10px; padding: 12px 14px; margin-bottom: 10px; }
  .f-ownername { font-weight: 600; color: #1a2630; margin-bottom: 4px; }
  .f-contacts { list-style: none; margin: 8px 0 0; padding: 0; }
  .f-contacts li { display: flex; align-items: center; gap: 8px; padding: 3px 0; font-size: 14px; }
  .f-contacts a { color: #296190; text-decoration: none; }
  .f-contacts a:hover { text-decoration: underline; }
  .f-contactlabel { color: #6a7a82; font-size: 12px; }
  .f-drawernote { color: #6a7a82; font-size: 13px; line-height: 1.6; margin: 6px 0; }
  .f-drawererr { color: #9d2f22; font-size: 13px; line-height: 1.6; margin: 6px 0; }
  .f-pager { display: flex; align-items: center; justify-content: center; gap: 16px; margin-top: 16px; }
  .f-pager button { padding: 7px 14px; border: 1px solid #d3dade; border-radius: 8px; background: #fff; color: #296190; font-family: inherit; font-size: 14px; cursor: pointer; }
  .f-pager button:disabled { opacity: .45; cursor: default; color: #6a7a82; }
`;
