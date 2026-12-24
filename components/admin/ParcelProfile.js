'use client';

import { useState, useEffect } from 'react';
import {
  fmtDate, fmtMoney, fmtNum, fmtApn, STATUS_LABEL, EMAIL_LABELS, EMAIL_SHORT,
} from '../../lib/admin-format';

// The home profile, and the pieces it is built from.
//
// This was part of app/admin/farm/page.js until the Map view needed it: Sez
// asked for a pin's profile to open over the map rather than sending him to
// the Parcels page to find the same home again. Both screens mount the same
// components now, so a fact cannot read one way on one and another way on the
// other, and a fix lands on both at once.
//
// The styles travel with the components, as RealGeeksLeads does it. Both
// screens render <ParcelProfileStyle /> -- the Parcels page because it is where
// these rules came from, the Map view because it had none of them.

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
export function ParcelDetailRow({ token, row, colSpan }) {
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

export function ParcelDetail({ token, row, onClose, onStep, position }) {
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

              <h5 className="f-histhead">
                History
                {data?.history?.length ? <span className="f-count">{data.history.length}</span> : null}
              </h5>
              <ParcelHistory history={data?.history} loading={loading} />
              <ParcelRealScout rs={data?.realscout} loading={loading} />
              <ParcelMailers mailers={data?.mailers} loading={loading} />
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

// What the MLS has watched happen to this home: date, event, price, and the
// price per square foot under it. Newest first.
// Every mailer this home has had, newest first. A touch is a mailer that went
// out: a row that failed is shown but not counted, because it reached nobody.
function ParcelMailers({ mailers, loading }) {
  if (loading) return null;
  const rows = mailers || [];
  const sent = rows.filter((m) => m.status === 'sent');
  return (
    <div className="f-rsbox">
      <h5 className="f-rshead">
        Mailers{' '}
        <span className="f-count">{sent.length}</span>
      </h5>
      {rows.length === 0 ? (
        <p className="f-rsnote">Never mailed. 569 homes of the farm have been.</p>
      ) : (
        <>
          <table className="f-rstable f-mailtable">
            <tbody>
              {rows.map((m, i) => (
                <tr key={m.campaign_id + ':' + i}>
                  <th scope="row">
                    {m.name}
                    {m.status !== 'sent' && <span className="f-mailfail"> not sent</span>}
                  </th>
                  <td>{m.sent_on || 'no date'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="f-rsnote">
            Dates come from the mailer, not from this home&apos;s row, and they are approximate
            &mdash; taken from print-shop emails and invoices. They can be corrected on the{' '}
            <a href="/admin/mailers">Mailers</a> screen.
          </p>
        </>
      )}
    </div>
  );
}

// What RealScout has seen this home's contacts do. Absent is not nought: a home
// with no RealScout contact shows nothing here at all, while a contact who has
// opened nothing shows a real 0.
function ParcelRealScout({ rs, loading }) {
  if (loading || !rs) return null;
  const visits = rs.visits || [];
  const since = (days) => {
    const cut = Date.now() - days * 86400000;
    return visits.filter((d) => Date.parse(d + 'T00:00:00Z') >= cut).length;
  };
  const fmt = (d) => {
    const t = Date.parse(d + 'T00:00:00Z');
    return Number.isNaN(t) ? d : new Date(t).toLocaleDateString('en-US',
      { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  };
  return (
    <div className="f-rsbox">
      <h5 className="f-rshead">RealScout</h5>
      {rs.score != null && (
        <p className="f-rsscore">Score <b>{rs.score}</b> <span>of 80, RealScout&apos;s own</span></p>
      )}
      {(rs.opens || rs.clicks) && (
        <table className="f-rstable">
          <thead><tr><th /><th>30d</th><th>60d</th><th>90d</th></tr></thead>
          <tbody>
            {rs.opens && (
              <tr><th scope="row">Alert opens</th>
                <td>{rs.opens[30]}</td><td>{rs.opens[60]}</td><td>{rs.opens[90]}</td></tr>
            )}
            {rs.clicks && (
              <tr><th scope="row">Alert clicks</th>
                <td>{rs.clicks[30]}</td><td>{rs.clicks[60]}</td><td>{rs.clicks[90]}</td></tr>
            )}
            <tr><th scope="row">Visits</th>
              <td>{since(30)}</td><td>{since(60)}</td><td>{since(90)}</td></tr>
          </tbody>
        </table>
      )}
      {visits.length > 0 && (
        <p className="f-rsvisits">
          <b>{visits.length}</b> visit{visits.length === 1 ? '' : 's'} on record,
          {' '}latest {fmt(visits[0])}
          {visits.length > 1 && <> &middot; first {fmt(visits[visits.length - 1])}</>}
        </p>
      )}
      <p className="f-rsnote">
        Opens and clicks are RealScout&apos;s own totals over those windows, with no date behind
        them, so they cannot be counted over any other length. Visits are listing and
        home-value-report views, each dated, going back to 16 December 2025.
      </p>
    </div>
  );
}

function ParcelHistory({ history, loading }) {
  if (loading) return <p className="f-dim">Reading the history…</p>;
  const events = history || [];
  if (!events.length) {
    return (
      <p className="f-dim">
        No listing history. The MLS has never listed this home, so there is nothing to show --
        it is not that the home has never changed hands.
      </p>
    );
  }
  const money = (v) => (v == null ? '—' : '$' + Math.round(v).toLocaleString());
  const perSqft = (p, sqft) => (p == null || !sqft ? null
    : '$' + Math.round(p / sqft).toLocaleString() + '/sqft');
  return (
    <>
      <table className="f-hist">
        <thead>
          <tr><th>Date</th><th>Event</th><th className="f-histright">Price</th></tr>
        </thead>
        <tbody>
          {events.map((e, i) => (
            <tr key={(e.mls || '') + e.date + e.event + i}>
              <td className="f-mono">{e.date}</td>
              {/* Slugged, not just lowercased. "Listed for rent" would otherwise
                  build the class "f-hist-listed for rent" -- three classes, none
                  of them real, and no colour on the tag. Every event until now
                  was one word, so lowercasing was enough. */}
              <td><span className={'f-histtag f-hist-' + e.event.toLowerCase().replace(/[^a-z]+/g, '-')}>
                {e.event}
              </span></td>
              <td className="f-histright">
                <span className="f-mono">{money(e.price)}</span>
                {perSqft(e.price, e.sqft) && (
                  <span className="f-histsqft f-mono">{perSqft(e.price, e.sqft)}</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="f-histnote">
        A listing shows twice where it was listed and then sold or expired, because those are two
        things that happened. A line marked <em>public record</em> comes from the county recorder
        rather than the MLS.
        {events.some((e) => e.rental) ? ' A rent is per month, not a sale price.' : ''}
      </p>
    </>
  );
}

// The profile's own styles. Rendered by every screen that opens a profile.
export function ParcelProfileStyle() {
  return <style>{profileCss}</style>;
}

const profileCss = `
/* Rentals. Their own colour, because a rent read as a sale price is the one
   mistake this table must not invite -- a let at 6,500 a month sitting in the
   same green as a 4m sale. Nothing carries these classes until a home has a
   rental event; there are none today. */
.f-hist-rented { background: #e7f0fa; color: #26527d; }
.f-hist-listed-for-rent { background: #eef3f6; color: #4a5c66; }
.f-hist-off-the-rental-market { background: #f2f0ee; color: #6b5e52; }

  /* ---- listing history ---- */
  .f-mailtable tbody th { font-weight: 500; }
  .f-mailtable tbody td { color: #6a7a82; white-space: nowrap; }
  .f-mailfail { color: #8a2020; font-size: 11.5px; }
  .f-rsbox { margin-top: 14px; padding-top: 12px; border-top: 1px solid #e6eaec; }
  .f-rshead { margin: 0 0 6px; font-size: 13px; font-weight: 700; color: #2e3b42; }
  .f-rsscore { margin: 0 0 8px; font-size: 13px; color: #2e3b42; }
  .f-rsscore span { color: #7d8b92; font-size: 12px; }
  .f-rstable { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  .f-rstable th, .f-rstable td { padding: 4px 6px; text-align: right; }
  .f-rstable thead th { color: #7d8b92; font-weight: 600; font-size: 11.5px; }
  .f-rstable tbody th { text-align: left; font-weight: 500; color: #42535c; }
  .f-rstable tbody tr + tr th, .f-rstable tbody tr + tr td { border-top: 1px solid #eef1f3; }
  .f-rsvisits { margin: 8px 0 0; font-size: 12.5px; color: #42535c; }
  .f-rsnote { margin: 6px 0 0; font-size: 11.5px; line-height: 1.45; color: #7d8b92; }
  .f-histhead { margin: 16px 0 6px; font-size: 11px; text-transform: uppercase;
    letter-spacing: .05em; color: #5a6672; font-weight: 700;
    display: flex; align-items: center; gap: 6px; }
  .f-hist { width: 100%; border-collapse: collapse; font-size: 13px; }
  .f-hist th { text-align: left; font-size: 10px; text-transform: uppercase;
    letter-spacing: .05em; color: #8a949c; font-weight: 600; padding: 0 0 5px;
    border-bottom: 1px solid #e4e9ee; }
  .f-hist td { padding: 7px 0; border-bottom: 1px solid #f0f3f6; vertical-align: top; }
  .f-hist tr:last-child td { border-bottom: none; }
  .f-histright { text-align: right; }
  /* The price and its per-sqft sit in one cell, the second under the first, so
     the two numbers for one event never read as two events. */
  .f-histright span { display: block; }
  .f-histsqft { font-size: 11px; color: #8a949c; margin-top: 1px; }
  .f-histtag { display: inline-block; padding: 1px 7px; border-radius: 999px;
    font-size: 11px; font-weight: 600; }
  .f-hist-sold { background: #e4f3e9; color: #1c5b34; }
  .f-hist-listed { background: #e8eff7; color: #27486b; }
  .f-hist-expired, .f-hist-canceled, .f-hist-withdrawn { background: #f2f0ea; color: #6b5f3e; }
  .f-histnote { font-size: 11px; color: #9aa4ab; line-height: 1.45; margin: 8px 0 0; }

  .f-mono { font-variant-numeric: tabular-nums; }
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

  .f-pill { font-size: 11.5px; font-weight: 600; border-radius: 999px; padding: 2px 9px; white-space: nowrap; }
  .f-pill.f-farm { background: #e6f1e8; color: #2d5a36; }
  .f-pill.f-both { background: #eaf2fa; color: #23557f; }
  .f-pill.f-mls  { background: #f1f3f4; color: #67737a; }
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
`;
