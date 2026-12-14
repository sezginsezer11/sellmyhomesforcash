// =====================================================================
// The mailing list shape: Name, Address1, Address2, city, state, zip
// =====================================================================
//
// One file shape, two screens. The Main Database exports homeowners from
// the farm schema; the RealScout screen exports contacts. Both end up in
// the same six columns because both end up in the same place — a mail
// house, which wants the unit on its own line and nothing else.
//
// The header spelling is deliberately mixed case: Name / Address1 /
// Address2 are capitalised and city / state / zip are not. That is how
// the list Sez works from is spelled, and a mail merge matches column
// names literally, so "City" would silently drop the column.

export const MAILING_COLUMNS = ['Name', 'Address1', 'Address2', 'city', 'state', 'zip'];

// Secondary address designators, as the USPS names them. BOX is absent on
// purpose: "PO Box 1180" is the whole address, not a street with a unit
// hanging off it, and splitting it leaves Address1 reading "PO".
const UNIT_WORDS = [
  'APT', 'APARTMENT', 'UNIT', 'STE', 'SUITE', 'SPC', 'SPACE', 'BLDG', 'BUILDING',
  'FL', 'FLOOR', 'RM', 'ROOM', 'TRLR', 'TRAILER', 'LOT', 'PMB', 'PH', 'DEPT',
];
// `#+` rather than `#`: a handful of rows in the title data carry a doubled
// hash ("## 124"), and one stray character should not keep a whole unit
// number welded onto the street line.
const UNIT_RE = new RegExp(`(?:^|[\\s,])(#+\\s*|(?:${UNIT_WORDS.join('|')})\\b\\.?\\s*)([A-Za-z0-9][A-Za-z0-9-]*)\\s*$`, 'i');

// A box number is the address. Anything matching this is left whole.
const BOX_RE = /\b(?:P\.?\s*O\.?|POST\s+OFFICE)\s*BOX\b|\bPOB\b/i;

const tidy = (v) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim());

// "#" has no spoken form, so it becomes the word the sample list uses.
// Every other designator keeps its own word, just cased consistently.
const unitLabel = (marker) => {
  const word = marker.replace(/[\s.]+$/, '').trim();
  if (/^#+$/.test(word)) return 'Unit';
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
};

// Pulls a trailing unit off a one-line address.
//
//   "10622 Golden Willow Trail #124" -> { line1: "10622 Golden Willow Trail", line2: "Unit 124" }
//   "1053 Inspiration Ln"            -> { line1: "1053 Inspiration Ln",       line2: "" }
//   "PO Box 1180"                    -> { line1: "PO Box 1180",               line2: "" }
//
// Only a TRAILING designator is split, and only when something is left in
// front of it. A line that is nothing but "#124" stays where it is rather
// than leaving Address1 empty, which is the one thing a mail house cannot
// deliver on.
export function splitAddress(line, explicitUnit) {
  const whole = tidy(line);
  const given = tidy(explicitUnit);
  // A unit held in its own column already beats anything parsed out of text.
  if (given) {
    const m = given.match(/^(#\s*|[A-Za-z]+\.?\s*)?(.*)$/);
    const num = tidy(m && m[2]) || given;
    const label = m && m[1] ? unitLabel(m[1]) : 'Unit';
    return { line1: whole, line2: `${label} ${num}`.trim() };
  }
  if (!whole || BOX_RE.test(whole)) return { line1: whole, line2: '' };
  const m = whole.match(UNIT_RE);
  if (!m) return { line1: whole, line2: '' };
  // The comma in "77 Elm Street, Suite 200" belongs to the join, not to the
  // street, and a line ending in one looks like a mistake on an envelope.
  const line1 = tidy(whole.slice(0, m.index)).replace(/[\s,]+$/, '');
  if (!line1) return { line1: whole, line2: '' };
  return { line1, line2: `${unitLabel(m[1])} ${m[2]}`.trim() };
}

// Owner files come out of spreadsheets, and a spreadsheet eats the leading
// zero off an east-coast ZIP: 02139 arrives as "2139". Five digits is the
// only length a mailer accepts, so short all-digit codes are padded back.
// ZIP+4 is kept whole, minus the +0000 that means "no add-on".
export function mailingZip(zip) {
  let v = tidy(zip).replace(/–|—/g, '-');
  if (!v) return '';
  // A ZIP that has been through a spreadsheet comes back as a number:
  // "92,130.00". Strip the thousands separators and the cents and it is a ZIP
  // again. Anything that is not that exact shape is left as it was found --
  // guessing at a bad ZIP is how mail goes to the wrong town.
  const spreadsheet = v.match(/^(\d{1,3}(?:,\d{3})+)(?:\.0+)?$/) || v.match(/^(\d{1,5})\.0+$/);
  if (spreadsheet) v = spreadsheet[1].replace(/,/g, '');
  // Both spellings of ZIP+4, and only those: a plain 92130 must not be read
  // as "9" plus "2130", which an optional hyphen here would do.
  const plus4 = v.match(/^(\d{1,5})-(\d{4})$/) || v.match(/^(\d{5})(\d{4})$/);
  if (plus4) {
    const base = plus4[1].padStart(5, '0');
    return plus4[2] === '0000' ? base : `${base}-${plus4[2]}`;
  }
  if (/^\d{1,5}$/.test(v)) return v.padStart(5, '0');
  return v;
}

// Two owners on one deed get one mail piece, not two. The farm view joins
// them with " & " already; this only tidies the spacing.
export function mailingName(name) {
  return tidy(name).replace(/\s*&\s*/g, ' & ');
}

// Turns one record into the six columns, whatever it came from.
export function mailingRow({ name, address, unit, city, state, zip }) {
  const { line1, line2 } = splitAddress(address, unit);
  return {
    Name: mailingName(name),
    Address1: line1,
    Address2: line2,
    city: tidy(city),
    state: tidy(state).toUpperCase(),
    zip: mailingZip(zip),
  };
}

// A field is quoted only when it has to be, so a file opened in a text
// editor reads the way the sample list does.
const cell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

// CRLF, because RFC 4180 says so and because the mail houses that care
// about it are the ones that reject the file.
export function mailingCsv(rows) {
  const lines = [MAILING_COLUMNS.join(',')];
  for (const r of rows) lines.push(MAILING_COLUMNS.map((c) => cell(r[c])).join(','));
  return lines.join('\r\n') + '\r\n';
}

// A record with no street to print cannot be mailed. Counting them is how
// the screens say "9,840 of 15,084" rather than quietly shipping blanks.
export function isMailable(row) {
  return !!(row.Address1 && row.city && row.zip);
}
