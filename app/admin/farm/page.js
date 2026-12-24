'use client';

import { Fragment, useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { supabaseBrowser } from '../../../lib/supabase-browser';
// The home profile lives in its own file because the Map view opens it too.
import { ParcelDetail, ParcelDetailRow, ParcelProfileStyle } from '../../../components/admin/ParcelProfile';
import {
  fmtDate, fmtMoney, fmtNum, fmtApn, STATUS_LABEL, EMAIL_OPTIONS, EMAIL_TITLES, EMAIL_LABELS, EMAIL_SHORT,
} from '../../../lib/admin-format';
import CommunityMapPicker, { CommunityPickerStyle } from '../../../components/admin/CommunityMapPicker';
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
  q: '', address: '', owner: '', phone: '', community: '', mapped: [], elementary: [], middle: [], high: [],
  zip: '', zipNot: '', areas: [], statuses: [], offFrom: '', offTo: '',
  soldFrom: '', soldTo: '', priceMin: '', priceMax: '',
  sqftMin: '', sqftMax: '', beds: '', baths: '', builtFrom: '', builtTo: '',
  subTypes: [], lists: [], tags: [], source: 'all',
  // What RealScout has seen the home's contacts do. Opens and clicks take a
  // window from a list because RealScout only gives 30, 60 and 90 day totals;
  // visits are dated, so their window is typed.
  rsOpensMin: '', rsOpensWin: '90', rsClicksMin: '', rsClicksWin: '90',
  rsVisitsMin: '', rsVisitsDays: '90',
  // Mailers. 0 is a real answer here and the common one: 29,333 homes have
  // never been mailed.
  mailMin: '', mailMax: '', mailCampaign: '', mailedFrom: '', mailedTo: '',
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

// The farm is these four and only these four, so the ZIP filter is four tick
// boxes. A ZIP typed by hand was a filter that could silently match nothing.
const FARM_ZIPS = ['92130', '92067', '92014', '92091'];

// "Has a lead" is a fixed little list rather than something fetched: there are
// only ever these answers, and asking the server for them would be a round trip
// to be told what we already know.
// What the page opens on: the usual view, unless a ?q= arrived on the URL.
function openingFilters() {
  if (typeof window === 'undefined') return DEFAULT_FILTERS;
  const p = new URLSearchParams(window.location.search);
  const q = p.get('q');
  // A linked APN means "show me this one parcel", so the Sterling community
  // and ZIP would only hide it.
  if (q) return { ...EMPTY, q };

  // Handed over from the MB Map's "Open these in table view", so the table
  // opens on the homes the map was showing rather than on Sterling. Starts
  // from EMPTY for the same reason the APN link does: the default community
  // would hide most of what the map had on screen.
  //
  // The map writes these in the table's own spelling -- the two pages encode
  // the NeverBounce verdicts and the score band differently -- so nothing is
  // translated here. What cannot cross at all is listed in the map's note.
  if (p.get('from') === 'map') {
    const list = (k) => (p.get(k) || '').split(',').map((x) => x.trim()).filter(Boolean);
    const f = { ...EMPTY };
    if (p.get('zip')) f.zip = p.get('zip');
    if (list('mapped').length) f.mapped = list('mapped');
    if (list('nb').length) f.nb = list('nb');
    if (list('leads').length) f.leads = list('leads');
    if (p.get('scoreBand') === 'none') f.scoreBand = 'none';
    else if (p.get('scoreMin')) { f.scoreBand = 'custom'; f.scoreMin = p.get('scoreMin'); }
    return f;
  }
  return DEFAULT_FILTERS;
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
  { value: 'sold', label: 'Listed and sold' },
  { value: 'value_interest', label: 'Home value interest' },
  { value: 'mailchimp_open', label: 'Opened a Mailchimp email at least once' },
  // Sold and still on the list: the contact who was at the address before it
  // sold has not unsubscribed. Ticked beside "Opened a Mailchimp email" the
  // pair asks whether that same person opened one -- 214 homes, not the 232
  // where anyone at the address did. The route makes the swap; see
  // wantSellerOpened in app/api/farm/route.js.
  { value: 'sold_still_mc', label: 'Sold, still on Mailchimp' },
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
  sold: 'Has a recorded closing: the home was listed and it sold. A close date is the test, not a close price, because a sale with no price recorded is still a sale.',
  failed_listing: "Listed and did not sell since the owner bought it: expired, canceled or withdrawn after the last recorded purchase. A listing that failed under a previous owner doesn't count.",
  value_interest: 'Someone matched to this parcel asked what it is worth — a RealScout home report view, or a Real Geeks valuation request.',
  mailchimp_open: 'Someone on this parcel has opened at least one Mailchimp email, from the "Opened at least once" segment of 21 December. Narrows rather than widens: an opener is always in the audience, so this is "In Mailchimp, and they read it". Counts people who have since unsubscribed — they still read one.',
  sold_still_mc: 'The person who was at this address before it sold is still subscribed \u2014 they sold and kept reading. 414 homes. Tick "Opened a Mailchimp email" with it and the pair asks one question instead of two: did that same person open one, which is 214 homes. Not the 232 where anyone at the address opened \u2014 on 18 of those it is the new owner, whose interest is not the seller\u2019s. It only sees sales the MLS recorded.',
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
const LEAD_SIGNALS = ['failed_listing', 'sold', 'value_interest', 'mailchimp_open', 'mailchimp_subscribed',
  'realgeeks_subscribed'];

// Under AND the only impossible combinations are the self-contradictory ones,
// and there are just two kinds: a pick against its own "not", and "No lead at
// all" against a CRM it says you do not have. Everything else is a legitimate
// narrowing and is left exactly as ticked -- this used to drop picks that are
// now the whole point of the dropdown.
//
// Resolved in favour of what was just clicked, so a click never does nothing.
// Which stored snapshot answers a typed number of days. Opens and clicks are
// RealScout's own running totals and the sync keeps three of them, at 30, 60
// and 90; visits are dated rows, so they already take any number truthfully.
// The same rule runs in app/api/farm/route.js and on the MB Map, so all three
// answer a typed 45 with the same window.
const ALERT_SNAPSHOTS = [30, 60, 90];
function snapshotFor(days) {
  const n = Math.round(Number(days));
  if (!Number.isFinite(n) || n <= 0) return 90;
  let best = ALERT_SNAPSHOTS[0];
  for (const w of ALERT_SNAPSHOTS) if (Math.abs(w - n) <= Math.abs(best - n)) best = w;
  return best;
}

// How much day-by-day history there is, worded so it never claims more than
// it has. The record exists and grows; the counts still come from the stored
// 30/60/90 totals until summing days is wired up, and this says exactly that.
function historyLine(h) {
  if (!h || !h.days_captured) return '';
  const d = h.days_captured;
  const gap = h.days_spanned && h.days_spanned > d ? `, ${h.days_spanned - d} missed` : '';
  return ` A day-by-day record has been kept since ${h.since} (${d} day${d === 1 ? '' : 's'}${gap}); longer windows become answerable from it as it builds.`;
}

function WindowNote({ asked, history }) {
  const n = Math.round(Number(asked));
  if (!Number.isFinite(n) || n <= 0) return null;
  const used = snapshotFor(n);
  if (used === n) return null;
  const line = historyLine(history);
  return (
    <span className="f-rswinnote"
      title={n > 90 && line ? line.trim() : undefined}>
      {n > 90
        ? 'over 90 days \u2014 RealScout counts no further back' + (line ? ' (history building)' : '')
        : `over ${used} days \u2014 stored at 30, 60 and 90 only`}
    </span>
  );
}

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
          <a className="f-link" href="/admin/mailers">Mailers</a>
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
      <ParcelProfileStyle />
    </div>
  );
}

function Table({ token }) {
  // The filter grid is a drop-down, shut on arrival, so the results start near
  // the top of the page instead of below two rows of controls. The draft
  // filters live out here, so closing the panel keeps whatever was typed.
  const [filtersOpen, setFiltersOpen] = useState(true);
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
      owner: a.owner, phone: a.phone,
      off_from: a.offFrom, off_to: a.offTo,
      sold_from: a.soldFrom, sold_to: a.soldTo,
      price_min: a.priceMin, price_max: a.priceMax,
      sqft_min: a.sqftMin, sqft_max: a.sqftMax,
      beds: a.beds, baths: a.baths,
      built_from: a.builtFrom, built_to: a.builtTo,
      zip_not: a.zipNot,
      sub_type: a.subTypes.join(','),
      filter_list_id: a.lists.join(','),
      source: a.source, sort,
      rs_opens_min: a.rsOpensMin, rs_clicks_min: a.rsClicksMin, rs_visits_min: a.rsVisitsMin,
      mail_min: a.mailMin, mail_max: a.mailMax, mail_campaign: a.mailCampaign,
      mailed_from: a.mailedFrom, mailed_to: a.mailedTo,
    });
    // The windows only mean something next to a minimum, so they are sent only
    // when one is asked for.
    if (a.rsOpensMin !== '') p.set('rs_opens_win', a.rsOpensWin || '90');
    if (a.rsClicksMin !== '') p.set('rs_clicks_win', a.rsClicksWin || '90');
    if (a.rsVisitsMin !== '') p.set('rs_visits_days', a.rsVisitsDays || '90');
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

  // ---- live results ----
  //
  // There is no Search button. Any change to a filter is applied after a pause,
  // so typing "1200000" into a price box fires one query and not seven. The
  // first render is skipped, or the page would search twice on arrival, and a
  // draft that already matches what is applied is skipped too -- Reset, Show
  // all and the presets set both at once, and without this each would search a
  // second time a third of a second later.
  const liveRef = useRef(false);
  useEffect(() => {
    if (!liveRef.current) { liveRef.current = true; return; }
    if (JSON.stringify(draft) === JSON.stringify(applied)) return;
    const t = setTimeout(() => { setApplied(draft); freshSearch(); }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, applied]);

  // ---- the four ZIPs the farm is ----
  //
  // Tick boxes rather than a box to type in: there are four, they never change,
  // and typing one was a chance to typo a filter that silently matches nothing.
  const zipList = (v) => (v || '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  const toggleZip = (z) => setDraft((d) => {
    const have = zipList(d.zip);
    return { ...d, zip: (have.includes(z) ? have.filter((x) => x !== z) : [...have, z]).join(', ') };
  });

  // ---- saved searches ----
  //
  // Both are spelled out in the filters they stand for rather than being a
  // query of their own, so the chips show exactly what they asked for and any
  // one of them can be taken off afterwards.
  //
  // "Batch ready" leans on the three do-not-add blocks being filters here:
  // not in RealScout yet, and not archived, unsubscribed or bounced. Those read
  // live, so somebody who opted out this morning is out of this list this
  // afternoon. 9,858 homes match it today.
  const PRESETS = [
    { name: 'RealScout batch ready',
      title: 'Has an email NeverBounce called valid, is not on RealScout yet, and is not archived, '
        + 'unsubscribed or bounced. The builder checks the blocks again before a batch goes up.',
      filters: { ...EMPTY, contacts: ['email'], nb: ['valid'],
        leads: ['-realscout', '-rs_archived', '-mc_unsubscribed', '-mc_bounced'] } },
    { name: 'PHR Mailchimp openers',
      title: 'Pacific Highlands Ranch, where somebody has opened a Mailchimp email at least once. '
        + '382 homes today.',
      filters: { ...EMPTY, areas: ['Pacific Highlands Ranch'], leads: ['mailchimp_open'] } },
  ];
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

  // ---- one chip per thing that is narrowing the rows ----
  //
  // Built from `applied`, not from the draft: a chip has to describe the rows
  // on screen, not what is half-typed in a box. Taking one off patches the
  // draft and applies it in the same breath, so the count moves at once.
  //
  // A filter that holds a list gets a chip each, because that is how they come
  // off -- "Sterling and Torrey Hills" is two decisions, not one.
  const chips = useMemo(() => {
    const out = [];
    const drop = (patch) => () => apply({ ...draft, ...patch });
    const labelOf = (options, v) => {
      const hit = options.find((o) => (Array.isArray(o) ? o[0] : o.value) === v);
      return hit ? (Array.isArray(hit) ? hit[1] : hit.label) : v;
    };
    const listChip = (key, options, value) => {
      (applied[key] || []).forEach((v) => out.push({
        id: key + ':' + v,
        label: options ? labelOf(options, v) : v,
        clear: drop({ [key]: (applied[key] || []).filter((x) => x !== v) }),
      }));
      void value;
    };

    if (applied.q) out.push({ id: 'q', label: `“${applied.q}”`, clear: drop({ q: '' }) });
    if (applied.community) out.push({ id: 'community', label: `MLS text: ${applied.community}`, clear: drop({ community: '' }) });
    listChip('mapped', null);
    listChip('areas', null);
    listChip('elementary', null);
    listChip('middle', null);
    listChip('high', null);
    zipList(applied.zip).forEach((z) => out.push({
      id: 'zip:' + z, label: z,
      clear: drop({ zip: zipList(applied.zip).filter((x) => x !== z).join(', ') }),
    }));
    zipList(applied.zipNot).forEach((z) => out.push({
      id: 'zipNot:' + z, label: 'not ' + z,
      clear: drop({ zipNot: zipList(applied.zipNot).filter((x) => x !== z).join(', ') }),
    }));
    listChip('statuses', statusOptions);
    if (applied.owner) out.push({
      key: 'owner', label: 'Owner: ' + applied.owner, clear: drop({ owner: '' }),
    });
    if (applied.mailMin !== '' || applied.mailMax !== '') out.push({
      key: 'mailn',
      label: 'Mailers ' + (applied.mailMin !== '' && applied.mailMax !== ''
        ? applied.mailMin + '\u2013' + applied.mailMax
        : applied.mailMin !== '' ? applied.mailMin + '+' : 'up to ' + applied.mailMax),
      clear: drop({ mailMin: '', mailMax: '' }),
    });
    if (applied.mailCampaign) out.push({
      key: 'mailc',
      label: 'Mailer: ' + (opts.campaigns || []).find((c) => c.id === applied.mailCampaign)?.name
        || 'one mailer',
      clear: drop({ mailCampaign: '' }),
    });
    if (applied.mailedFrom || applied.mailedTo) out.push({
      key: 'mailed',
      label: 'Last mailed ' + (applied.mailedFrom || 'any') + ' to ' + (applied.mailedTo || 'any'),
      clear: drop({ mailedFrom: '', mailedTo: '' }),
    });
    if (applied.rsOpensMin !== '') out.push({
      key: 'rsopens', label: `RealScout opens ${applied.rsOpensMin}+ in ${snapshotFor(applied.rsOpensWin)}d`,
      clear: drop({ rsOpensMin: '' }),
    });
    if (applied.rsClicksMin !== '') out.push({
      key: 'rsclicks', label: `RealScout clicks ${applied.rsClicksMin}+ in ${snapshotFor(applied.rsClicksWin)}d`,
      clear: drop({ rsClicksMin: '' }),
    });
    if (applied.rsVisitsMin !== '') out.push({
      key: 'rsvisits', label: `RealScout visits ${applied.rsVisitsMin}+ in ${applied.rsVisitsDays}d`,
      clear: drop({ rsVisitsMin: '' }),
    });
    if (applied.phone) out.push({
      key: 'phone', label: 'Phone: ' + applied.phone, clear: drop({ phone: '' }),
    });
    if (applied.soldFrom || applied.soldTo) out.push({
      key: 'sold',
      label: 'Sold ' + (applied.soldFrom || 'any') + ' to ' + (applied.soldTo || 'any'),
      clear: drop({ soldFrom: '', soldTo: '' }),
    });
    if (applied.offFrom || applied.offTo) out.push({
      id: 'off',
      label: 'Off-market ' + (applied.offFrom || 'any') + ' to ' + (applied.offTo || 'any'),
      clear: drop({ offFrom: '', offTo: '' }),
    });
    const range = (id, label, minKey, maxKey, fmt = (v) => v) => {
      if (!applied[minKey] && !applied[maxKey]) return;
      out.push({
        id,
        label: label + ' ' + (applied[minKey] ? fmt(applied[minKey]) : 'any')
          + ' to ' + (applied[maxKey] ? fmt(applied[maxKey]) : 'any'),
        clear: drop({ [minKey]: '', [maxKey]: '' }),
      });
    };
    range('price', 'Price', 'priceMin', 'priceMax', (v) => '$' + Number(v).toLocaleString());
    range('sqft', 'Sqft', 'sqftMin', 'sqftMax');
    range('built', 'Built', 'builtFrom', 'builtTo');
    if (applied.beds) out.push({ id: 'beds', label: `${applied.beds}+ beds`, clear: drop({ beds: '' }) });
    if (applied.baths) out.push({ id: 'baths', label: `${applied.baths}+ baths`, clear: drop({ baths: '' }) });
    listChip('subTypes', null);
    listChip('lists', opts.lists.map((l) => ({ value: l.id, label: l.name })));
    listChip('tags', null);
    if (applied.source && applied.source !== 'all') out.push({
      id: 'source', label: labelOf(SOURCES, applied.source), clear: drop({ source: 'all' }),
    });
    listChip('leads', LEAD_OPTIONS);
    if (applied.occupancy) out.push({
      id: 'occupancy', label: labelOf(OCCUPANCY, applied.occupancy), clear: drop({ occupancy: '' }),
    });
    listChip('contacts', CONTACT_OPTIONS);
    listChip('nb', NB_OPTIONS);
    listChip('emails', EMAIL_OPTIONS);
    if (applied.scoreBand) out.push({
      id: 'score',
      label: applied.scoreBand === 'custom'
        ? `Score ${applied.scoreMin || 'any'} to ${applied.scoreMax || 'any'}`
        : labelOf(SCORE_BANDS, applied.scoreBand),
      clear: drop({ scoreBand: '', scoreMin: '', scoreMax: '' }),
    });
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applied, draft, statusOptions, opts.lists, opts.campaigns]);

  // The badge on "More filters" counts only what is inside it. Counting all of
  // them would have it read 2 on arrival for Sterling and 92130, which are both
  // in plain view above it -- a badge pointing at a panel that looks empty.
  const PANEL_KEYS = ['areas', 'elementary', 'middle', 'high', 'zipNot', 'subTypes',
    'priceMin', 'priceMax', 'sqftMin', 'sqftMax', 'builtFrom', 'builtTo', 'beds', 'baths',
    'owner', 'phone',
    'offFrom', 'offTo', 'soldFrom', 'soldTo', 'occupancy', 'lists', 'tags', 'leads',
    'contacts', 'nb', 'emails', 'source'];
  const panelCount = PANEL_KEYS.filter((k) => {
    const v = applied[k];
    if (k === 'source') return v !== 'all';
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
      <CommunityPickerStyle />
      {totals && (
        <div className="f-stats">
          <span><b>{fmtNum(totals.all)}</b> parcels</span>
          <span><b>{fmtNum(totals.with_apn)}</b> with an APN</span>
          <span><b>{fmtNum(totals.farm)}</b> in homeowner database</span>
          <span>{zips ? zips.join(' · ') : ''}</span>
        </div>
      )}

      {warnings.map((w, i) => <p className="f-warn" key={i}>{w}</p>)}

      {/* Searches Sez repeats, spelled out in the filters they stand for so the
          chips show what they asked for and any one of them can come off. */}
      <div className="f-presets">
        <span className="f-presetlabel">Saved</span>
        {PRESETS.map((p) => (
          <button key={p.name} type="button" className="f-preset" title={p.title}
            onClick={() => { apply(p.filters); setFiltersOpen(false); }}>{p.name}</button>
        ))}
      </div>

      <form className="f-filterform" onSubmit={submit}
        onFocusCapture={ensureOptions} onMouseDownCapture={ensureOptions}>
        {/* The ones he uses every day stay in view. The rest fold away, so 28
            controls of equal weight no longer bury the five that matter. */}
        {/* Sez's layout: six lines, each one row on a wide screen, wrapping on
            a narrow one. The panel opens by default because every filter now
            lives in it -- folded shut by default it would have hidden the
            address box, which is the control he uses most. */}
        <div className="f-topbar">
          <button type="button" className={'f-filtertoggle' + (filtersOpen ? ' on' : '')}
            aria-expanded={filtersOpen}
            onClick={() => { if (!filtersOpen) ensureOptions(); setFiltersOpen((o) => !o); }}>
            <span className="f-caret">{filtersOpen ? '\u25be' : '\u25b8'}</span>
            Filters
            {panelCount > 0 && <span className="f-filtercount">{panelCount}</span>}
          </button>
          <button className="f-resetbtn" type="button" onClick={reset} disabled={loading}
            title="Back to the opening view: Sterling, 92130">Reset</button>
          <button className="f-resetbtn" type="button" onClick={clearAll} disabled={loading}
            title="Every parcel in all four ZIPs">Show all</button>
        </div>

        {filtersOpen && (
          <div className="f-panel">

            {/* 1 -- who and where, by name */}
            <div className="f-fline">
              <span className="f-flinelabel">Address &amp; people</span>
              <div className="f-flinefields">
                <AddressSuggest token={token} value={draft.q} onChange={set('q')} onPick={openSuggested} />
                <input className="f-ftext" placeholder="Owner name\u2026"
                  title={'First and last name, or the name on title. Matches the start of any word '
                    + 'in the name, so "Wu" finds Wu and "Ran Sal" finds Ranjit Salvi. 15,064 homes '
                    + 'carry a name.'}
                  value={draft.owner} onChange={(e) => set('owner')(e.target.value)} />
                <input className="f-ftext" placeholder="Phone number\u2026"
                  title={'Any phone on the home. Punctuation does not matter, and a few digits '
                    + 'match the start of a number. 14,848 homes have one.'}
                  value={draft.phone} onChange={(e) => set('phone')(e.target.value)} />
              </div>
            </div>

            {/* 2 -- where on the map */}
            <div className="f-fline">
              <span className="f-flinelabel">Place</span>
              <div className="f-flinefields">
                <span className="f-zipticks">
                  {FARM_ZIPS.map((z) => {
                    const on = zipList(draft.zip).includes(z);
                    return (
                      <label key={z} className={'f-ziptick' + (on ? ' on' : '')}>
                        <input type="checkbox" checked={on} onChange={() => toggleZip(z)} />
                        {z}
                      </label>
                    );
                  })}
                </span>
                <input className="f-zipinput" placeholder="Not zip(s)\u2026"
                  title={'Zip codes to leave out, separated by commas or spaces. A zip ticked above and '
                    + 'named here is left out -- the narrower instruction wins.'}
                  value={draft.zipNot} onChange={(e) => set('zipNot')(e.target.value)} />
                {/* One button that opens the map, as Sez asked: no drop-down in
                    between. The boundaries are his own from My Maps, never the
                    MLS's subdivision text -- the two used to sit side by side in
                    look-alike boxes and were easy to mix up. The picked ones
                    stay beside it so they can be seen and taken off without
                    opening the map again. */}
                <span className="f-mappick">
                  <button type="button" className="f-mapopen" onClick={() => setMapOpen(true)}
                    title="Pick communities by pointing at them on your My Maps boundaries">
                    Community map
                    {draft.mapped.length > 0 && (
                      <span className="f-mapcount">{draft.mapped.length}</span>
                    )}
                  </button>
                  {draft.mapped.map((c) => (
                    <button key={c} type="button" className="f-mapchip" title={'Stop filtering by ' + c}
                      onClick={() => set('mapped')(draft.mapped.filter((x) => x !== c))}>
                      {c} <span aria-hidden="true">&#10005;</span>
                    </button>
                  ))}
                </span>
                <MultiSelect placeholder="Any area (your map)"
                  options={opts.areas.map((a) => ({ value: a.name, label: `${a.name} (${a.count})` }))}
                  selected={draft.areas} onChange={set('areas')} pending={optsPending} error={optsError} />
                <MultiSelect placeholder="Any elementary school"
                  options={opts.schools.elementary.map((x) => ({ value: x, label: x }))}
                  selected={draft.elementary} onChange={set('elementary')} pending={optsPending} error={optsError} />
                <MultiSelect placeholder="Any middle school"
                  options={opts.schools.middle.map((x) => ({ value: x, label: x }))}
                  selected={draft.middle} onChange={set('middle')} pending={optsPending} error={optsError} />
                <MultiSelect placeholder="Any high school"
                  options={opts.schools.high.map((x) => ({ value: x, label: x }))}
                  selected={draft.high} onChange={set('high')} pending={optsPending} error={optsError} />
              </div>
            </div>

            {/* 3 -- what the MLS has watched happen */}
            <div className="f-fline">
              <span className="f-flinelabel">Market history</span>
              <div className="f-flinefields">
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
                        onClick={() => setDraft((d) => ({ ...d, offFrom: '', offTo: '' }))}>\u2715</button>
                    )}
                  </div>
                </div>
                <div className="f-datefield">
                  <span className="f-datelabel">Last sold</span>
                  <div className="f-daterange">
                    <TypedDateInput value={draft.soldFrom} onChange={set('soldFrom')} title="Sold from" />
                    <span>to</span>
                    <TypedDateInput value={draft.soldTo} onChange={set('soldTo')} title="Sold to" />
                    {(draft.soldFrom || draft.soldTo) && (
                      <button type="button" className="f-dateclear" title="Clear dates"
                        onClick={() => setDraft((d) => ({ ...d, soldFrom: '', soldTo: '' }))}>\u2715</button>
                    )}
                  </div>
                  <span className="f-datenote">
                    A sale date is recorded for 13,700 of 31,163 homes, all from the MLS. A home it
                    has never listed has none and is left out by either bound.
                  </span>
                </div>
                <span className="f-range">
                  <span className="f-rangelabel">Sale price</span>
                  <input type="number" placeholder="$ from" title="Last recorded sale price"
                    value={draft.priceMin} onChange={(e) => set('priceMin')(e.target.value)} />
                  <span>to</span>
                  <input type="number" placeholder="$ to" title="Last recorded sale price"
                    value={draft.priceMax} onChange={(e) => set('priceMax')(e.target.value)} />
                </span>
              </div>
            </div>

            {/* 4 -- the building itself */}
            <div className="f-fline">
              <span className="f-flinelabel">Property</span>
              <div className="f-flinefields">
                <MultiSelect placeholder="Any property type"
                  options={opts.sub_types.map((t) => ({ value: t, label: t }))}
                  selected={draft.subTypes} onChange={set('subTypes')} pending={optsPending} error={optsError} />
                <span className="f-range">
                  <span className="f-rangelabel">Sqft</span>
                  <input type="number" placeholder="from" value={draft.sqftMin}
                    onChange={(e) => set('sqftMin')(e.target.value)} />
                  <span>to</span>
                  <input type="number" placeholder="to" value={draft.sqftMax}
                    onChange={(e) => set('sqftMax')(e.target.value)} />
                </span>
                <span className="f-range">
                  <span className="f-rangelabel">At least</span>
                  <input type="number" placeholder="beds" value={draft.beds}
                    onChange={(e) => set('beds')(e.target.value)} />
                  <input type="number" placeholder="baths" value={draft.baths}
                    onChange={(e) => set('baths')(e.target.value)} />
                </span>
                <span className="f-range">
                  <span className="f-rangelabel">Year built</span>
                  <input type="number" placeholder="from" value={draft.builtFrom}
                    onChange={(e) => set('builtFrom')(e.target.value)} />
                  <span>to</span>
                  <input type="number" placeholder="to" value={draft.builtTo}
                    onChange={(e) => set('builtTo')(e.target.value)} />
                </span>
              </div>
            </div>

            {/* 5 -- what you can reach them with */}
            <div className="f-fline">
              <span className="f-flinelabel">Reaching them</span>
              <div className="f-flinefields">
                <select className={'f-scoreband' + (draft.occupancy ? ' on' : '')}
                  value={draft.occupancy}
                  title={OCCUPANCY_TITLES[draft.occupancy]}
                  onChange={(e) => set('occupancy')(e.target.value)}>
                  {OCCUPANCY.map(([v, l]) => <option key={v || 'any'} value={v}>{l}</option>)}
                </select>
                <MultiSelect placeholder="Any contact info"
                  options={CONTACT_OPTIONS}
                  titles={CONTACT_TITLES}
                  note="Every box you tick must be true \u2014 two ticks means both."
                  selected={draft.contacts}
                  onChange={(v) => set('contacts')(normalizeContacts(draft.contacts, v))} />
                <MultiSelect placeholder="Any email"
                  options={EMAIL_OPTIONS}
                  titles={EMAIL_TITLES}
                  note="Any box you tick counts \u2014 Gmail plus AOL means either."
                  selected={draft.emails}
                  onChange={set('emails')} />
                <MultiSelect placeholder="Any NeverBounce result"
                  options={NB_OPTIONS}
                  titles={NB_TITLES}
                  note="Any box you tick will do \u2014 a home qualifies if one of its addresses came back that way."
                  selected={draft.nb}
                  onChange={(v) => set('nb')(v)} />
              </div>
            </div>

            {/* 6 -- how he has worked them */}
            <div className="f-fline">
              <span className="f-flinelabel">Our lists</span>
              <div className="f-flinefields">
                <MultiSelect placeholder="Any lead"
                  options={LEAD_OPTIONS}
                  titles={LEAD_TITLES}
                  note={'Every box you tick must be true \u2014 two ticks means both.'
                    + (draft.leads.includes('sold_still_mc') && draft.leads.includes('mailchimp_open')
                      ? ' Those two together ask one question: did the person who sold open an'
                        + ' email. 214 homes, not the 232 where anyone at the address did.'
                      : '')}
                  selected={draft.leads}
                  onChange={(v) => set('leads')(normalizeLeads(draft.leads, v))} />
                {/* What RealScout has seen them do. The days are typed on all
                    three, but only visits can answer any number: they carry a
                    date each. Opens and clicks are stored as totals at 30, 60
                    and 90, so a typed number is answered by the nearest of
                    those and the note underneath says which. */}
                <span className="f-rsengage"
                  title="RealScout alert opens. 670 homes opened one in the last 90 days. A home with no RealScout contact has no count, which is not a count of nought.">
                  <span className="f-rslabel">Opens</span>
                  <input className="f-rsnum" type="number" min="0" placeholder="any"
                    value={draft.rsOpensMin} onChange={(e) => set('rsOpensMin')(e.target.value)} />
                  <input className="f-rsdays" type="number" min="1" placeholder="90"
                    value={draft.rsOpensWin} onChange={(e) => set('rsOpensWin')(e.target.value)} />
                  <span className="f-rsunit">days</span>
                  <WindowNote asked={draft.rsOpensWin} history={opts.daily_history} />
                </span>
                <span className="f-rsengage"
                  title="RealScout alert clicks. 189 homes clicked one in the last 90 days.">
                  <span className="f-rslabel">Clicks</span>
                  <input className="f-rsnum" type="number" min="0" placeholder="any"
                    value={draft.rsClicksMin} onChange={(e) => set('rsClicksMin')(e.target.value)} />
                  <input className="f-rsdays" type="number" min="1" placeholder="90"
                    value={draft.rsClicksWin} onChange={(e) => set('rsClicksWin')(e.target.value)} />
                  <span className="f-rsunit">days</span>
                  <WindowNote asked={draft.rsClicksWin} history={opts.daily_history} />
                </span>
                <span className="f-rsengage"
                  title="Listing and home-value-report views on RealScout, each with a date, so any number of days works. They go back to 16 December 2025; 421 homes have one.">
                  <span className="f-rslabel">Visits</span>
                  <input className="f-rsnum" type="number" min="0" placeholder="any"
                    value={draft.rsVisitsMin} onChange={(e) => set('rsVisitsMin')(e.target.value)} />
                  <input className="f-rsdays" type="number" min="1" placeholder="90"
                    value={draft.rsVisitsDays} onChange={(e) => set('rsVisitsDays')(e.target.value)} />
                  <span className="f-rslabel">days</span>
                </span>
                <span className="f-scorefield">
                  <select className={'f-scoreband' + (draft.scoreBand ? ' on' : '')}
                    value={draft.scoreBand}
                    title="Seller score, 0-100. 2,956 parcels have one; the rest have none, which is not a zero."
                    onChange={(e) => {
                      const v = e.target.value;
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
                <MultiSelect placeholder="Any list"
                  options={opts.lists.map((l) => ({ value: l.id, label: `${l.name} (${l.item_count})` }))}
                  selected={draft.lists} onChange={set('lists')} pending={optsPending} error={optsError} />
                <MultiSelect placeholder="Any tag"
                  options={opts.tags.map((t) => ({ value: t.tag, label: `${t.tag} (${t.count})` }))}
                  selected={draft.tags} onChange={set('tags')} pending={optsPending} error={optsError} />
                <select value={draft.source} onChange={(e) => set('source')(e.target.value)}>
                  {SOURCES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </div>
            </div>

            {/* 7 -- what has been put in the post. Kept for this line from the
                start, as Sez asked. */}
            <div className="f-fline">
              <span className="f-flinelabel">Mailers</span>
              <div className="f-flinefields">
                <span className="f-rsengage"
                  title="How many mailers this home has had. 0 is a real answer and the common one: 569 homes of 29,902 have ever been mailed, so leaving both boxes blank is not the same as asking for 0.">
                  <span className="f-rslabel">Sent</span>
                  <input className="f-rsnum" type="number" min="0" placeholder="min"
                    value={draft.mailMin} onChange={(e) => set('mailMin')(e.target.value)} />
                  <span className="f-rslabel">to</span>
                  <input className="f-rsnum" type="number" min="0" placeholder="max"
                    value={draft.mailMax} onChange={(e) => set('mailMax')(e.target.value)} />
                </span>
                <select value={draft.mailCampaign}
                  title="Homes that were on one particular mailing list."
                  onChange={(e) => set('mailCampaign')(e.target.value)}>
                  <option value="">Any mailer</option>
                  {(opts.campaigns || []).map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}{c.send_date ? ' \u00b7 ' + c.send_date : ''}
                    </option>
                  ))}
                </select>
                <span className="f-datefield"
                  title="When the home was last mailed. The dates come from the mailer, and those are approximate -- taken from print-shop emails and invoices -- so they can be edited on the Mailers screen.">
                  <span className="f-datelabel">Last mailed</span>
                  <input type="date" value={draft.mailedFrom}
                    onChange={(e) => set('mailedFrom')(e.target.value)} />
                  <span>to</span>
                  <input type="date" value={draft.mailedTo}
                    onChange={(e) => set('mailedTo')(e.target.value)} />
                </span>
                <a className="f-mailerlink" href="/admin/mailers">Record a mailer &rarr;</a>
              </div>
            </div>
          </div>
        )}
      </form>

      <div className="f-resultbar">
        <span>{fmtNum(matched)} parcel{matched === 1 ? '' : 's'} match</span>
        {/* One chip per thing narrowing the rows, each with its own ✕. The
            count beside them is what they add up to, and "Clear all" is only
            offered once there is more than one thing to clear. */}
        {chips.map((c) => (
          <span className="f-filterchip" key={c.id}>
            {c.label}
            <button type="button" onClick={c.clear} title={'Stop filtering by ' + c.label}>✕</button>
          </span>
        ))}
        {chips.length > 1 && (
          <button type="button" className="f-textbtn" onClick={clearAll}
            title="Every parcel in all four ZIPs">Clear all</button>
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
  .f-mapopen { display: inline-flex; align-items: center; gap: 6px; padding: 8px 12px;
    border: 1px solid #296190; border-radius: 8px; background: #f3f8fc; color: #296190;
    font-size: 13.5px; font-family: inherit; font-weight: 600; cursor: pointer; }
  .f-mapopen:hover { background: #e8f1f9; }
  .f-mapcount { min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
    background: #296190; color: #fff; font-size: 11px; line-height: 18px; text-align: center; }
  .f-mapchip { padding: 6px 10px; border: 1px solid #d3dade; border-radius: 999px;
    background: #fff; color: #42535c; font-size: 12.5px; font-family: inherit; cursor: pointer; }
  .f-mapchip:hover { border-color: #aab6bc; }
  .f-mappick > :first-child > * { border-radius: 7px 0 0 7px; }

  /* A quiet line. These three numbers barely change from day to day, so the
     bold 15px figures were pulling the eye away from the rows underneath --
     the numbers now read at the same size, weight and colour as their words. */
  .f-stats { display: flex; gap: 10px; flex-wrap: wrap; font-size: 12px; color: #9aa4ab;
    margin-bottom: 14px; }
  .f-stats b { color: inherit; font-size: inherit; font-weight: 500; }
  .f-stats span + span::before { content: '·'; margin-right: 10px; color: #c8d0d4; }

  .f-search { flex: 1 1 240px; min-width: 180px; }
  .f-zipinput { width: 140px; }
  .f-mailnote { margin: 8px 0 0; padding: 8px 12px; border-radius: 8px; background: #eef5fa; color: #28526f; font-size: 13px; }
  .f-pagesize { display: inline-flex; align-items: center; gap: 6px; margin-left: 12px; color: #69757c; font-size: 13px; }
  .f-pagesize select { padding: 4px 6px; border: 1px solid #d3dade; border-radius: 6px; background: #fff; color: #46535a; font-size: 13px; font-family: inherit; }
  .f-resetbtn, .f-exportbtn { padding: 8px 16px; border: 1px solid #d3dade; border-radius: 8px; background: #fff; color: #46535a; font-size: 14px; font-family: inherit; cursor: pointer; }
  .f-resetbtn:hover, .f-exportbtn:hover { border-color: #296190; color: #296190; }
  .f-exportbtn { color: #296190; }

  /* Date range: label above, three typed boxes below, as on Off Market. */
  .f-datefield { display: flex; flex-direction: column; gap: 2px; }
  .f-datelabel { font-size: 10.5px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: #8a97a0; }
  .f-datenote { display: block; font-size: 11px; color: #9aa4ab; line-height: 1.4; margin-top: 4px; max-width: 280px; }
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
.f-mailerlink { align-self: center; font-size: 13px; color: #296190; text-decoration: none;
  border-bottom: 1px solid rgba(41, 97, 144, .3); }
.f-mailerlink:hover { border-bottom-color: #296190; }
.f-rsengage { display: inline-flex; align-items: center; gap: 5px; padding: 0 8px;
  border: 1px solid #d3dade; border-radius: 8px; background: #fff; height: 36px; }
.f-rslabel { font-size: 12.5px; color: #6a7a82; white-space: nowrap; }
.f-rsnum { width: 56px; }
.f-rsdays { width: 52px; }
.f-rsunit { font-size: 11.5px; color: #7d8b92; }
.f-rswinnote { font-size: 11px; color: #8a6d3b; margin-left: 4px; }
.f-flinefields .f-rsengage input { padding: 0 6px; border: none; height: 30px; font-size: 13px; }
.f-flinefields .f-rsengage select { padding: 0 4px; border: none; height: 30px; font-size: 13px;
  background: transparent; }
.f-scorefield { display: inline-flex; align-items: center; gap: 6px; }
  .f-scoreband.on { border-color: #296190; color: #1a2630; font-weight: 600; }
  .f-scorerange { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: #6a7a82; }
  .f-scorenum[type=number] { width: 76px !important; }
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
  /* ---- the filter bar ---- */
  .f-presets { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
  .f-presetlabel { font-size: 12px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase;
    color: #6a7a82; }
  .f-preset { font-family: inherit; font-size: 13px; font-weight: 600; color: #23557f; background: #eaf2fa;
    border: 1px solid #cfe0ee; border-radius: 999px; padding: 5px 12px; cursor: pointer; }
  .f-preset:hover { background: #dcebf7; border-color: #296190; }

  .f-filterform { margin-bottom: 12px; }
  /* The five he uses daily, on one line that wraps. */
  .f-topbar { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  .f-topbar input, .f-topbar select { padding: 8px 10px; border: 1px solid #d3dade; border-radius: 8px;
    font-size: 14px; font-family: inherit; background: #fff; color: #1a2630; }

  /* Four ZIPs, four boxes. They read as one control, so they are joined up. */
  .f-zipticks { display: inline-flex; border: 1px solid #d3dade; border-radius: 8px; overflow: hidden; }
  .f-ziptick { display: inline-flex; align-items: center; gap: 5px; font-size: 13px; color: #46535a;
    padding: 8px 10px; cursor: pointer; border-right: 1px solid #e3e8ea; background: #fff; }
  .f-ziptick:last-child { border-right: 0; }
  .f-ziptick.on { background: #eaf2fa; color: #23557f; font-weight: 700; }
  .f-ziptick input { margin: 0; cursor: pointer; }

  /* The drop-down, in four sections. */
  .f-panel { margin-top: 12px; border: 1px solid #e3e8ea; border-radius: 10px; background: #fafcfd;
    padding: 4px 16px 16px; }
  /* ---- the six filter lines ----
     Each line is one row on a wide screen and wraps on a narrow one. The
     fields flow rather than sitting in a fixed grid, because the lines hold
     between three and seven controls of very different widths and a column
     grid would either squeeze the date ranges or strand the short selects. */
  .f-fline { display: flex; align-items: flex-start; gap: 12px; padding: 10px 0;
    border-top: 1px solid #edf1f4; }
  .f-fline:first-child { border-top: none; }
  .f-flinelabel { flex: 0 0 104px; padding-top: 7px; font-size: 11px; font-weight: 700;
    text-transform: uppercase; letter-spacing: .04em; color: #8a949c; }
  .f-flinefields { flex: 1; min-width: 0; display: flex; flex-wrap: wrap; gap: 8px;
    align-items: flex-start; }
  .f-ftext { padding: 7px 10px; border: 1px solid #d3dade; border-radius: 8px;
    font-size: 13.5px; font-family: inherit; background: #fff; color: #1c2b33; min-width: 170px; }
  @media (max-width: 760px) {
    .f-fline { flex-direction: column; gap: 6px; }
    .f-flinelabel { flex: none; padding-top: 0; }
  }

  .f-flinefields input, .f-flinefields select { padding: 8px 10px; border: 1px solid #d3dade;
    border-radius: 8px; font-size: 14px; font-family: inherit; background: #fff; color: #1a2630; }
  .f-flinefields input[type=number] { width: 110px; }
  /* The tick boxes inside the ZIP row are their own control and must not pick
     up the box styling above. */
  .f-flinefields .f-ziptick input { padding: 0; border: none; width: auto; }

  /* A range is one thing, so its two boxes sit together under one label
     instead of being two unrelated boxes called Min and Max. */
  .f-range { display: inline-flex; align-items: center; gap: 6px; border: 1px solid #d3dade;
    border-radius: 8px; background: #fff; padding: 0 10px 0 0; }
  .f-range .f-rangelabel { font-size: 12.5px; color: #46535a; background: #f4f7f8; align-self: stretch;
    display: flex; align-items: center; padding: 0 10px; border-right: 1px solid #e3e8ea;
    border-radius: 8px 0 0 8px; white-space: nowrap; }
  .f-range input { border: 0 !important; padding: 8px 2px !important; width: 92px !important; }
  .f-range span { font-size: 13px; color: #6a7a82; }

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
  .f-selcount { font-weight: 600; color: #1c5b34; }
  .f-textbtn { background: none; border: none; padding: 0; color: #296190; font-size: 13px; cursor: pointer; text-decoration: underline; }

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
  .f-drawerhead { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
  .f-drawerhead h3 { margin: 0 0 4px; font-size: 19px; color: #1a2630; }
  .f-pager { display: flex; align-items: center; justify-content: center; gap: 16px; margin-top: 16px; }
  .f-pager button { padding: 7px 14px; border: 1px solid #d3dade; border-radius: 8px; background: #fff; color: #296190; font-family: inherit; font-size: 14px; cursor: pointer; }
  .f-pager button:disabled { opacity: .45; cursor: default; color: #6a7a82; }
`;
