// ===== finding a home by the person or the phone number =====
//
// The Parcels search has always been able to find a home by address, by APN,
// by community and by zip -- by anything printed on the house. It could not
// find one by the person living in it, or by the number that just called.
//
// Both now resolve through two stored lookups keyed by APN:
//
//   public.parcel_phones   73,952 numbers on 16,043 homes
//   public.parcel_people   37,392 names on 17,874 homes
//
// Stored, and not worked out per search, for the reason the rest of the view
// ring is stored: this search was taking 3.4s in December and is now 257ms,
// and a per-keystroke scan of 73,000 phone numbers would undo that. See
// add_parcel_phones.sql and add_parcel_people.sql.
//
// Deliberately NOT a column on mls_parcels_mapped. A name haystack joined
// onto the parcel list would be matched with an unindexed `ilike` across all
// 31,582 homes on every search that used it -- which is exactly the shape of
// the query that broke the page in the first place. Resolving the person
// first, against an index built for it, and handing the parcel query a list of
// APNs, keeps the cost of a name search on the name lookup where it belongs
// and adds nothing at all to a search that doesn't use one.

// The same normalisation the matview stores: lower case, anything that is not
// a letter or a digit becomes a space, runs of spaces collapse. "O'Brien"
// and "o brien" meet here; so do "Smith-Jones" and "smith jones".
export const nameKey = (s) => String(s || '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

export const phoneKey = (s) => String(s || '').replace(/\D/g, '');

// How many homes one name may match before the search stops using it. A name
// search is a search for a person: 60 homes carry a Smith, which is a list;
// 8,017 carry the word "Trust", which is not an answer to anything.
//
// The cap also keeps the APN list that goes to the parcel query inside the
// length a URL can carry -- 600 ten-digit APNs is about 6.6KB of query
// string.
export const PERSON_CAP = 600;

// What a typed string could be looking for. Both can be true at once, and
// neither has to be: "13491 Tierra" is an address and nothing else.
export function personProbes(term) {
  const t = String(term || '').trim();
  const digits = phoneKey(t);
  const letters = t.replace(/[^a-zA-Z]/g, '');
  return {
    // Digits and punctuation only, and enough of them to be a number rather
    // than a house number or a fragment of an APN. A string with a letter in
    // it is a name, however many digits trail it.
    phone: letters.length === 0 && digits.length >= 7 ? digits : null,
    // Two, not three. Wu, Li, Xu and Ng are surnames all over this farm --
    // 228 homes carry a Wu -- and a floor of three would quietly refuse to
    // look for them. Two letters is safe here because the match is on the
    // start of a word, not on any position inside one, and because a term
    // that is still too wide is refused by the cap rather than guessed at.
    name: letters.length >= 2 ? nameKey(t) : null,
  };
}

// Phone numbers arrive written every way a person writes one. The lookup
// stores the last ten digits as phone10 and the local seven as phone7, so
// "+1 (858) 792-1234", "1-858-792-1234" and "858.792.1234" are one number,
// and "792-1234" still finds it.
function phoneFilter(digits) {
  const d = digits.length > 10 ? digits.slice(-10) : digits;
  if (d.length >= 10) return `phone10.eq.${d.slice(-10)}`;
  const terms = [`phone10.like.${d}*`];
  // Exactly seven digits is a local number far more often than it is the
  // first seven of a long-distance one, but both are cheap, so try both.
  if (d.length === 7) terms.push(`phone7.eq.${d}`);
  return terms.join(',');
}

// A typed fragment matches the START of a word in the name, not any position
// inside it: typing "lee" should find Brianna Lee and Lee Wang, and should
// not drag in every Gallee and Mcleether in the farm. All three patterns are
// answered by an index -- the leading-wildcard one by the trigram index,
// which is why pg_trgm is installed.
function nameFilter(key) {
  return [
    `name_key.eq.${key}`,
    `name_key.like.${key}*`,
    `name_key.like.* ${key}*`,
  ].join(',');
}

// Resolve a typed string to the homes whose people or phones match it.
//
// Returns the APNs, and for each one the thing that matched, so the search
// box can say WHY a home came up -- a suggestion reading "13491 Tierra Vista
// Cir" with no sign of the name that found it is a confusing answer to
// typing a name.
//
// Never throws. A lookup that is missing (the matviews not yet created) or
// slow must cost the address search nothing: the page falls back to what it
// could always do, and says so once.
export async function findParcelsByPerson(db, term, { cap = PERSON_CAP, truncate = false,
  only = null } = {}) {
  const probes = personProbes(term);
  const out = { apns: [], labels: new Map(), capped: false, warning: null, searched: [] };

  // `only` is for a box that asks one question. The single search box takes
  // whatever is typed and works out whether it is a name or a number, which is
  // right for one box and wrong for two: a box labelled Phone that is given
  // "858" must look for a number, where personProbes would refuse it for being
  // too short to be one and then not look at all. A box labelled Owner name
  // given "Wu" must look for a name even though the single box would also have
  // concluded that.
  if (only === 'phone') {
    probes.name = null;
    // Trust the label over the shape of what was typed: the only reason this
    // box exists is that Sez is typing a phone number into it.
    if (!probes.phone) {
      const digits = String(term || '').replace(/[^0-9]/g, '');
      probes.phone = digits.length >= 3 ? digits : null;
    }
  } else if (only === 'name') {
    probes.phone = null;
  }

  if (!probes.phone && !probes.name) return out;

  // One home can carry ten phone numbers and four names, so a cap counted in
  // HOMES cannot be enforced by a limit counted in ROWS. Both are asked for:
  // `count: 'exact'` gives the true number of matching rows, and the ceiling
  // bounds what is actually transferred. If the count exceeds the ceiling the
  // rows in hand are a fragment, and the only honest reading of them is "too
  // many" -- which is how the first version of this got it wrong, reporting
  // 475 homes for a term that matches 8,009.
  const ceiling = Math.max(cap * 3, 300);
  const jobs = [];
  if (probes.phone) {
    out.searched.push('phone');
    jobs.push(db.from('parcel_phones')
      .select('apn,digits,sources', { count: 'exact' })
      .or(phoneFilter(probes.phone))
      .order('phone10', { ascending: true })
      .limit(ceiling));
  }
  if (probes.name) {
    out.searched.push('name');
    jobs.push(db.from('parcel_people')
      .select('apn,name,name_key,kinds', { count: 'exact' })
      .or(nameFilter(probes.name))
      .order('name_key', { ascending: true })
      .limit(ceiling));
  }

  const results = await Promise.all(jobs.map((j) => j.then(
    (r) => r,
    (e) => ({ error: { message: e?.message || String(e) } }),
  )));

  let partial = false;
  const rows = [];
  for (const r of results) {
    if (r.error) {
      // 42P01 is "no such relation": the migration has not been run. Said
      // plainly, because the alternative is a search box that silently stops
      // finding people.
      const missing = r.error.code === '42P01' || /parcel_phones|parcel_people/.test(r.error.message || '');
      out.warning = missing
        ? 'Searching by owner name and phone number needs add_parcel_phones.sql and add_parcel_people.sql to be run in the Supabase SQL editor. Until then this search looks at addresses, APNs, communities and zips only.'
        : 'Owner name and phone lookup failed: ' + r.error.message;
      continue;
    }
    if (typeof r.count === 'number' && r.count > (r.data || []).length) partial = true;
    for (const row of r.data || []) rows.push(row);
  }

  // Closest first, so that a truncated suggestion list is the twelve best
  // answers and not twelve arbitrary ones: the name as typed, then names
  // starting with it, then names with a later word starting with it.
  const key = probes.name || '';
  const rank = (row) => {
    if (!row.name_key || !key) return 0;
    if (row.name_key === key) return 0;
    if (row.name_key.startsWith(key)) return 1;
    return 2;
  };
  rows.sort((a, b) => rank(a) - rank(b));

  for (const row of rows) {
    if (!row.apn || !/^\d+$/.test(row.apn)) continue;   // see the note below
    if (!out.labels.has(row.apn)) out.labels.set(row.apn, { name: null, phone: null, kinds: [] });
    const at = out.labels.get(row.apn);
    if (row.name && !at.name) {
      at.name = row.name;
      at.kinds = Array.isArray(row.kinds) ? row.kinds : [];
    }
    if (row.digits && !at.phone) {
      at.phone = row.digits;
      at.kinds = Array.isArray(row.sources) ? row.sources : [];
    }
    // Digits only, above. Every APN in both lookups is numeric today
    // (checked: 0 of 111,344 rows are not), and this list is spliced into a
    // PostgREST `in.()` filter, where a stray comma or paren would not be a
    // broken search but a different one.
  }

  const apns = [...out.labels.keys()];

  // The suggestion dropdown shows twelve rows and is redrawn on the next
  // keystroke, so there truncating is the right answer and the ranking above
  // decides what survives.
  if (truncate) {
    out.apns = apns.slice(0, cap);
    return out;
  }

  // The search itself is all or nothing. A truncated list would be a wrong
  // answer wearing a right answer's clothes: the count under the table and
  // every page after the first would be built from an arbitrary few hundred
  // of the matches.
  if (partial || apns.length > cap) {
    out.capped = true;
    out.apns = [];
    out.labels = new Map();
    out.warning = `"${String(term).trim()}" is on more than ${cap} homes, which is too many to search by — type more of it. These results are matched on address, APN, community and zip only.`;
    return out;
  }
  out.apns = apns;
  return out;
}

// How a matched home should be labelled in the suggestion list.
export function matchLabel(hit) {
  if (!hit) return null;
  if (hit.name) return { kind: 'name', label: hit.name, via: hit.kinds || [] };
  if (hit.phone) return { kind: 'phone', label: formatPhone(hit.phone), via: hit.kinds || [] };
  return null;
}

// (858) 792-1234, from whatever the export stored. Only for display: nothing
// matches on this form.
export function formatPhone(digits) {
  const d = phoneKey(digits);
  const ten = d.length > 10 ? d.slice(-10) : d;
  if (ten.length !== 10) return digits;
  return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`;
}
