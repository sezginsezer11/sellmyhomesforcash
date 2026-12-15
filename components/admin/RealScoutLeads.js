'use client';

import { Fragment, useState, useEffect, useCallback, useMemo } from 'react';
// The same six columns the Main Database writes, so one mail drop can be built
// out of parcels and contacts together without reconciling two shapes.
import { mailingCsv, isMailable } from '../../lib/mailing-csv';
// The same three states the RealScout page offers, from one copy.
import { NURTURE_OPTIONS, NURTURE_DEFAULT, nurtureOf, nurtureCounts,
  realscoutMailingRow, hasMailingAddress,
  ACTIVE_WINDOWS, activeWithin, metricLabel, passesMetrics, anyMetricMinimum,
  metricWindows, metricsInWindow, windowLabel } from '../../lib/realscout-contacts';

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
  const [open, setOpen] = useState(null);                  // id of the row opened in place
  // Opens on the ones actually being nurtured, as the RealScout page does.
  const [nurture, setNurture] = useState(() => new Set(NURTURE_DEFAULT));
  // The filter RealScout cannot offer, as on the RealScout page.
  const [mailableOnly, setMailableOnly] = useState(false);
  const [activeWindow, setActiveWindow] = useState('');
  const [mins, setMins] = useState({});
  const [picked, setPicked] = useState(() => new Set());   // ids ticked for export
  const [exportNote, setExportNote] = useState('');

  const run = useCallback(async (f) => {
    // A new search is a new list, so the ticks from the last one go with it.
    setLoading(true); setError(''); setOpen(null); setPicked(new Set()); setExportNote('');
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
  // ---- nurture state ----
  //
  // Counted off everything that came back, so a pill says how many it would
  // add whether or not it is on. No pill on means every status rather than
  // none: turning the last one off widens the list instead of emptying it.
  const counts = useMemo(() => nurtureCounts(contacts), [contacts]);
  const byNurture = useMemo(
    () => (nurture.size ? contacts.filter((c) => nurture.has(nurtureOf(c))) : contacts),
    [contacts, nurture],
  );
  const visible = useMemo(() => {
    let out = mailableOnly ? byNurture.filter(hasMailingAddress) : byNurture;
    if (activeWindow) out = out.filter((c) => activeWithin(c, activeWindow));
    if (anyMetricMinimum(mins)) out = out.filter((c) => passesMetrics(c, mins));
    return out;
  }, [byNurture, mailableOnly, activeWindow, mins]);
  // Which time frames there are counts for, and which counts within the one
  // being looked at. Both read off the data, so a window that arrives in an
  // import shows up on its own.
  const windows = useMemo(() => metricWindows(contacts), [contacts]);
  const [countWindow, setCountWindow] = useState('');
  const window_ = countWindow && windows.includes(countWindow) ? countWindow : (windows[0] || '');
  const metrics = useMemo(() => metricsInWindow(contacts, window_), [contacts, window_]);
  const mailableCount = useMemo(() => byNurture.filter(hasMailingAddress).length, [byNurture]);
  const toggleMailable = () => { setMailableOnly((v) => !v); setPicked(new Set()); };
  const pickWindow = (v) => { setActiveWindow(v); setPicked(new Set()); };
  const setMin = (key, v) => { setMins((m) => ({ ...m, [key]: v })); setPicked(new Set()); };
  const pickCountWindow = (v) => { setCountWindow(v); setMins({}); setPicked(new Set()); };
  const clearActivity = () => { setActiveWindow(''); setMins({}); setPicked(new Set()); };
  const toggleNurture = (v) => {
    setNurture((prev) => {
      const next = new Set(prev);
      if (next.has(v)) next.delete(v); else next.add(v);
      return next;
    });
    setPicked(new Set());   // a different slice: the ticks no longer describe anything
  };

  // ---- the ticked contacts ----
  const toggleOne = (id) => setPicked((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const allPicked = visible.length > 0 && visible.every((c) => picked.has(c.id));
  const toggleAll = () => setPicked(allPicked ? new Set() : new Set(visible.map((c) => c.id)));
  const clearPicked = () => setPicked(new Set());
  // What an export writes: the ticked ones if any are ticked, otherwise
  // everything the filters matched.
  const exportSet = () => (picked.size ? visible.filter((c) => picked.has(c.id)) : visible);

  const download = (text, name) => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = name; a.click();
    URL.revokeObjectURL(url);
  };
  const stamp = () => new Date().toISOString().slice(0, 10);

  const exportMailing = () => {
    const set = exportSet();
    const rows = set.map(realscoutMailingRow).filter(isMailable);
    download(mailingCsv(rows), `realscout-mailing-${stamp()}.csv`);
    // A line with an address but no name still mails -- the mail house prints
    // it to the occupant -- but it is not something to find out about later.
    const nameless = rows.filter((r) => !r.Name).length;
    setExportNote(`${fmtNum(rows.length)} mailable address${rows.length === 1 ? '' : 'es'} of ${fmtNum(set.length)} contact${set.length === 1 ? '' : 's'}`
      + (nameless ? ` — ${fmtNum(nameless)} of them with no name on file.` : '.'));
  };

  const exportFull = () => {
    const cols = ['first_name', 'last_name', 'email', 'primary_mobile_phone', 'street', 'city', 'state',
      'zipcode', 'contact_type', 'lead_source', 'scout_score', 'on_realgeeks', 'tags',
      'last_active_at', 'rs_created_at', 'realscout_url'];
    const esc = (v) => '"' + (v == null ? '' : String(Array.isArray(v) ? v.join('; ') : v).replace(/"/g, '""')) + '"';
    const set = exportSet();
    const body = [cols.join(',')].concat(set.map((c) => cols.map((k) => esc(c[k])).join(',')));
    download(body.join('\r\n') + '\r\n', `realscout-contacts-${stamp()}.csv`);
    setExportNote(`${fmtNum(set.length)} contact${set.length === 1 ? '' : 's'} exported.`);
  };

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

      <div className="rs-nurture">
        <span className="rs-nurturelabel">Nurture</span>
        {NURTURE_OPTIONS.map(([v, label, why]) => (
          <button key={v} type="button" title={why} aria-pressed={nurture.has(v)}
            className={'rs-chip' + (nurture.has(v) ? ' on' : '')}
            onClick={() => toggleNurture(v)}>
            {label}
            <span className="rs-chipcount">{fmtNum(counts[v] || 0)}</span>
          </button>
        ))}
        {nurture.size === 0 && <span className="rs-dim">every status</span>}

        <span className="rs-nurturedivider" />
        <span className="rs-nurturelabel">Mailer</span>
        <button type="button" aria-pressed={mailableOnly} onClick={toggleMailable}
          className={'rs-chip' + (mailableOnly ? ' on' : '')}
          title="Only the ones with a street address, city and ZIP — the ones a letter can actually reach. RealScout itself cannot filter on this.">
          Has a mailing address
          <span className="rs-chipcount">{fmtNum(mailableCount)}</span>
        </button>
      </div>

      <div className="rs-activity">
        <span className="rs-nurturelabel">Activity</span>
        <label className="rs-minilabel">
          Last active
          <select value={activeWindow} onChange={(e) => pickWindow(e.target.value)}>
            {ACTIVE_WINDOWS.map(([v, label]) => <option key={v || 'any'} value={v}>{label}</option>)}
          </select>
        </label>

        {windows.length > 0 && (
          <>
            <span className="rs-nurturedivider" />
            <label className="rs-minilabel" title="Which export these counts came from. RealScout scopes them with its own Activity Timeframe, so each upload covers one window.">
              Counts from
              <select value={window_} onChange={(e) => pickCountWindow(e.target.value)}>
                {windows.map((w) => <option key={w} value={w}>{windowLabel(w)}</option>)}
              </select>
            </label>
          </>
        )}

        {metrics.map((key) => (
          <label key={key} className="rs-minilabel" title={`At least this many ${metricLabel(key).toLowerCase()}`}>
            {metricLabel(key)} ≥
            <input type="number" min="0" step="1" placeholder="any" className="rs-min"
              value={mins[key] ?? ''} onChange={(e) => setMin(key, e.target.value)} />
          </label>
        ))}

        {(activeWindow || anyMetricMinimum(mins)) && (
          <button type="button" className="rs-textbtn" onClick={clearActivity}>Clear activity</button>
        )}
      </div>

      <div className="rs-stats">
        <span>Showing <b>{fmtNum(visible.length)}</b></span>
        <span>Contacts on file <b>{fmtNum(total)}</b></span>
        {picked.size > 0 && (
          <>
            <span className="rs-selcount">{fmtNum(picked.size)} selected</span>
            {picked.size < visible.length && (
              <button type="button" className="rs-textbtn" onClick={toggleAll}>
                Select all {fmtNum(visible.length)}
              </button>
            )}
            <button type="button" className="rs-textbtn" onClick={clearPicked}>Clear</button>
          </>
        )}
        <span className="rs-spacer" />
        {visible.length > 0 && (
          <>
            <button type="button" className="rs-btn rs-ghost" onClick={exportMailing}
              title="Name, Address1, Address2, city, state, zip — the shape a mail house merges against">
              {picked.size ? `Mailing list for ${fmtNum(picked.size)}` : 'Export mailing list'}
            </button>
            <button type="button" className="rs-btn rs-ghost" onClick={exportFull}
              title="Every column on screen, for a spreadsheet">
              {picked.size ? `Export ${fmtNum(picked.size)} selected` : 'Export all columns'}
            </button>
          </>
        )}
      </div>
      {exportNote && <p className="rs-exportnote">{exportNote}</p>}

      {error && <p className="rs-warn">{error}</p>}
      {loading ? <p className="rs-dim">Loading…</p> : visible.length === 0 ? (
        <p className="rs-dim">No contacts match.</p>
      ) : (
        <div className="rs-tablewrap">
          <table className="rs-table">
            <thead>
              <tr>
                <th className="rs-check">
                  <input type="checkbox" checked={allPicked} onChange={toggleAll}
                    ref={(el) => { if (el) el.indeterminate = !allPicked && picked.size > 0; }}
                    title={allPicked ? 'Unpick every contact' : 'Pick every contact that matched'} />
                </th>
                <th className="rs-expand" />
                <th>Name</th><th>Phone</th><th>Email</th><th>Address</th><th>City</th><th>Zip</th>
                <th>Type</th><th className="rs-r">Score</th><th>Last active</th><th>Main Database</th><th>Tags</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((c) => {
                const isOpen = open === c.id;
                return (
                <Fragment key={c.id}>
                <tr className={[isOpen ? 'rs-open' : null, picked.has(c.id) ? 'rs-picked' : null].filter(Boolean).join(' ') || undefined}>
                  <td className="rs-check">
                    <input type="checkbox" checked={picked.has(c.id)} onChange={() => toggleOne(c.id)}
                      title="Pick this contact for the export" />
                  </td>
                  <td className="rs-expand">
                    <button type="button" className="rs-expandbtn" onClick={() => setOpen(isOpen ? null : c.id)}
                      title={isOpen ? 'Hide the rest' : 'Show the rest of what RealScout holds on this contact'}>
                      {isOpen ? '−' : '+'}
                    </button>
                  </td>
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
                {isOpen && (
                  <tr className="rs-detailrow">
                    <td colSpan={13}>
                      <div className="rs-detail">
                        <div className="rs-detailcol">
                          <h4>Contact</h4>
                          <dl>
                            <dt>Email</dt><dd>{c.email || '—'}</dd>
                            <dt>Mobile</dt><dd>{c.primary_mobile_phone ? fmtPhone(c.primary_mobile_phone) : '—'}</dd>
                            <dt>Address</dt><dd>{[c.street, c.city, c.state, c.zipcode].filter(Boolean).join(', ') || '—'}</dd>
                            <dt>Type</dt><dd>{TYPE_LABEL[c.contact_type] || c.contact_type || '—'}</dd>
                            <dt>Source</dt><dd>{c.lead_source || '—'}</dd>
                            <dt>Also on Real Geeks</dt><dd>{c.on_realgeeks ? 'Yes' : 'No'}</dd>
                          </dl>
                        </div>
                        <div className="rs-detailcol">
                          <h4>Activity</h4>
                          <dl>
                            <dt>Scout Score</dt><dd>{c.scout_score ?? '—'}</dd>
                            <dt>Last active</dt><dd>{fmtDate(c.last_active_at)}</dd>
                            <dt>In RealScout since</dt><dd>{fmtDate(c.rs_created_at)}</dd>
                            <dt>Last synced</dt><dd>{fmtDate(c.synced_at)}</dd>
                          </dl>
                          {c.realscout_url && (
                            <p><a href={c.realscout_url} target="_blank" rel="noopener">Open in RealScout ↗</a></p>
                          )}
                        </div>
                        <div className="rs-detailcol rs-detailwide">
                          <h4>Main Database</h4>
                          {(c.matches || []).length === 0
                            ? <p className="rs-dim">No parcel matched. Matching by email needs owner contacts on file; matching by address does not.</p>
                            : (c.matches || []).map((m) => (
                                <p key={m.method + m.apn}>
                                  <a className={'rs-matchpill ' + m.method} href={'/admin/farm?q=' + m.apn}>{m.apn}</a>
                                  <span className="rs-dim"> by {m.method} — {m.matched_on}</span>
                                </p>
                              ))}
                          <h4>Tags</h4>
                          {(c.tags || []).length === 0 ? <p className="rs-dim">None.</p> : (
                            <p>{(c.tags || []).map((t) => <span className="rs-tag" key={t}>{tagLabel(t)}</span>)}</p>
                          )}
                        </div>
                      </div>
                    </td>
                  </tr>
                )}
                </Fragment>
                );
              })}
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
  .rs-spacer { flex: 1; }
  .rs-nurture { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 0 0 12px; }
  .rs-nurturelabel { font-size: 13px; font-weight: 600; color: #5a6a72; }
  .rs-nurturedivider { width: 1px; align-self: stretch; background: #e3e9ec; margin: 0 4px; }
  .rs-activity { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin: 0 0 14px; }
  .rs-minilabel { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; color: #5a6a72; }
  .rs-minilabel select { font-size: 13px; padding: 4px 6px; border: 1px solid #d7dfe3; border-radius: 6px; background: #fff; }
  .rs-min { width: 62px; font-size: 13px; padding: 4px 6px; border: 1px solid #d7dfe3; border-radius: 6px; }
  .rs-chip { padding: 3px 10px; border: 1px solid #cfe0ec; border-radius: 999px; background: #eef5fa; color: #296190; font-size: 13px; cursor: pointer; }
  .rs-chip:hover { border-color: #296190; }
  .rs-chip.on { background: #296190; border-color: #296190; color: #fff; }
  .rs-chipcount { margin-left: 6px; opacity: .72; font-variant-numeric: tabular-nums; }
  .rs-selcount { font-weight: 600; color: #1c5b34; }
  .rs-textbtn { background: none; border: none; padding: 0; color: #296190; font-size: 13.5px; cursor: pointer; text-decoration: underline; }
  .rs-exportnote { font-size: 13px; color: #46535a; margin: -6px 0 12px; }
  .rs-check { width: 34px; padding-right: 0 !important; }
  .rs-check input { cursor: pointer; margin: 0; }
  .rs-expand { width: 30px; padding-left: 8px !important; padding-right: 4px !important; }
  .rs-expandbtn { width: 20px; height: 20px; line-height: 1; border: 1px solid #cfd8dd; border-radius: 5px; background: #fff; color: #5a6a72; cursor: pointer; font-size: 13px; padding: 0; }
  .rs-expandbtn:hover { border-color: #1c5b34; color: #1c5b34; }
  .rs-table tr.rs-picked td { background: #eef5f0; }
  .rs-table tr.rs-open td { background: #f4f8f6; }
  .rs-detailrow td { background: #fbfcfd; white-space: normal; }
  .rs-detail { display: flex; gap: 28px; flex-wrap: wrap; padding: 6px 2px 10px; }
  .rs-detailcol { min-width: 230px; flex: 1 1 230px; }
  .rs-detailwide { flex: 2 1 360px; }
  .rs-detail h4 { margin: 8px 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: .05em; color: #1c5b34; }
  .rs-detail dl { display: grid; grid-template-columns: auto 1fr; gap: 3px 12px; margin: 0; font-size: 13px; }
  .rs-detail dt { color: #6a7a82; }
  .rs-detail dd { margin: 0; color: #1a2630; }
  .rs-detail p { margin: 6px 0 0; font-size: 13px; }
`;
