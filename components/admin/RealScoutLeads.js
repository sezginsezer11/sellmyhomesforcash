'use client';

import { useState, useEffect, useCallback } from 'react';

// ===== RealScout contacts, as a list that can be matched to parcels =====
//
// The standalone /admin/realscout page keeps its own map, its sync and its
// geocode backfill. This is the smaller thing the Main Database wants: who the
// contact is, and which parcel they turn out to be, with a filter for matched
// or not matched.
//
// It reads the already-synced copy in Supabase (?action=synced), so it shows
// whatever the last sync brought in. Syncing itself stays on the RealScout
// page, where the progress and the cursor live.

const fmtNum = (n) => (n == null ? '—' : Number(n).toLocaleString());
const fmtDate = (v) => (v ? new Date(v).toLocaleDateString() : '—');
const fmtPhone = (v) => {
  const d = (v || '').replace(/\D/g, '');
  if (d.length === 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  if (d.length === 11 && d[0] === '1') return `(${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}`;
  return v || '—';
};
const TYPE_LABEL = { SELLER: 'Seller', BUYER: 'Buyer', BUYER_SELLER: 'Buyer & Seller', OTHER: 'Other' };
// RealScout prefixes its own behaviour tags with "RealScout ", which is noise
// once they are all in one column.
const tagLabel = (t) => t.replace(/^RealScout /, '');
const SHOWN_TAGS = 2;

export function RealScoutLeads({ token }) {
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [zip, setZip] = useState('');
  const [contactType, setContactType] = useState('');
  const [match, setMatch] = useState('');
  const [sort, setSort] = useState('last_active_at');

  const [contacts, setContacts] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [matching, setMatching] = useState(false);
  const [matchSummary, setMatchSummary] = useState(null);

  const run = useCallback(async (f) => {
    setLoading(true); setError('');
    const p = new URLSearchParams({ action: 'synced', sort: f.sort });
    if (f.name) p.set('name', f.name);
    if (f.address) p.set('address', f.address);
    if (f.zip) p.set('zip', f.zip);
    if (f.contactType) p.set('contact_type', f.contactType);
    if (f.match) p.set('match', f.match);
    try {
      const res = await fetch('/api/realscout?' + p.toString(), { headers: { Authorization: 'Bearer ' + token() } });
      const j = await res.json();
      if (!j.ok) {
        setError(j.error === 'table_missing'
          ? 'The RealScout contacts table is not there yet. Run add_realscout_contacts.sql, then sync on the RealScout page.'
          : (typeof j.error === 'string' ? j.error : 'Could not load contacts.'));
        setContacts([]); setTotal(0);
      } else { setContacts(j.contacts || []); setTotal(j.total || 0); }
    } catch { setError('Could not load contacts.'); }
    setLoading(false);
  }, [token]);

  useEffect(() => { run({ name: '', address: '', zip: '', contactType: '', match: '', sort: 'last_active_at' }); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const search = (e) => { e?.preventDefault(); run({ name, address, zip, contactType, match, sort }); };
  const reset = () => {
    setName(''); setAddress(''); setZip(''); setContactType(''); setMatch(''); setSort('last_active_at');
    run({ name: '', address: '', zip: '', contactType: '', match: '', sort: 'last_active_at' });
  };

  // Recomputes which parcel each contact belongs to. Matching by email needs
  // owner contacts on file; matching by address does not.
  const runMatch = async () => {
    setMatching(true); setMatchSummary(null);
    try {
      const res = await fetch('/api/lead-match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ source: 'realscout' }),
      });
      const j = await res.json();
      if (j.ok) { setMatchSummary(j.summary); run({ name, address, zip, contactType, match, sort }); }
      else setError(j.error || 'Matching failed.');
    } catch { setError('Matching failed.'); }
    setMatching(false);
  };

  return (
    <>
      <form className="rs-filters" onSubmit={search}>
        <input className="rs-in rs-wide" placeholder="Name or email…" value={name} onChange={(e) => setName(e.target.value)} />
        <input className="rs-in rs-wide" placeholder="Street or city…" value={address} onChange={(e) => setAddress(e.target.value)} />
        <input className="rs-in rs-narrow" placeholder="Zip(s)" value={zip} onChange={(e) => setZip(e.target.value)} />
        <select className="rs-in" value={contactType} onChange={(e) => setContactType(e.target.value)}>
          <option value="">Any type</option>
          <option value="BUYER">Buyer</option>
          <option value="SELLER">Seller</option>
          <option value="BUYER_SELLER">Buyer &amp; seller</option>
          <option value="OTHER">Other</option>
        </select>
        <select className="rs-in" value={match} onChange={(e) => setMatch(e.target.value)}
          title="Whether this contact has been matched to a parcel in the Main Database, by address or by email">
          <option value="">Main Database: any</option>
          <option value="yes">Matched to a parcel</option>
          <option value="no">Not matched</option>
        </select>
        <select className="rs-in" value={sort} onChange={(e) => setSort(e.target.value)}>
          <option value="last_active_at">Most recently active</option>
          <option value="scout_score">Highest Scout Score</option>
          <option value="rs_created_at">Newest</option>
        </select>
        <button className="rs-btn" type="submit">Search</button>
        <button className="rs-btn rs-ghost" type="button" onClick={reset}>Reset</button>
        <button className="rs-btn rs-ghost" type="button" onClick={runMatch} disabled={matching}
          title="Recompute which parcel each contact belongs to, by street address and by owner email">
          {matching ? 'Matching…' : 'Match to Main Database'}
        </button>
      </form>

      {matchSummary && (
        <div className="rs-matchnote">
          Matched <b>{fmtNum(matchSummary.matched_leads)}</b> of {fmtNum(matchSummary.leads)} contacts to{' '}
          <b>{fmtNum(matchSummary.parcels)}</b> parcels — {fmtNum(matchSummary.address_matches)} by address,{' '}
          {fmtNum(matchSummary.email_matches)} by owner email.
          {(matchSummary.notes || []).map((n, i) => <span className="rs-matchwarn" key={i}>{n}</span>)}
        </div>
      )}

      <div className="rs-stats">
        <span>Showing <b>{fmtNum(contacts.length)}</b></span>
        <span>Contacts on file <b>{fmtNum(total)}</b></span>
      </div>

      {error && <p className="rs-warn">{error}</p>}
      {loading ? <p className="rs-dim">Loading…</p> : contacts.length === 0 ? (
        <p className="rs-dim">No contacts match.</p>
      ) : (
        <div className="rs-tablewrap">
          <table className="rs-table">
            <thead>
              <tr>
                <th>Name</th><th>Phone</th><th>Email</th><th>Address</th><th>City</th><th>Zip</th>
                <th>Type</th><th className="rs-r">Score</th><th>Last active</th><th>Main Database</th><th>Tags</th>
              </tr>
            </thead>
            <tbody>
              {contacts.map((c) => (
                <tr key={c.id}>
                  <td className="rs-name">{[c.first_name, c.last_name].filter(Boolean).join(' ') || '—'}</td>
                  <td>{c.primary_mobile_phone ? <a href={'tel:' + c.primary_mobile_phone}>{fmtPhone(c.primary_mobile_phone)}</a> : '—'}</td>
                  <td className="rs-email">{c.email ? <a href={'mailto:' + c.email}>{c.email}</a> : '—'}</td>
                  <td className="rs-addr">{c.street || '—'}</td>
                  <td>{c.city || '—'}</td>
                  <td>{c.zipcode || '—'}</td>
                  <td>{TYPE_LABEL[c.contact_type] || c.contact_type || '—'}</td>
                  <td className="rs-r">{c.scout_score ?? '—'}</td>
                  <td>{fmtDate(c.last_active_at)}</td>
                  <td className="rs-match">
                    {(c.matches || []).length === 0 ? <span className="rs-dim">—</span> : (
                      (c.matches || []).map((m) => (
                        <a className={'rs-matchpill ' + m.method} key={m.method + m.apn}
                           href={'/admin/farm?q=' + m.apn}
                           title={m.method === 'address' ? 'Their own address is this parcel: ' + m.matched_on
                                                         : 'This email is on an owner of this parcel: ' + m.matched_on}>
                          {m.apn}
                        </a>
                      ))
                    )}
                  </td>
                  <td className="rs-tags">
                    {(c.tags || []).slice(0, SHOWN_TAGS).map((t) => <span className="rs-tag" key={t}>{tagLabel(t)}</span>)}
                    {(c.tags || []).length > SHOWN_TAGS && (
                      <span className="rs-tagmore" title={(c.tags || []).map(tagLabel).join(', ')}>+{c.tags.length - SHOWN_TAGS}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <style>{css}</style>
    </>
  );
}

const css = `
  .rs-filters { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; background: #f7f9fa; border: 1px solid #e3e9ec; border-radius: 10px; padding: 12px; margin-bottom: 14px; }
  .rs-in { font-size: 13.5px; padding: 6px 9px; border: 1px solid #cfd8dd; border-radius: 7px; background: #fff; color: #1a2630; }
  .rs-wide { min-width: 200px; flex: 1 1 200px; max-width: 300px; }
  .rs-narrow { width: 92px; }
  .rs-btn { font-size: 13.5px; padding: 7px 16px; border-radius: 7px; border: 1px solid #1c5b34; background: #1c5b34; color: #fff; cursor: pointer; }
  .rs-btn.rs-ghost { background: #fff; color: #35454d; border-color: #cfd8dd; }
  .rs-stats { display: flex; gap: 18px; flex-wrap: wrap; font-size: 13.5px; color: #46535a; margin-bottom: 12px; }
  .rs-stats b { color: #1a2630; font-size: 15px; }
  .rs-dim { color: #6a7a82; font-size: 14px; }
  .rs-warn { background: #fbf6e9; border: 1px solid #e0cf8f; border-radius: 8px; padding: 10px 14px; font-size: 13.5px; color: #6a5a20; }
  .rs-tablewrap { overflow-x: auto; border: 1px solid #e3e9ec; border-radius: 10px; }
  .rs-table { border-collapse: collapse; width: 100%; font-size: 13.5px; }
  .rs-table th, .rs-table td { padding: 8px 10px; border-bottom: 1px solid #eef2f4; text-align: left; white-space: nowrap; }
  .rs-table th { background: #f7f9fa; font-size: 12.5px; color: #5a6a72; font-weight: 600; }
  .rs-table tr:last-child td { border-bottom: none; }
  .rs-table a { color: #296190; text-decoration: none; }
  .rs-table a:hover { text-decoration: underline; }
  .rs-r { text-align: right; }
  .rs-name { font-weight: 600; }
  .rs-addr, .rs-email { max-width: 240px; overflow: hidden; text-overflow: ellipsis; }
  .rs-tags { white-space: normal; max-width: 220px; }
  .rs-tag { display: inline-block; background: #eef2f4; color: #4a5a63; border-radius: 10px; padding: 1px 8px; font-size: 11.5px; margin: 1px 3px 1px 0; }
  .rs-tagmore { font-size: 11.5px; color: #8a979d; }
  .rs-match { white-space: normal; max-width: 180px; }
  .rs-matchpill { display: inline-block; border-radius: 10px; padding: 1px 8px; font-size: 11.5px; margin: 1px 3px 1px 0; text-decoration: none; }
  .rs-matchpill.address { background: #e4efe7; color: #1c5b34; }
  .rs-matchpill.email { background: #e6edf2; color: #2a5878; }
  .rs-matchnote { background: #f1f7f3; border: 1px solid #cfe2d6; border-radius: 8px; padding: 9px 13px; font-size: 13.5px; color: #24503a; margin-bottom: 12px; }
  .rs-matchwarn { display: block; margin-top: 5px; color: #6a5a20; font-size: 13px; }
`;
