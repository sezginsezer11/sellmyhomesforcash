'use client';

import { useState, useEffect, useCallback } from 'react';
import { supabaseBrowser } from '../../../lib/supabase-browser';

// The Main Database: one row per parcel, keyed by APN. It merges the homeowner
// database (farm schema) with every parcel seen in an MLS export, so the page
// is useful before the first title import and shows import coverage after.

const PAGE = 100;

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
  ['farm', 'In homeowner database'],
  ['mls', 'MLS only (not imported)'],
  ['owned', 'Has owner on file'],
];

const SORTS = [
  ['address', 'Address A–Z'],
  ['apn', 'APN'],
  ['newest', 'Most recent off-market'],
  ['sale', 'Most recent sale'],
  ['sqft', 'Largest first'],
];

export default function FarmPage() {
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

  if (checking) return <div className="f-wrap"><p>Loading…</p><style>{css}</style></div>;
  if (!session) return (
    <div className="f-wrap"><p>Please <a href="/admin">sign in</a> first.</p><style>{css}</style></div>
  );

  return (
    <div className="f-wrap">
      <div className="f-head">
        <h1>Main Database</h1>
        <div className="f-headright">
          <a className="f-link" href="/admin">← Leads</a>
          <a className="f-link" href="/admin/comps">Comps</a>
          <a className="f-link" href="/admin/market-data">Off Market</a>
          <a className="f-link" href="/admin/realscout">RealScout</a>
          <span className="f-me">{session.user.email}</span>
        </div>
      </div>
      <Table token={session.access_token} />
      <style>{css}</style>
    </div>
  );
}

function Table({ token }) {
  const [rows, setRows] = useState([]);
  const [matched, setMatched] = useState(0);
  const [totals, setTotals] = useState(null);
  const [zips, setZips] = useState(null);
  const [warnings, setWarnings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');

  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');       // the term actually sent
  const [source, setSource] = useState('all');
  const [status, setStatus] = useState('all');
  const [sort, setSort] = useState('address');
  const [page, setPage] = useState(0);

  const load = useCallback(async () => {
    setLoading(true); setErr('');
    try {
      const p = new URLSearchParams({
        q: query, source, status, sort,
        limit: String(PAGE), offset: String(page * PAGE),
      });
      const res = await fetch('/api/farm?' + p.toString(), {
        headers: { Authorization: 'Bearer ' + token },
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Request failed');
      setRows(json.rows || []);
      setMatched(json.matched || 0);
      setTotals(json.totals || null);
      setZips(json.zips || null);
      setWarnings(json.warnings || []);
    } catch (e) {
      setErr(e.message);
      setRows([]);
    } finally {
      setLoading(false);
    }
  }, [token, query, source, status, sort, page]);

  useEffect(() => { load(); }, [load]);

  // Any change to what's being asked for starts again at the first page.
  const change = (fn) => (v) => { fn(v); setPage(0); };

  const submit = (e) => { e.preventDefault(); setQuery(q.trim()); setPage(0); };

  const lastPage = Math.max(Math.ceil(matched / PAGE) - 1, 0);

  return (
    <>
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

      <form className="f-filters" onSubmit={submit}>
        <input
          className="f-search"
          placeholder="Search address, APN, owner, community, ZIP…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <select value={source} onChange={(e) => change(setSource)(e.target.value)}>
          {SOURCES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <select value={status} onChange={(e) => change(setStatus)(e.target.value)}>
          <option value="all">Any MLS status</option>
          {Object.entries(STATUS_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <select value={sort} onChange={(e) => change(setSort)(e.target.value)}>
          {SORTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select>
        <button className="f-searchbtn" type="submit" disabled={loading}>
          {loading ? 'Loading…' : 'Search'}
        </button>
      </form>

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
                  <th className="f-addr">Address</th>
                  <th>APN</th>
                  <th>Owner</th>
                  <th>Mailing address</th>
                  <th>Community</th>
                  <th>ZIP</th>
                  <th className="f-r">Beds</th>
                  <th className="f-r">Baths</th>
                  <th className="f-r">Sq ft</th>
                  <th className="f-r">Built</th>
                  <th>Last sale</th>
                  <th className="f-r">Sale price</th>
                  <th>MLS status</th>
                  <th>Off market</th>
                  <th className="f-r">Times listed</th>
                  <th>In database</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.key}>
                    <td className="f-addr">{r.address || '—'}</td>
                    <td className={'f-mono' + (r.apn ? '' : ' f-noapn')}>{fmtApn(r.apn)}</td>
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
                    <td>{r.community || '—'}</td>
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
                          : r.source === 'farm' ? 'Imported' : 'MLS only'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="f-pager">
            <button onClick={() => setPage((p) => Math.max(p - 1, 0))} disabled={page === 0 || loading}>
              ← Previous
            </button>
            <span className="f-dim">
              {fmtNum(page * PAGE + 1)}–{fmtNum(Math.min((page + 1) * PAGE, matched))} of {fmtNum(matched)}
            </span>
            <button onClick={() => setPage((p) => p + 1)} disabled={page >= lastPage || loading}>
              Next →
            </button>
          </div>
        </>
      )}
    </>
  );
}

const css = `
  .f-wrap { max-width: 1100px; margin: 0 auto; padding: 24px 16px 60px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a2630; }
  .f-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 20px; }
  .f-head h1 { font-size: 26px; margin: 0; }
  .f-headright { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
  .f-link { color: #296190; text-decoration: none; font-size: 14px; }
  .f-link:hover { text-decoration: underline; }
  .f-me { font-size: 13px; color: #6a7a82; }
  .f-dim { color: #6a7a82; font-size: 14px; }
  .f-err { color: #8a2020; font-size: 14px; }
  .f-warn { background: #fbf6e9; border: 1px solid #e0cf8f; border-radius: 8px; padding: 10px 14px; font-size: 13.5px; color: #6a5a20; }

  .f-stats { display: flex; gap: 18px; flex-wrap: wrap; font-size: 13.5px; color: #46535a; margin-bottom: 16px; }
  .f-stats b { color: #1a2630; font-size: 15px; }

  .f-filters { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 16px; }
  .f-filters input, .f-filters select { padding: 8px 10px; border: 1px solid #d3dade; border-radius: 8px; font-size: 14px; font-family: inherit; }
  .f-search { flex: 1 1 280px; min-width: 200px; }
  .f-searchbtn { padding: 8px 18px; border: none; border-radius: 8px; background: #296190; color: #fff; font-size: 14px; cursor: pointer; }
  .f-searchbtn:disabled { opacity: .6; cursor: default; }

  .f-tablewrap { overflow-x: auto; border: 1px solid #e3e8ea; border-radius: 10px; }
  .f-table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .f-table th, .f-table td { padding: 9px 12px; border-bottom: 1px solid #eef1f2; text-align: left; white-space: nowrap; }
  .f-table th { background: #f7f9fa; font-weight: 600; color: #46535a; }
  .f-table .f-r { text-align: right; }
  .f-mono { font-variant-numeric: tabular-nums; }
  .f-noapn { color: #9aa4ab; font-style: italic; font-variant-numeric: normal; }
  /* Addresses wrap rather than stretch the table sideways; min-width stops the
     layout squeezing them to one word per line. */
  .f-table td.f-addr, .f-table td.f-owner { white-space: normal; min-width: 180px; }
  .f-addr2 { display: block; color: #6a7a82; font-size: 12px; }
  .f-away { display: inline-block; margin-top: 2px; font-size: 11px; font-weight: 600; color: #8a5a20; background: #fbf1dd; border-radius: 4px; padding: 1px 6px; }
  /* Keep the address visible while scrolling the rest sideways. */
  .f-table td.f-addr:first-child { position: sticky; left: 0; z-index: 1; background: #fff; }
  .f-table th.f-addr { position: sticky; left: 0; z-index: 2; background: #f7f9fa; }

  .f-pill { font-size: 11.5px; font-weight: 600; border-radius: 999px; padding: 2px 9px; white-space: nowrap; }
  .f-pill.f-farm { background: #e6f1e8; color: #2d5a36; }
  .f-pill.f-both { background: #eaf2fa; color: #23557f; }
  .f-pill.f-mls  { background: #f1f3f4; color: #67737a; }

  .f-pager { display: flex; align-items: center; justify-content: center; gap: 16px; margin-top: 16px; }
  .f-pager button { padding: 7px 14px; border: 1px solid #d3dade; border-radius: 8px; background: #fff; color: #296190; font-family: inherit; font-size: 14px; cursor: pointer; }
  .f-pager button:disabled { opacity: .45; cursor: default; color: #6a7a82; }
`;
