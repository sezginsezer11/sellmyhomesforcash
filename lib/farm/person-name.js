// Turning an assessor's owner-of-record into a name you can print on an
// envelope.
//
// The county records who holds title, which is frequently a trust: "Cleary
// James & Maria Family Trust 12-10-21". Nobody is called that. The people are
// James and Maria Cleary, and that is what goes on the mail piece.
//
// Two things make this harder than stripping the word "Trust".
//
// Order is not fixed. The assessor writes surname first -- "Newman Anita F
// Revocable Trust" -- but plenty of records arrive the other way round, as
// "Daniel F Weiss Revocable Trust". Both spellings sit in the same column of
// the same import. So the order is decided per name, by looking up which token
// is a given name, against a dictionary built from this database's own owners
// (see buildNameIndex). Those names come from these neighbourhoods, which a
// generic census list would not.
//
// And the source column is cut at 30 characters -- a quarter of every owner
// name hits the cap exactly. `company_name` usually carries the full string,
// so `bestSource` prefers whichever is longer. Where it does not, the cut
// almost always lands in the trust wording or the date, which is discarded
// anyway.

const TRUST_WORDS = /(?<=^|[\s\-\/])(inter|vivos|vivostrust|revocable|irrevocable|revoc|rev|living|liv|famil(y|ies)?|fami|fam|trust|trst|tru|tr|ttee|trustee|trustees|survivors?|surviving|separate|property|marital|decedents?|bypass|residuary|exemption|qtip|credit|shelter|heirs?|estate|dated?|ux|et|al|the|a|b|i{1,3}|iv|v)(?=$|[\s\d\-\/])/gi;

// Suffixes that belong to a person and must survive the scrub above.
const SUFFIX = /^(jr|sr|ii|iii|iv)$/i;

// The start of a trust word, which is what the 30-character cap leaves behind.
const TRUST_STUMP = /^(t|tr|tru|r|re|rev|l|li|liv|f|fa|fam|s|se|sep|p|pr|pro|m|ma|mar|d|da|dat|i|ir|irr|c|co|com|j|jo|joi|e|es|est)$/i;

// A business is left alone: there is no person hiding inside "Valion Capital
// Usa", and inventing one would be worse than printing the company.
const COMPANY = /\b(llc|l\.l\.c|inc|incorporated|corp|corporation|ltd|limited|lp|llp|company|capital|properties|holdings|group|partners|partnership|associates|investments?|ventures|realty|enterprises|bank|church|hoa|association|school|district|university)\b/i;
// "Separate Property" and "Community Property" name how a couple hold title.
// Reading them as a business printed the trust wording on the envelope.
const TITLE_PHRASE = /\b(separate|community|joint)\s+property\b/i;

// Dates, including the ones the 30-character cap chopped: "06-29-" and
// "08-23-1" are as common in this data as a whole date.
// The wording that marks a vesting record rather than a plain name. Only
// these get reordered.
const PAPERWORK = /\b(inter\s+vivos|vivos|trust|trst|tru|tr|ttee|trustee|trustees|revocable|irrevocable|revoc|rev|living|liv|famil(y|ies)?|fami|fam|survivors?|surviving|separate|community|marital|decedents?|bypass|residuary|exemption|qtip|heirs?|estate|dtd|dated|property)(?=$|[\s\d\-\/])|[a-z]trust\b|\d{1,2}[-\/]\d{1,2}|\b(19|20)\d{2}\b/i;

const DATE = /\b\d{1,2}\s*[-\/]\s*\d{1,2}\s*[-\/]?\s*\d{0,4}\b|\b(19|20)\d{2}\b|\b\d{1,4}\b/g;

const tidy = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

// Title case that leaves McBride, O'Hara and Rogin-Abrams alone.
function titleCase(s) {
  return s.replace(/[A-Za-zÀ-ɏ]+/g, (w) => {
    if (/^(de|la|van|von|der|den|del|di|du|le|bin|al)$/i.test(w)) return w.toLowerCase();
    if (SUFFIX.test(w)) return w[0].toUpperCase() + w.slice(1).toLowerCase();
    return w[0].toUpperCase() + w.slice(1).toLowerCase();
  }).replace(/\b(Mc|Mac)([a-z])/g, (m, p, c) => p + c.toUpperCase())
    .replace(/(^|[\s\-'\/])([a-z])/g, (m, a, c) => a + c.toUpperCase());
}

// The column the county filled is capped at 30 characters; company_name is
// often the same string uncut. Take whichever carries more.
export function bestSource(owner) {
  const a = tidy(owner?.owner_name), b = tidy(owner?.company_name);
  return b.length > a.length ? b : a;
}

// A given/surname lookup drawn from the rows that already arrived split into
// first_name and last_name. Nothing here is written to disk or to the repo:
// it is rebuilt from the database each time, because these are real owners.
export function buildNameIndex(rows) {
  const firsts = new Map(), lasts = new Map();
  const add = (map, v) => {
    for (const t of String(v || '').toLowerCase().split(/[\s,]+/)) {
      const w = t.replace(/[^a-zÀ-ɏ'-]/g, '');
      if (w.length > 1 && !SUFFIX.test(w)) map.set(w, (map.get(w) || 0) + 1);
    }
  };
  for (const r of rows || []) {
    if (r.first_name) add(firsts, r.first_name);
    // A last_name that is really a trust string teaches the index nothing.
    if (r.last_name && !/trust|famil|living|revocable/i.test(r.last_name)) add(lasts, r.last_name);
  }
  return {
    isFirst: (w) => firsts.has(w),
    isLast: (w) => lasts.has(w),
    // Which role does this word play more often? Used only to break ties.
    leans: (w) => (firsts.get(w) || 0) - (lasts.get(w) || 0),
    size: firsts.size + lasts.size,
  };
}

const EMPTY_INDEX = { isFirst: () => false, isLast: () => false, leans: () => 0, size: 0 };

// Drop trust wording, dates and stray punctuation, keeping the name tokens.
// `cut` says the source hit the 30-character cap, which is the only reason to
// distrust its last token.
function strip(s, cut) {
  let out = tidy(
    s.replace(/\bdtd\b.*$/i, '')
     .replace(TITLE_PHRASE, ' ')
     .replace(DATE, ' ')
     .replace(TRUST_WORDS, ' ')
     .replace(DATE, ' ')
     .replace(/[.,]/g, ' ')
     .replace(/(?<=[a-z]{3})(trust|trst)\b/gi, '')
     .replace(/-\s*$/, ' ')
     .replace(/\s+/g, ' ')
  );
  // Only a truncated source has a stump to drop. "Revocable Living T" and
  // "Separate Pr" are debris; "Liwen Ji" and "Zhihao Xu" are surnames, and an
  // untruncated "Levis Debora M" ends in a middle initial that tells us the
  // order. Stripping short tails unconditionally turned every two-letter
  // Chinese surname into a family name, which is a lot of this farm.
  if (cut) {
    for (;;) {
      const m = out.match(/\s(\S{1,3})$/);
      if (!m || !TRUST_STUMP.test(m[1])) break;
      out = tidy(out.slice(0, -m[0].length));
    }
  }
  return out;
}

// One side of an "&": a run of tokens that should resolve to one or more
// people who share a surname.
// `lead` marks the first side of the name, which the county writes surname
// first. "Langenauer J" there is a surname and an initial; the same two
// shapes after an ampersand -- "Karen M" -- are a given name and an initial
// belonging to the surname already stated.
function parseSide(tokens, idx, lead) {
  let words = tokens.filter(Boolean);
  if (!words.length) return null;
  if (words.length === 1) {
    const w = words[0];
    if (w.replace(/\./g, '').length === 1) return null;        // a stray initial
    if (SUFFIX.test(w)) return null;                           // a stray "Sr"
    return { given: [], family: w, sure: false };
  }
  if (words.length === 2 && words[1].replace(/\./g, '').length === 1) {
    if (lead && !idx.isFirst(words[0].toLowerCase())) {
      // "Kochenderfer C", "Hong F": surname, then an initial that names no
      // one. Printing "Kochenderfer" alone is worse than naming the family.
      return { given: [words[1]], family: words[0], sure: true };
    }
    return { given: [words[0]], family: null, sure: true };
  }
  // A suffix belongs to the person before it, not to the name's shape.
  if (SUFFIX.test(words[words.length - 1])) words = words.slice(0, -1);
  if (words.length === 1) return { given: [], family: words[0], sure: false };

  const low = words.map((w) => w.toLowerCase());
  const firstIsGiven = idx.isFirst(low[0]), lastIsGiven = idx.isFirst(low[low.length - 1]);
  const firstIsFamily = idx.isLast(low[0]), lastIsFamily = idx.isLast(low[low.length - 1]);

  // "Cleary James" -- the surname leads, as the assessor writes it.
  let surnameLeads;
  let sure = true;
  // "Zoumaras Steven G", "Levis Debora M": a middle initial only ever follows
  // the given name, so the surname must be in front. This is the assessor's
  // own house style and it settles the order without any dictionary.
  const trailingInitial = words.length > 2 && words[words.length - 1].replace(/\./g, '').length === 1;
  if (trailingInitial) { surnameLeads = true; sure = true; }
  else if (!firstIsGiven && lastIsGiven) surnameLeads = true;
  else if (firstIsGiven && !lastIsGiven) surnameLeads = false;
  else if (firstIsFamily && !lastIsFamily) surnameLeads = true;
  else if (!firstIsFamily && lastIsFamily) surnameLeads = false;
  else {
    // Nothing decisive in the dictionary, which is often -- it only knows the
    // names that happened to arrive already split. Fall back to the house
    // style of the records being parsed: these are vesting lines, and the
    // county writes the surname first. Guessing the other way turned
    // "Bucheli-Vallado Ciria" and "Shoar Azam" inside out.
    const lean = idx.leans(low[0]) - idx.leans(low[low.length - 1]);
    surnameLeads = lean <= 0;
    sure = false;
  }

  if (surnameLeads) return { given: words.slice(1), family: words[0], sure };
  return { given: words.slice(0, -1), family: words[words.length - 1], sure };
}

// A middle initial belongs on a deed, not on an envelope.
const dropInitials = (given) =>
  given.filter((w) => w.replace(/\./g, '').length > 1);

/**
 * personName("Cleary James & Maria Family Trust 12-10-21", index)
 *   -> { name: "James & Maria Cleary", kind: "people", sure: true }
 *
 * kind is "people" when real given names came out, "family" when only a
 * surname survived, "company" for a business, and "raw" when nothing could be
 * salvaged and the original is returned untouched.
 */
export function personName(input, index) {
  const idx = index && index.size ? index : EMPTY_INDEX;
  const source = typeof input === 'string' ? tidy(input) : bestSource(input);
  if (!source) return { name: '', kind: 'empty', sure: true };

  if (COMPANY.test(source)) {
    // A company can hold title in trust too; the envelope wants the business,
    // not the instrument.
    const clean = tidy(source.replace(DATE, ' ').replace(/\s*\b(revocable|irrevocable|living|family|trust)\b\s*$/gi, ''));
    return { name: titleCase(clean || source), kind: 'company', sure: true };
  }

  // A record that already arrived split needs none of the guesswork -- but
  // only when both halves are really names. The importer sometimes shovels a
  // whole vesting line into first_name ("A Yerevanian-Seroter Revocable" /
  // "Sonya"), and trusting that printed the trust wording straight through.
  if (typeof input === 'object' && input && input.first_name && input.last_name
      && !PAPERWORK.test(input.first_name) && !PAPERWORK.test(input.last_name)) {
    return { name: titleCase(`${tidy(input.first_name)} ${tidy(input.last_name)}`), kind: 'people', sure: true };
  }

  // The county column stops at 30 characters; company_name sometimes carries
  // the rest. Either way, a source sitting exactly on the cap, or ending in a
  // half-written date, lost its tail.
  const raw = typeof input === 'object' && input ? tidy(input.owner_name) : source;
  const cut = source.length === 30 || raw.length === 30 || /\d[-\/]\s*$/.test(source);
  // A name with no trust or title wording was never written in the
  // assessor's surname-first style: it is already "Harry Wang", "Kaya Hinds",
  // "Liwen Ji". Reordering those was the single largest source of error --
  // 16% of a held-out test, every one of them a name that arrived correct.
  // The surname-first convention belongs to the vesting records, so the
  // reordering stays where that wording is.
  if (!PAPERWORK.test(source)) {
    return { name: titleCase(source.replace(/\s*&\s*/g, ' & ')), kind: 'people', sure: true };
  }

  const sides = source.split(/\s*&\s*|\s+\band\b\s+/i).map((x) => strip(x, cut)).filter(Boolean);
  // "Living Trust", "0719-5516 Family Trust", "B & B Trust 10-16-12": the
  // record names no one. Returning the string would print the instrument on
  // the envelope, which is the thing being fixed, so it returns nothing and
  // the export counts it instead.
  if (!sides.length) return { name: '', kind: 'raw', sure: false, source };

  const parsed = sides.map((x, i) => parseSide(x.split(' '), idx, i === 0)).filter(Boolean);
  if (!parsed.length) return { name: '', kind: 'raw', sure: false, source };

  // "Reeves Scott & Lynda": the second side is a bare given name belonging to
  // the first side's surname, not a second household.
  const people = [];
  let sure = true;
  // One deed can list nine trusts. Borrowing a surname across that many
  // parties invented people -- "Brubaker Bernstein", "Newman Menashe" -- so
  // the borrow is limited to what is plausibly one household.
  const household = parsed.length <= 3;
  for (const p of parsed) {
    if (!p.sure) sure = false;
    // "Reeves Scott & Lynda", "Cleary James & Maria": one word on its own
    // after the ampersand is the spouse's given name, carrying the surname
    // already stated. Treating it as a surname printed "Scott Reeves & Lynda".
    const lone = !p.given.length && p.family;
    const prior = people[people.length - 1];
    // "Karen M" parsed to a given name with no surname: it takes the one
    // already stated.
    if (!p.family && p.given.length) {
      people.push({ given: dropInitials(p.given), family: prior ? prior.family : null });
      continue;
    }
    // A lone token after "&" is a spouse's given name when the side before it
    // already named a whole person: "Reeves Scott & Lynda". When the side
    // before was itself a bare surname -- "Gao & Liu" -- these are two
    // families, not a couple. That shape decides it, because the dictionary
    // cannot: Lynda and Karen both appear as somebody's surname in this data.
    const w = lone ? p.family.toLowerCase() : '';
    const readsAsGiven = lone && household
      && (idx.isFirst(w) || (prior && prior.given && prior.given.length > 0));
    if (lone && prior && prior.family && readsAsGiven) {
      people.push({ given: [p.family], family: prior.family, borrowed: true });
      continue;
    }
    people.push({ given: dropInitials(p.given), family: p.family });
  }

  const sameFamily = people.length > 1 && people.every((p) => p.family === people[0].family);
  let name;
  if (sameFamily) {
    const givens = people.map((p) => p.given.join(' ')).filter(Boolean);
    name = givens.length ? `${givens.join(' & ')} ${people[0].family}` : people[0].family;
  } else {
    name = people.map((p) => [p.given.join(' '), p.family].filter(Boolean).join(' ')).join(' & ');
  }
  name = titleCase(tidy(name));
  // Nine parties will not fit on a label, and nobody reads them. Two named,
  // then "& Others", which is at least true.
  if (people.length > 3 || name.length > 46) {
    const lead = people.slice(0, 2)
      .map((x) => [x.given.join(' '), x.family].filter(Boolean).join(' '))
      .filter(Boolean);
    if (lead.length) name = titleCase(tidy(lead.join(' & ') + (people.length > lead.length ? ' & Others' : '')));
  }

  if (!people.some((p) => p.family || p.given.length)
      || name.replace(/[^A-Za-z]/g, '').length < 2) {
    return { name: '', kind: 'raw', sure: false, source };
  }
  if (people.every((p) => !p.family)) {
    const words = [...new Set(people.flatMap((p) => p.given))];
    return { name: titleCase(words.join(' & ')), kind: 'family', sure: false };
  }
  const anyGiven = people.some((p) => p.given.length);
  if (!anyGiven) {
    // Only a surname survived -- "Thalla Living Trust" tells us the household
    // but not a single person in it.
    return { name: titleCase(people.map((p) => p.family).join(' & ')), kind: 'family', sure };
  }
  return { name, kind: 'people', sure };
}

// What actually goes in the Name column. A household with no given name on
// record is addressed as a family rather than as a trust instrument.
export function mailingPersonName(input, index, { familyPrefix = 'The ', familySuffix = ' Family' } = {}) {
  const r = personName(input, index);
  if (r.kind === 'family' && r.name) return `${familyPrefix}${r.name}${familySuffix}`;
  return r.name;
}

/**
 * The county column stops at 30 characters. `company_name` on the same row
 * usually holds the whole string, so this builds a lookup from the cut
 * version to the full one -- but only where the cut version is unambiguous.
 * "Living Trust" is thirty owners; expanding that to any one of them would
 * put a stranger's name on an envelope.
 */
export function buildExpansion(rows) {
  const seen = new Map();
  for (const r of rows || []) {
    const short = tidy(r.owner_name), full = tidy(r.company_name);
    if (short.length !== 30 || full.length <= short.length) continue;
    if (!full.toLowerCase().startsWith(short.toLowerCase().slice(0, 28))) continue;
    const had = seen.get(short);
    if (had === undefined) seen.set(short, full);
    else if (had !== full) seen.set(short, null); // two candidates: refuse to guess
  }
  const map = new Map();
  for (const [k, v] of seen) if (v) map.set(k, v);
  return map;
}

export function expand(name, map) {
  const n = tidy(name);
  return (map && map.get(n)) || n;
}
