'use client';

import { useCallback, useEffect, useState } from 'react';
import { supabaseBrowser } from '../../../lib/supabase-browser';

// Recording what went in the post. This screen SENDS NOTHING: it is a record of
// mailers already printed and posted, which is what Sez asked for. There is no
// send button here and no mail or email leaves the app.

export default function MailersPage() {
  const [session, setSession] = useState(null);
  const [checking, setChecking] = useState(true);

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

  if (checking) return <Shell><p>Loading…</p></Shell>;
  if (!session) return <Shell><p>Please <a href="/admin">sign in</a> first.</p></Shell>;
  return <Mailers token={session.access_token} />;
}

function Shell({ children }) {
  return <div className="ml-boot">{children}<style>{css}</style></div>;
}

const todayIso = () => new Date().toISOString().slice(0, 10);

function Mailers({ token }) {
  const [campaigns, setCampaigns] = useState([]);
  const [loadErr, setLoadErr] = useState('');
  const [busy, setBusy] = useState(false);

  const [name, setName] = useState('');
  const [channel, setChannel] = useState('postcard');
  const [sendDate, setSendDate] = useState(todayIso());
  const [segment, setSegment] = useState('');
  const [vendor, setVendor] = useState('');
  const [csv, setCsv] = useState('');

  const [preview, setPreview] = useState(null);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(null);

  const load = useCallback(async () => {
    setLoadErr('');
    try {
      const res = await fetch('/api/mailers', { headers: { Authorization: 'Bearer ' + token } });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || String(res.status));
      setCampaigns(j.campaigns || []);
    } catch (e) {
      setLoadErr('Could not read the mailers: ' + e.message);
    }
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const post = async (body) => {
    const res = await fetch('/api/mailers', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error + (j.detail ? ': ' + j.detail : ''));
    return j;
  };

  const doPreview = async () => {
    setBusy(true); setError(''); setPreview(null); setSaved(null);
    try { setPreview(await post({ action: 'preview', csv })); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };

  const doSave = async () => {
    setBusy(true); setError('');
    try {
      const j = await post({ action: 'save', csv, name, channel, send_date: sendDate, segment, vendor });
      setSaved(j); setPreview(null); setCsv(''); setName(''); setSegment(''); setVendor('');
      await load();
    } catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };

  const setDate = async (id, date) => {
    setBusy(true); setError('');
    try { await post({ action: 'set_date', id, send_date: date }); await load(); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };

  const onFile = (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = () => { setCsv(String(r.result || '')); setPreview(null); setSaved(null); };
    r.readAsText(f);
  };

  return (
    <div className="ml-wrap">
      <nav className="ml-nav">
        <a href="/admin/farm">Main Database</a>
        <a href="/admin/map">MB Map</a>
        <span>Mailers</span>
        <a href="/admin/market-data">Off Market</a>
        <a href="/admin/realscout">RealScout</a>
        <a href="/admin/realgeeks">Real Geeks</a>
        <a href="/admin/comps">Comps</a>
        <a href="/admin">Leads</a>
      </nav>

      <h1>Mailers</h1>
      <p className="ml-lede">
        What has been printed and posted, and to whom. Nothing is sent from this screen &mdash;
        it only records a mailer that has already gone out.
      </p>

      {loadErr && <p className="ml-err">{loadErr}</p>}
      {error && <p className="ml-err">{error}</p>}

      <h2>What has gone out</h2>
      {campaigns.length === 0 ? <p className="ml-dim">No mailers recorded yet.</p> : (
        <table className="ml-table">
          <thead>
            <tr><th>Mailer</th><th>Type</th><th>Date sent</th><th>Sent</th><th>No home matched</th></tr>
          </thead>
          <tbody>
            {campaigns.map((c) => (
              <tr key={c.id}>
                <td>{c.name}</td>
                <td>{c.channel}</td>
                <td>
                  {/* Editable because the four loaded now are approximate --
                      taken from print-shop emails and invoices. */}
                  <input type="date" defaultValue={c.send_date || ''} disabled={busy}
                    onBlur={(e) => { if (e.target.value && e.target.value !== c.send_date) setDate(c.id, e.target.value); }} />
                </td>
                <td className="ml-num">{c.sent}</td>
                <td className="ml-num">{c.unmatched || 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="ml-note">
        Change a date and it saves when you click away. &ldquo;No home matched&rdquo; counts
        addresses that were mailed but could not be tied to a parcel &mdash; those rows are kept,
        not dropped, so the count of what went out stays true.
      </p>

      <h2>Record a new mailer</h2>
      {saved && (
        <p className="ml-ok">
          Saved. {saved.written} rows: {saved.matched} matched a home, {saved.unmatched} did not
          and were kept with no home against them.
        </p>
      )}

      <div className="ml-form">
        <label><span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)}
            placeholder="December 2026 mailer: 6711 Elegante Way Just Listed" />
        </label>
        <label><span>Type</span>
          <select value={channel} onChange={(e) => setChannel(e.target.value)}>
            <option value="postcard">Postcard</option>
            <option value="letter">Letter</option>
          </select>
        </label>
        <label><span>Date sent</span>
          <input type="date" value={sendDate} onChange={(e) => setSendDate(e.target.value)} />
        </label>
        <label><span>Segment <i>optional</i></span>
          <input value={segment} onChange={(e) => setSegment(e.target.value)}
            placeholder="which slice of the list this was" />
        </label>
        <label><span>Printer <i>optional</i></span>
          <input value={vendor} onChange={(e) => setVendor(e.target.value)} />
        </label>
      </div>

      <label className="ml-file">
        <span>Mailing list (CSV with Name, Address1, Address2, city, state, zip)</span>
        <input type="file" accept=".csv,text/csv" onChange={onFile} />
      </label>
      <textarea className="ml-csv" value={csv} rows={6}
        onChange={(e) => { setCsv(e.target.value); setPreview(null); }}
        placeholder="…or paste the list here" />

      <div className="ml-actions">
        <button type="button" onClick={doPreview} disabled={busy || !csv.trim()}>
          {busy ? 'Working…' : 'Check it first'}
        </button>
        <button type="button" className="ml-save" onClick={doSave}
          disabled={busy || !preview || !name.trim()}>
          Save this mailer
        </button>
        {!preview && <span className="ml-dim">Check the list before it can be saved.</span>}
      </div>

      {preview && <Preview p={preview} />}

      <style>{css}</style>
    </div>
  );
}

function Preview({ p }) {
  return (
    <div className="ml-preview">
      <h3>What this list would record</h3>
      <p>
        <b>{p.total}</b> addresses &mdash; <b>{p.matched}</b> matched a home,{' '}
        <b>{p.unmatched}</b> did not
        {p.ambiguous ? <> , of which <b>{p.ambiguous}</b> match more than one parcel</> : null}.
      </p>
      <p className="ml-note">
        Columns read: {(p.columns_found || []).join(', ') || 'none'}.
        {' '}Matched by: {Object.entries(p.by_rule || {}).map(([k, v]) => `${k} ${v}`).join(', ') || 'nothing'}.
        {' '}Every row is saved either way; an address with no home keeps no home against it rather
        than being dropped.
      </p>

      {p.ambiguous > 0 && (
        <>
          <h4>More than one parcel has this address</h4>
          <p className="ml-note">
            About 299 addresses in this farm carry two different parcel numbers. These are left
            without a home rather than guessed, because picking the wrong one would file the mailer
            against the wrong house.
          </p>
          <ul className="ml-list">
            {(p.sample_ambiguous || []).map((r, i) => (
              <li key={i}>{r.address1} {r.address2} &mdash; {(r.candidates || []).join(', ')}</li>
            ))}
          </ul>
        </>
      )}

      {p.not_in_properties > 0 && (
        <>
          <h4>The home is known, but cannot be recorded against it</h4>
          <p className="ml-note">
            These addresses match a real home on the map, but that home is not in the property
            table a mailer row has to point at &mdash; 12,398 of the farm&apos;s 29,902 homes are
            not in it. The rows are saved with no home against them rather than being dropped, and
            they will attach once those homes are added.
          </p>
          <ul className="ml-list">
            {(p.sample_not_in_properties || []).map((r, i) => (
              <li key={i}>{r.address1} {r.address2} <span className="ml-dim">&rarr; {r.home_apn}</span></li>
            ))}
          </ul>
        </>
      )}

      <h4>Matched, a sample</h4>
      <ul className="ml-list">
        {(p.sample_matched || []).map((r, i) => (
          <li key={i}>
            {r.address1} {r.address2}
            {r.matched_address && r.matched_address.toLowerCase() !== (r.address1 || '').toLowerCase()
              ? <span className="ml-dim"> &rarr; {r.matched_address}</span> : null}
            {r.how && r.how !== 'exact' ? <span className="ml-rule"> {r.how}</span> : null}
          </li>
        ))}
      </ul>

      {p.unmatched > 0 && (
        <>
          <h4>No home matched</h4>
          <ul className="ml-list">
            {(p.sample_unmatched || []).map((r, i) => (
              <li key={i}>{r.address1} {r.address2} {r.zip}</li>
            ))}
          </ul>
          {p.unmatched > (p.sample_unmatched || []).length && (
            <p className="ml-dim">and {p.unmatched - (p.sample_unmatched || []).length} more.</p>
          )}
        </>
      )}
    </div>
  );
}

const css = `
  .ml-boot { max-width: 600px; margin: 60px auto; padding: 0 16px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a2630; }
  .ml-boot a, .ml-wrap a { color: #296190; }
  .ml-wrap { max-width: 960px; margin: 0 auto; padding: 20px 16px 60px;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a2630; }
  .ml-nav { display: flex; gap: 14px; font-size: 13.5px; margin-bottom: 18px; }
  .ml-nav span { color: #6a7a82; }
  .ml-wrap h1 { font-size: 22px; margin: 0 0 4px; }
  .ml-wrap h2 { font-size: 16px; margin: 28px 0 8px; }
  .ml-wrap h3 { font-size: 15px; margin: 0 0 6px; }
  .ml-wrap h4 { font-size: 13.5px; margin: 14px 0 4px; }
  .ml-lede { margin: 0 0 6px; color: #42535c; font-size: 13.5px; }
  .ml-dim { color: #8a98a0; font-size: 12.5px; }
  .ml-note { color: #7d8b92; font-size: 12px; line-height: 1.5; margin: 6px 0 0; }
  .ml-err { background: #fdecec; border: 1px solid #f0c3c3; color: #8a2020; padding: 8px 10px;
    border-radius: 8px; font-size: 13px; }
  .ml-ok { background: #eaf6ee; border: 1px solid #bfe0c9; color: #1c5b34; padding: 8px 10px;
    border-radius: 8px; font-size: 13px; }
  .ml-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .ml-table th, .ml-table td { padding: 7px 8px; border-bottom: 1px solid #e6eaec; text-align: left; }
  .ml-table thead th { color: #6a7a82; font-weight: 600; font-size: 12px; }
  .ml-num { text-align: right; font-variant-numeric: tabular-nums; }
  .ml-form { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px;
    margin: 10px 0; }
  .ml-form label, .ml-file { display: flex; flex-direction: column; gap: 4px; font-size: 12.5px;
    color: #42535c; }
  .ml-form i { color: #8a98a0; font-style: normal; }
  .ml-form input, .ml-form select, .ml-table input {
    padding: 8px 9px; border: 1px solid #d3dade; border-radius: 8px; font-size: 13px;
    font-family: inherit; color: #1a2630; background: #fff; }
  .ml-file { margin: 10px 0 6px; }
  .ml-csv { width: 100%; padding: 9px 10px; border: 1px solid #d3dade; border-radius: 8px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; resize: vertical; }
  .ml-actions { display: flex; align-items: center; gap: 10px; margin: 10px 0 0; }
  .ml-actions button { padding: 9px 14px; border: 1px solid #296190; border-radius: 8px;
    background: #f3f8fc; color: #296190; font-size: 13.5px; font-weight: 600; font-family: inherit;
    cursor: pointer; }
  .ml-actions button:disabled { opacity: .5; cursor: default; }
  .ml-actions .ml-save { background: #296190; color: #fff; }
  .ml-preview { margin-top: 18px; padding: 12px 14px; background: #f7fafc;
    border: 1px solid #e0e7eb; border-radius: 12px; font-size: 13px; }
  .ml-list { margin: 4px 0 0; padding-left: 18px; font-size: 12.5px; line-height: 1.6; }
  .ml-rule { color: #b45309; font-size: 11.5px; }
`;
