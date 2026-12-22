// Who a home belongs to, and which of them an email address looks like.
//
// Shared by the farm admin's home panel and by the RealScout upload builder,
// so the screen and the upload list can never disagree about whose address
// something is.

// Words that are part of an entity's name, not a person's. Matching on these
// would tie every address at a trust to the word "trust".
const NOT_A_NAME = new Set(['trust', 'trustee', 'tr', 'family', 'living', 'revocable',
  'irrevocable', 'the', 'and', 'survivors', 'survivor', 'estate', 'of', 'llc', 'inc', 'lp',
  'llp', 'co', 'company', 'properties', 'property', 'partnership', 'dated', 'agreement',
  'jt', 'ten', 'etal', 'et', 'al', 'joint', 'tenants', 'community', 'separate', 'decd',
  'deceased', 'a', 'an', 'his', 'her', 'their']);

export function titleCase(n) {
  return String(n).toLowerCase().replace(/\b([a-z])([a-z'-]*)/g, (m, a, b) => a.toUpperCase() + b);
}

// Every person a home has a name for, labelled by where the name came from.
//
// Buyer names arrive surname first -- "BREEN CHURCH JEREMY J H" -- and which
// word is the surname cannot be told reliably, so a name is title-cased for
// reading and NEVER reordered. The matcher compares token by token, so the
// order does not matter to it.
export function buildRoster({ titleNames = [], propstream = null, skipTrace = [] } = {}) {
  const roster = [];
  const seen = new Set();

  const addPerson = (label, name, isEntity) => {
    const raw = (name || '').toString().trim();
    if (!raw) return;
    const tokens = raw.toLowerCase().replace(/[^a-z\s'-]/g, ' ').split(/\s+/)
      .filter((t) => t.length > 1 && !NOT_A_NAME.has(t));
    // "Paul Lee & Jihang Sun" is two people in one field, and treating it as
    // one put a couple's joint name against a single address. It is held as an
    // entity: it is shown, but it is never offered as the person an address
    // belongs to.
    const isCouple = /\s&\s|\sand\s/i.test(raw);
    const key = tokens.slice().sort().join(' ');
    // The same person reached by two sources is one row, with both labels.
    if (key && seen.has(key)) {
      const hit = roster.find((r) => r.key === key);
      if (hit && !hit.labels.includes(label)) hit.labels.push(label);
      return;
    }
    const entity = !!isEntity || isCouple || tokens.length === 0;

    // One person recorded two ways. PropStream's Owner 1 gives "Sravan
    // Veerapanane" and the deed gives "Veerapanane Sravan Kumar": the same
    // man, and counting him twice made his own surname look shared, which the
    // matcher reads as "cannot tell these two apart". Where one name's words
    // are wholly contained in another's, they are one person, under the fuller
    // name. Entities are left out of this: "Lee" the trust is not Jason Lee.
    if (!entity && tokens.length) {
      const mine = new Set(tokens);
      for (const r of roster) {
        if (r.is_entity || !r.tokens.length) continue;
        const theirs = new Set(r.tokens);
        const subset = [...mine].every((t) => theirs.has(t));
        const superset = [...theirs].every((t) => mine.has(t));
        if (!subset && !superset) continue;
        if (!r.labels.includes(label)) r.labels.push(label);
        if (superset && !subset) {
          r.key = key; r.name = titleCase(raw); r.as_given = raw; r.tokens = tokens;
        }
        return;
      }
    }

    if (key) seen.add(key);
    roster.push({ key, labels: [label], name: titleCase(raw), as_given: raw,
      tokens, is_entity: entity });
  };

  for (const n of titleNames) addPerson('Name on title', n, true);

  const ps = propstream;
  if (ps) {
    const o1 = [ps.owner_1_first, ps.owner_1_last].filter(Boolean).join(' ');
    const o2 = [ps.owner_2_first, ps.owner_2_last].filter(Boolean).join(' ');
    // A first name means PropStream resolved a person. Without one, the field
    // is almost always the trust, cut to 30 characters mid-word, so it is kept
    // exactly as recorded and never split into people: there is no way to do
    // that without inventing somebody.
    if (o1) addPerson(ps.owner_1_first ? 'Owner 1' : 'Owner 1 as recorded', o1, !ps.owner_1_first);
    if (o2) addPerson(ps.owner_2_first ? 'Owner 2' : 'Owner 2 as recorded', o2, !ps.owner_2_first);
    (ps.last_sale_buyers || []).forEach((b, i) => addPerson('Buyer ' + (i + 1), b));
    (ps.prior_sale_buyers || []).forEach((b, i) => addPerson('Earlier buyer ' + (i + 1), b));
    if (ps.care_of_name) addPerson('Mail addressed to', ps.care_of_name);
  }

  for (const c of skipTrace) {
    addPerson('Skip trace', [c.first_name, c.last_name].filter(Boolean).join(' '));
  }

  return roster;
}

// Which person an address looks like it belongs to. A LIKELY match, not proof:
// it reports only that the part before the @ carries that person's name.
export function makeMatcher(roster) {
  // How many people carry each name. A surname shared by a couple cannot tell
  // them apart, so a name that belongs to one person only is worth far more.
  const sharedBy = new Map();
  for (const r of roster) {
    if (r.is_entity) continue;
    for (const t of new Set(r.tokens)) sharedBy.set(t, (sharedBy.get(t) || 0) + 1);
  }

  return function matchPerson(email) {
    const local = (email || '').split('@')[0].toLowerCase().replace(/[^a-z]/g, '');
    if (local.length < 3) return null;
    let best = null;

    for (const r of roster) {
      // A trust carries the names of the people inside it, so it matched every
      // address at the house and beat the person it belonged to. The question
      // is which PERSON an address belongs to, and a trust is not one.
      if (r.is_entity) continue;

      const hits = [];
      let score = 0;
      for (const t of new Set(r.tokens)) {
        let on = null, whole = false;
        if (t.length >= 4 && local.includes(t)) { on = t; whole = true; }
        else if (t.length > 5) {
          // A surname cut short, as addresses often do: veerapan88 for
          // Veerapanane. Five characters at least, so a short prefix cannot
          // tie an address to the wrong family.
          for (let k = t.length - 1; k >= 5; k--) {
            if (local.includes(t.slice(0, k))) { on = t.slice(0, k); break; }
          }
        }
        if (!on) continue;
        hits.push({ t, on, whole });
        score += (whole ? 40 : 25) + on.length + (sharedBy.get(t) > 1 ? 0 : 35);
      }
      // A given name shortened to four letters, but only for somebody the
      // address already names another way. brad.tvedt@ belongs to Bradley
      // Tvedt, a buyer on 4918 Concannon Ct, but "bradley" is not in
      // "bradtvedt", so the only thing that matched was the surname his wife
      // shares -- and the address was read as Kristen's. Four letters is too
      // little to go on alone; alongside the surname it is enough.
      if (hits.length) {
        const already = new Set(hits.map((x) => x.t));
        for (const t of new Set(r.tokens)) {
          if (already.has(t)) continue;
          // A short given name, where the address begins with it. "hui" is
          // three letters, so hui_seacat@ matched only the surname she shares
          // with Andrew and was read as his. At the front of the address, with
          // the surname behind it, it is her name.
          if (t.length === 3 && local.startsWith(t)) {
            hits.push({ t, on: t, whole: true });
            score += 40 + 3 + (sharedBy.get(t) > 1 ? 0 : 35);
            continue;
          }
          if (t.length < 5) continue;
          const pre = t.slice(0, 4);
          if (local.includes(pre)) {
            hits.push({ t, on: pre, whole: false });
            score += 25 + 4 + (sharedBy.get(t) > 1 ? 0 : 35);
          }
        }
      }

      // Two of a person's names in one address is near certain, and it is what
      // separates irina.masarsky from her husband: they share the surname, she
      // alone has the first name.
      if (hits.length > 1) score += (hits.length - 1) * 60;

      // A short surname at the very end of the address, when nothing else
      // matched: cpapatricklau@ on 12791 Briarcrest Pl, whose owners are Sai
      // Lau and Man Ling. Three letters is too little to go looking for
      // anywhere in an address -- "cho" sits inside dozens of ordinary words --
      // but at the end it is where people put their surname.
      //
      // Marked weak, because this is thinner evidence than the rest. On that
      // home "patrick" matches nobody and "cpa" suggests it may be the
      // family's accountant rather than the family. The screen shows it as a
      // possibility; the RealScout upload refuses a weak match outright, the
      // same as a pairing by position.
      if (!hits.length) {
        for (const t of new Set(r.tokens)) {
          if (t.length === 3 && local.endsWith(t)) {
            hits.push({ t, on: t, whole: false, suffix: true });
            score = 20 + (sharedBy.get(t) > 1 ? 0 : 5);
            break;
          }
        }
      }

      // An initial and a surname, when nothing stronger was found.
      if (!hits.length) {
        for (const x of r.tokens) {
          for (const y of r.tokens) {
            if (x === y) continue;
            for (let k = y.length; k >= 5; k--) {
              const pat = x[0] + y.slice(0, k);
              if (local.startsWith(pat)) {
                hits.push({ t: y, on: pat, whole: false, initial: x[0] });
                score = 30 + k;
                break;
              }
            }
            if (hits.length) break;
          }
          if (hits.length) break;
        }
      }

      if (hits.length && (!best || score > best.score)) best = { r, score, hits };
    }

    if (!best) return null;
    const h = best.hits;
    const why = h.length > 1
      ? 'the address carries ' + h.map((x) => '"' + x.on + '"').join(' and ')
      : h[0].initial
        ? 'it starts with ' + h[0].initial.toUpperCase() + ' and "' + h[0].on + '"'
        : h[0].whole
          ? 'the name "' + h[0].on + '" is in the address'
          : 'the address carries "' + h[0].on + '", the start of "' + h[0].t + '"';
    // A surname two people at the home share, and nothing else, cannot say
    // which of them an address belongs to. julia_seacat@ was read as Andrew
    // Seacat because Andrew and Hui Seacat both answer to "seacat" and Andrew
    // came first; kikikuberra@ was read as John Kuberra beside Susan. Neither
    // is knowable from the address, so both are marked weak and the upload
    // refuses them.
    const onlySharedSurname = h.length === 1 && sharedBy.get(h[0].t) > 1;
    return { name: best.r.name, labels: best.r.labels,
      matched_on: h.map((x) => x.on).join(' + '),
      weak: h.length === 1 && (!!h[0].suffix || onlySharedSurname), why };
  };
}

// Sez's rule: where the name says nothing, pair Email 1 with person 1, Email 2
// with person 2, and leave the rest of both lists standing.
//
// A guess, and a weaker one than a name match, so it never overrides a name
// and never takes a person another address already matched by name. The order
// it trusts is PropStream's own numbering, which puts Owner 1 and Email 1
// first -- but nothing in the export says the two lists are in the same order.
// That is why the screen shows it in lighter type and the upload list refuses
// it outright.
// Labels that describe who is at the home NOW. An earlier buyer sold up and
// left, so pairing an address to one of them names a different family
// altogether -- pslee1@ landed on the previous owner of 12947 Flintwood Way
// before this was restricted.
const CURRENT = /^(Owner [12]|Buyer \d+|Mail addressed to|Skip trace)$/;

export function pairByOrder(emailsInOrder, roster) {
  const people = roster.filter((r) => !r.is_entity && r.labels.some((l) => CURRENT.test(l)));
  const takenByName = new Set(emailsInOrder
    .filter((c) => c.person && c.person.basis === 'name').map((c) => c.person.name));
  let nth = 0;
  for (let i = 0; i < emailsInOrder.length; i++) {
    const c = emailsInOrder[i];
    if (c.person) continue;
    while (nth < people.length && takenByName.has(people[nth].name)) nth += 1;
    if (nth >= people.length) break;
    const r = people[nth];
    nth += 1;
    c.person = { name: r.name, labels: r.labels, matched_on: null, basis: 'order',
      why: 'nothing in the address matches a name, so it is paired by position: '
        + 'this is email ' + (i + 1) + ' and they are person ' + nth + ' on the home' };
  }
  return emailsInOrder;
}
