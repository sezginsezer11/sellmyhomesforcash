'use client';

import { useState, useEffect, useRef, useMemo } from 'react';
import { supabaseBrowser } from '../../../lib/supabase-browser';
import { pointInRing } from '../../../lib/kml';

const STATUSES = ['expired', 'canceled', 'withdrawn'];
const fmtMoney = (v) => (v == null ? '—' : '$' + Number(v).toLocaleString());
const fmtDate = (v) => (v ? new Date(v + 'T00:00:00').toLocaleDateString() : '—');
const STATUS_COLOR = {
  active: '#1c5b34', pending: '#b26a00', sold: '#296190',
  expired: '#8a5a20', canceled: '#8a2020', withdrawn: '#5a3d8a', unknown: '#6a7a82',
};
const MAPS_KEY = process.env.NEXT_PUBLIC_GOOGLE_MAPS_KEY;
const GOLD = '#e0a800';
// Carmel Valley — used to center the map before any search has run (or when
// nothing in the current results is plottable), so there's still a useful
// map to draw a search area on.
const DEFAULT_CENTER = { lat: 32.9435, lng: -117.2297 };

// Zillow resolves straight to the exact listing page when the URL includes
// city + state (confirmed directly — without them it lands on a generic search
// page instead). This dataset is entirely Carmel Valley / San Diego.
const zillowUrl = (address, postalCode) => {
  const slug = (address || '').replace(/[^a-zA-Z0-9\s]/g, '').trim().split(/\s+/).join('-');
  if (!slug) return null;
  return `https://www.zillow.com/homes/${slug}-San-Diego-CA-${(postalCode || '').toString().trim()}_rb/`;
};

export default function MarketDataPage() {
  const [session, setSession] = useState(null);
  const [checking, setChecking] = useState(true);
  const [tab, setTab] = useState('search');
  const token = () => session?.access_token;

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

  if (checking) return <div className="m-wrap"><p>Loading…</p><style>{css}</style></div>;
  if (!session) return (
    <div className="m-wrap"><p>Please <a href="/admin">sign in</a> first.</p><style>{css}</style></div>
  );

  return (
    <div className="m-wrap">
      <div className="m-head">
        <h1>Market Data</h1>
        <div className="m-headright">
          <a className="m-link" href="/admin/farm">Main Database</a>
          <a className="m-link" href="/admin/map">MB Map</a>
          <a className="m-link on" aria-current="page" href="/admin/market-data">Off Market</a>
          <a className="m-link" href="/admin/realscout">RealScout</a>
          <a className="m-link" href="/admin/realgeeks">Real Geeks</a>
          <a className="m-link" href="/admin/comps">Comps</a>
          <a className="m-link" href="/admin">Leads</a>
          <span className="m-me">{session.user.email}</span>
          <button className="m-uploadbtn" onClick={() => setTab('upload')}>⬆ Upload CSV</button>
        </div>
      </div>

      <div className="m-tabs">
        <button className={'m-tab' + (tab === 'search' ? ' on' : '')} onClick={() => setTab('search')}>Search</button>
        <button className={'m-tab' + (tab === 'lists' ? ' on' : '')} onClick={() => setTab('lists')}>Lists</button>
        <button className={'m-tab' + (tab === 'upload' ? ' on' : '')} onClick={() => setTab('upload')}>Upload</button>
      </div>

      {tab === 'upload' ? <UploadTab token={token} /> : tab === 'lists' ? <ListsTab token={token} /> : <SearchTab token={token} />}

      <style>{css}</style>
    </div>
  );
}

// ===== Upload tab =====

function UploadTab({ token }) {
  const [dragOver, setDragOver] = useState(false);
  const [results, setResults] = useState([]); // [{filename, status: 'working'|'ok'|'error', summary, error}]
  const [uploadName, setUploadName] = useState('');
  const [pastUploads, setPastUploads] = useState([]);
  const [loadingPast, setLoadingPast] = useState(true);
  const [kmlBusy, setKmlBusy] = useState(false);
  const [kmlMsg, setKmlMsg] = useState('');
  const [matching, setMatching] = useState(false);
  const [matchProgress, setMatchProgress] = useState(null); // { matched, unmatched, remaining }
  const kmlInputRef = useRef(null);
  const fileInputRef = useRef(null);
  const nameReady = uploadName.trim().length > 0;

  const [schoolDistrict, setSchoolDistrict] = useState('');
  const [schoolKmlBusy, setSchoolKmlBusy] = useState(false);
  const [schoolKmlMsg, setSchoolKmlMsg] = useState('');
  const [schoolMatching, setSchoolMatching] = useState(false);
  const [schoolMatchProgress, setSchoolMatchProgress] = useState(null); // { matched, unmatched }
  const schoolKmlInputRef = useRef(null);

  const uploadSchoolKml = async (file) => {
    if (!schoolDistrict.trim()) { setSchoolKmlMsg('Enter a district name first.'); return; }
    setSchoolKmlBusy(true); setSchoolKmlMsg('');
    try {
      const text = await file.text();
      const res = await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'import_school_kml', kml_text: text, district: schoolDistrict.trim() }),
      });
      const j = await res.json();
      setSchoolKmlMsg(j.ok
        ? `Imported ${j.imported} shapes (${(j.levels || []).join(', ')}) ✓ — run "Match schools" to apply them.`
        : (j.error || 'Import failed.'));
    } catch { setSchoolKmlMsg('Import error.'); }
    setSchoolKmlBusy(false);
  };

  const runMatchSchools = async () => {
    setSchoolMatching(true);
    let matched = 0, unmatched = 0;
    try {
      for (const level of ['elementary', 'middle', 'high']) {
        while (true) {
          const res = await fetch('/api/market-data', {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
            body: JSON.stringify({ action: 'match_schools', level, limit: 200 }),
          });
          const j = await res.json();
          if (!j.ok) break; // no boundaries uploaded yet for this level — move on
          matched += j.matched; unmatched += j.unmatched;
          setSchoolMatchProgress({ matched, unmatched });
          if (j.remaining <= 0 || j.processed === 0) break;
        }
      }
    } catch {}
    setSchoolMatching(false);
  };

  const uploadKml = async (file) => {
    setKmlBusy(true); setKmlMsg('');
    try {
      const text = await file.text();
      const res = await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'import_community_kml', kml_text: text }),
      });
      const j = await res.json();
      setKmlMsg(j.ok ? `Imported ${j.imported} shapes (${j.polygons} polygons) ✓ — run "Match communities" to apply them.` : (j.error || 'Import failed.'));
    } catch { setKmlMsg('Import error.'); }
    setKmlBusy(false);
  };

  const runMatchCommunities = async () => {
    setMatching(true);
    let matched = 0, unmatched = 0;
    try {
      while (true) {
        const res = await fetch('/api/market-data', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
          body: JSON.stringify({ action: 'match_communities', limit: 200 }),
        });
        const j = await res.json();
        if (!j.ok) { setKmlMsg(j.error || 'Matching failed.'); break; }
        matched += j.matched; unmatched += j.unmatched;
        setMatchProgress({ matched, unmatched, remaining: j.remaining });
        if (j.remaining <= 0 || j.processed === 0) break;
      }
    } catch {}
    setMatching(false);
  };

  const loadPastUploads = async () => {
    try {
      const res = await fetch('/api/market-data?uploads=1', { headers: { Authorization: 'Bearer ' + token() } });
      const j = await res.json();
      if (j.ok) setPastUploads(j.uploads || []);
    } catch {}
    setLoadingPast(false);
  };
  useEffect(() => { loadPastUploads(); }, []);

  const processFiles = async (fileList) => {
    if (!nameReady) return;
    const files = Array.from(fileList).filter((f) => /\.csv$/i.test(f.name));
    if (!files.length) return;
    for (const file of files) {
      setResults((rs) => [...rs, { filename: file.name, status: 'working' }]);
      try {
        const text = await file.text();
        const res = await fetch('/api/market-data', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
          body: JSON.stringify({ action: 'upload_csv', filename: file.name, csv_text: text, name: uploadName.trim() }),
        });
        const j = await res.json();
        setResults((rs) => rs.map((r) => (r.filename === file.name && r.status === 'working')
          ? (j.ok ? { ...r, status: 'ok', summary: j.summary } : { ...r, status: 'error', error: j.error || 'Upload failed.' })
          : r));
        if (j.ok) loadPastUploads();
      } catch (e) {
        setResults((rs) => rs.map((r) => (r.filename === file.name && r.status === 'working') ? { ...r, status: 'error', error: 'Upload error.' } : r));
      }
    }
  };

  const onDrop = (e) => {
    e.preventDefault(); setDragOver(false);
    if (e.dataTransfer.files?.length) processFiles(e.dataTransfer.files);
  };

  const fmtWhen = (v) => (v ? new Date(v).toLocaleString() : '—');

  return (
    <div className="m-upload">
      <input className="m-uploadname" placeholder="Client / upload name (e.g. Smith Family)…" value={uploadName} onChange={(e) => setUploadName(e.target.value)} />
      <div
        className={'m-dropzone' + (dragOver ? ' over' : '') + (nameReady ? '' : ' disabled')}
        onDragOver={(e) => { e.preventDefault(); if (nameReady) setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
        onClick={() => { if (nameReady) fileInputRef.current?.click(); }}
      >
        <p className="m-droptitle">Drag &amp; drop CSV export(s) here</p>
        <p className="m-dropsub">
          {nameReady
            ? 'Sold, Active, Pending, Expired, Canceled, Withdrawn — any mix, any column order. Click to browse.'
            : 'Enter a client / upload name above first.'}
        </p>
        <input ref={fileInputRef} type="file" accept=".csv" multiple style={{ display: 'none' }} disabled={!nameReady}
          onChange={(e) => { if (e.target.files?.length) processFiles(e.target.files); e.target.value = ''; }} />
      </div>

      {results.length > 0 && (
        <div className="m-results">
          {results.slice().reverse().map((r, i) => (
            <div className={'m-result' + (r.status === 'error' ? ' err' : '')} key={i}>
              <div className="m-resultname">{r.filename}</div>
              {r.status === 'working' && <div className="m-resultstat">Uploading…</div>}
              {r.status === 'error' && <div className="m-resultstat">{r.error}</div>}
              {r.status === 'ok' && (
                <div className="m-resultgrid">
                  <span>Read <b>{r.summary.read}</b></span>
                  <span>Inserted <b>{r.summary.inserted}</b></span>
                  <span>Updated <b>{r.summary.updated}</b></span>
                  <span>Skipped <b>{r.summary.skipped}</b></span>
                  <span>Flagged (no APN) <b>{r.summary.flagged}</b></span>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="m-pasthead">Past uploads</div>
      {loadingPast ? <p className="m-dim">Loading…</p> : pastUploads.length === 0 ? (
        <p className="m-dim">No uploads yet.</p>
      ) : (
        <div className="m-tablewrap">
          <table className="m-table">
            <thead>
              <tr>
                <th>Name</th><th>File</th><th>When</th>
                <th className="m-r">Read</th><th className="m-r">Inserted</th><th className="m-r">Updated</th><th className="m-r">Skipped</th><th className="m-r">Flagged</th>
              </tr>
            </thead>
            <tbody>
              {pastUploads.map((u) => (
                <tr key={u.id}>
                  <td className="m-addr">{u.name}</td>
                  <td>{u.filename}</td>
                  <td>{fmtWhen(u.uploaded_at)}</td>
                  <td className="m-r">{u.read_count}</td>
                  <td className="m-r">{u.inserted_count}</td>
                  <td className="m-r">{u.updated_count}</td>
                  <td className="m-r">{u.skipped_count}</td>
                  <td className="m-r">{u.flagged_count}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="m-pasthead">Community map</div>
      <p className="m-dim" style={{ marginBottom: 12 }}>
        Upload the KML export of your Google My Maps community boundaries, then match it against every geocoded property
        to get a reliable community name — independent of the MLS's own (often inconsistent) subdivision data.
      </p>
      <div className="m-kmlrow">
        <button className="m-geocodebtn" onClick={() => kmlInputRef.current?.click()} disabled={kmlBusy}>
          {kmlBusy ? 'Importing…' : 'Upload community KML'}
        </button>
        <input ref={kmlInputRef} type="file" accept=".kml" style={{ display: 'none' }}
          onChange={(e) => { if (e.target.files?.[0]) uploadKml(e.target.files[0]); e.target.value = ''; }} />
        <button className="m-geocodebtn" onClick={runMatchCommunities} disabled={matching}>
          {matching ? 'Matching…' : 'Match communities'}
        </button>
        {matchProgress && <span className="m-dim">{matchProgress.matched} matched, {matchProgress.unmatched} no match, {matchProgress.remaining} left</span>}
      </div>
      {kmlMsg && <p className="m-dim" style={{ marginTop: 8 }}>{kmlMsg}</p>}

      <div className="m-pasthead">School boundaries</div>
      <p className="m-dim" style={{ marginBottom: 12 }}>
        Upload a school district's attendance-boundary KML (folders named "Elementary"/"Middle"/"High" so the level is
        auto-detected), then match it against every geocoded property. Re-uploading a district only replaces that district's shapes.
      </p>
      <div className="m-kmlrow">
        <input className="m-uploadname" style={{ maxWidth: 320 }} placeholder="District name (e.g. Del Mar Union School District)…"
          value={schoolDistrict} onChange={(e) => setSchoolDistrict(e.target.value)} />
        <button className="m-geocodebtn" onClick={() => schoolKmlInputRef.current?.click()} disabled={schoolKmlBusy}>
          {schoolKmlBusy ? 'Importing…' : 'Upload school KML'}
        </button>
        <input ref={schoolKmlInputRef} type="file" accept=".kml" style={{ display: 'none' }}
          onChange={(e) => { if (e.target.files?.[0]) uploadSchoolKml(e.target.files[0]); e.target.value = ''; }} />
        <button className="m-geocodebtn" onClick={runMatchSchools} disabled={schoolMatching}>
          {schoolMatching ? 'Matching…' : 'Match schools'}
        </button>
        {schoolMatchProgress && <span className="m-dim">{schoolMatchProgress.matched} matched, {schoolMatchProgress.unmatched} no match</span>}
      </div>
      {schoolKmlMsg && <p className="m-dim" style={{ marginTop: 8 }}>{schoolKmlMsg}</p>}
    </div>
  );
}

// ===== Lists tab =====

function ListsTab({ token }) {
  const [lists, setLists] = useState([]);
  const [loading, setLoading] = useState(true);
  const [openId, setOpenId] = useState('');
  const [openList, setOpenList] = useState(null);
  const [openRows, setOpenRows] = useState([]);
  const [openLoading, setOpenLoading] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameVal, setRenameVal] = useState('');
  const [showShare, setShowShare] = useState(false);
  const [shareBusy, setShareBusy] = useState(false);
  const [shareCopied, setShareCopied] = useState(false);

  const loadLists = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/market-data?lists=1', { headers: { Authorization: 'Bearer ' + token() } });
      const j = await res.json();
      if (j.ok) setLists(j.lists || []);
    } catch {}
    setLoading(false);
  };
  useEffect(() => { loadLists(); }, []);

  const openOne = async (id) => {
    setOpenId(id); setOpenList(null); setOpenRows([]); setOpenLoading(true); setRenaming(false); setShowShare(false);
    try {
      const res = await fetch('/api/market-data?list_id=' + encodeURIComponent(id), { headers: { Authorization: 'Bearer ' + token() } });
      const j = await res.json();
      if (j.ok) { setOpenList(j.list); setOpenRows(j.rows || []); }
    } catch {}
    setOpenLoading(false);
  };

  const removeItem = async (groupKey) => {
    setOpenRows((rs) => rs.filter((r) => r.group_key !== groupKey));
    try {
      await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'remove_from_list', list_id: openId, group_key: groupKey }),
      });
      loadLists();
    } catch {}
  };

  const saveRename = async () => {
    const name = renameVal.trim();
    if (!name) { setRenaming(false); return; }
    setOpenList((l) => ({ ...l, name }));
    setRenaming(false);
    try {
      await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'rename_list', list_id: openId, name }),
      });
      loadLists();
    } catch {}
  };

  const deleteList = async () => {
    if (!window.confirm(`Delete list "${openList?.name}"? This can't be undone.`)) return;
    try {
      await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'delete_list', list_id: openId }),
      });
    } catch {}
    setOpenId(''); setOpenList(null); setOpenRows([]);
    loadLists();
  };

  const exportCSV = () => {
    const cols = ['address', 'community_name', 'subdivision', 'neighborhood', 'mls_area', 'property_sub_type', 'beds_total', 'baths_total', 'living_area', 'status_normalized', 'orig_list_price', 'off_market_date', 'tag'];
    const esc = (v) => '"' + (v == null ? '' : String(v).replace(/"/g, '""')) + '"';
    const csv = [cols.join(',')].concat(openRows.map((r) => cols.map((c) => esc(r[c])).join(','))).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = (openList?.name || 'list').replace(/[^a-z0-9]+/gi, '-') + '.csv';
    a.click(); URL.revokeObjectURL(url);
  };

  const getShareLink = async () => {
    setShareBusy(true);
    try {
      const res = await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'get_share_link', list_id: openId }),
      });
      const j = await res.json();
      if (j.ok) setOpenList((l) => ({ ...l, slug: j.slug }));
    } catch {}
    setShareBusy(false);
  };
  const openShare = async () => {
    setShowShare(true);
    if (!openList?.slug) await getShareLink();
  };
  const revokeShareLink = async () => {
    if (!window.confirm('Stop sharing this list? The current link will stop working for your client.')) return;
    setShareBusy(true);
    try {
      await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'revoke_share_link', list_id: openId }),
      });
      setOpenList((l) => ({ ...l, slug: null }));
    } catch {}
    setShareBusy(false);
  };
  const shareUrl = openList?.slug && typeof window !== 'undefined' ? `${window.location.origin}/market-data/share/${openList.slug}` : '';
  const copyShareUrl = () => {
    navigator.clipboard?.writeText(shareUrl);
    setShareCopied(true); setTimeout(() => setShareCopied(false), 1500);
  };

  if (openId) {
    return (
      <div className="m-listsview">
        <button className="m-backbtn" onClick={() => { setOpenId(''); setOpenList(null); }}>← All lists</button>
        {openLoading ? <p>Loading…</p> : !openList ? <p>List not found.</p> : (
          <>
            <div className="m-listhead">
              {renaming ? (
                <div className="m-listrename">
                  <input value={renameVal} onChange={(e) => setRenameVal(e.target.value)} autoFocus />
                  <button onClick={saveRename}>Save</button>
                  <button onClick={() => setRenaming(false)}>Cancel</button>
                </div>
              ) : (
                <h2>{openList.name} <span className="m-listcount">({openRows.length})</span></h2>
              )}
              <div className="m-listactions">
                {!renaming && <button className="m-listactbtn" onClick={() => { setRenaming(true); setRenameVal(openList.name); }}>Rename</button>}
                {openRows.length > 0 && <button className="m-listactbtn" onClick={exportCSV}>Export CSV</button>}
                <button className="m-listactbtn" onClick={openShare}>Share with client</button>
                <button className="m-listactbtn danger" onClick={deleteList}>Delete list</button>
              </div>
            </div>
            {showShare && (
              <div className="m-sharepanel">
                {!openList.slug ? (
                  <span className="m-dim">{shareBusy ? 'Creating link…' : 'No link yet.'}</span>
                ) : (
                  <>
                    <input className="m-shareinput" readOnly value={shareUrl} onFocus={(e) => e.target.select()} />
                    <button className="m-listactbtn" onClick={copyShareUrl}>{shareCopied ? 'Copied ✓' : 'Copy link'}</button>
                    <button className="m-listactbtn danger" onClick={revokeShareLink} disabled={shareBusy}>Stop sharing</button>
                  </>
                )}
                <button className="m-listactbtn" onClick={() => setShowShare(false)}>Close</button>
              </div>
            )}
            <div className="m-tablewrap">
              <table className="m-table">
                <thead>
                  <tr>
                    <th>Address</th><th>Community</th><th>Status</th><th>Tag</th>
                    <th className="m-r">List Price</th><th>Off-Market</th><th>Beds/Baths/SqFt</th><th></th>
                  </tr>
                </thead>
                <tbody>
                  {openRows.length === 0 && <tr><td colSpan={8} className="m-empty">No properties in this list yet.</td></tr>}
                  {openRows.map((r) => (
                    <tr key={r.group_key}>
                      <td className="m-addr">{r.address}</td>
                      <td>{r.community_name || r.subdivision || r.neighborhood || r.mls_area || '—'}</td>
                      <td><span className="m-status" style={{ background: (STATUS_COLOR[r.status_normalized] || '#6a7a82') + '1c', color: STATUS_COLOR[r.status_normalized] || '#6a7a82' }}>{r.status_normalized}</span></td>
                      <td>{r.tag || '—'}</td>
                      <td className="m-r">{fmtMoney(r.orig_list_price)}</td>
                      <td>{fmtDate(r.off_market_date)}</td>
                      <td>{r.beds_total || '—'}/{r.baths_total || '—'}/{r.living_area ? Number(r.living_area).toLocaleString() : '—'}</td>
                      <td><button className="m-removebtn" onClick={() => removeItem(r.group_key)}>Remove</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="m-listsview">
      {loading ? <p>Loading…</p> : lists.length === 0 ? (
        <p className="m-dim">No lists yet — select properties in Search (table or map) and add them to a new list.</p>
      ) : (
        <div className="m-listsgrid">
          {lists.map((l) => (
            <div className="m-listcard" key={l.id} onClick={() => openOne(l.id)}>
              <div className="m-listcardname">{l.name}</div>
              <div className="m-listcardmeta">{l.item_count} propert{l.item_count === 1 ? 'y' : 'ies'}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ===== Typed date input =====
// Native <input type="date"> requires clicking into each segment and its
// calendar popup has no quick year-jump (painful for a tool that searches
// decades back). Three plain typed fields with auto-advance and a direct
// year field fix both — no popup at all.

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
    <span className="m-typeddate" title={title}>
      <input className="m-datemm" placeholder="MM" inputMode="numeric" maxLength={2} value={m}
        onChange={(e) => { const v = e.target.value.replace(/\D/g, '').slice(0, 2); setM(v); if (v.length === 2) dRef.current?.focus(); }}
        onBlur={() => commit(m, d, y)} />
      <span>/</span>
      <input ref={dRef} className="m-datedd" placeholder="DD" inputMode="numeric" maxLength={2} value={d}
        onChange={(e) => { const v = e.target.value.replace(/\D/g, '').slice(0, 2); setD(v); if (v.length === 2) yRef.current?.focus(); }}
        onBlur={() => commit(m, d, y)} />
      <span>/</span>
      <input ref={yRef} className="m-dateyy" placeholder="YYYY" inputMode="numeric" maxLength={4} value={y}
        onChange={(e) => { const v = e.target.value.replace(/\D/g, '').slice(0, 4); setY(v); }}
        onBlur={() => commit(m, d, y)} />
    </span>
  );
}

// ===== Multi-select dropdown (checkbox list in a popover) =====

function MultiSelect({ placeholder, options, selected, onChange }) {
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
    <div className="m-multiselect" ref={ref}>
      <button type="button" className={'m-multiselectbtn' + (selected.length ? ' on' : '')} onClick={() => setOpen((o) => !o)}>
        {label}<span className="m-multiselectcaret">▾</span>
      </button>
      {open && (
        <div className="m-multiselectpanel">
          {options.length === 0 && <div className="m-multiselectempty">No options.</div>}
          {options.length > 5 && (
            <input ref={searchRef} type="text" className="m-multiselectsearch" placeholder="Type to search…"
              value={search} onChange={(e) => setSearch(e.target.value)} onClick={(e) => e.stopPropagation()} />
          )}
          {selected.length > 0 && <button type="button" className="m-multiselectclear" onClick={() => onChange([])}>Clear</button>}
          {filteredOptions.length === 0 && options.length > 0 && <div className="m-multiselectempty">No matches.</div>}
          {filteredOptions.map((o) => (
            <label key={o.value} className="m-multiselectopt">
              <input type="checkbox" checked={selected.includes(o.value)} onChange={() => toggle(o.value)} />
              {o.label}
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

// ===== Search tab =====

function SearchTab({ token }) {
  const [prospectsOnly, setProspectsOnly] = useState(true);
  const [community, setCommunity] = useState('');
  const [address, setAddress] = useState('');
  const [zip, setZip] = useState('');
  const [statuses, setStatuses] = useState([]);
  const [offFrom, setOffFrom] = useState('');
  const [offTo, setOffTo] = useState('');
  const [priceMin, setPriceMin] = useState('');
  const [priceMax, setPriceMax] = useState('');
  const [sqftMin, setSqftMin] = useState('');
  const [sqftMax, setSqftMax] = useState('');
  const [beds, setBeds] = useState('');
  const [subTypes, setSubTypes] = useState([]);
  const [listFilters, setListFilters] = useState([]);
  const [tagFilter, setTagFilter] = useState([]);
  const [rows, setRows] = useState([]);
  const [mode, setMode] = useState('prospects');
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [sort, setSort] = useState({ key: null, dir: 1 });
  const [view, setView] = useState('map'); // table | map
  const [drawnArea, setDrawnArea] = useState(null); // [[lng,lat],...] or null
  const [geocoding, setGeocoding] = useState(false);
  const [geoProgress, setGeoProgress] = useState(null); // { done, remaining }
  const [geocodingProspects, setGeocodingProspects] = useState(false);
  const [geoProspectsProgress, setGeoProspectsProgress] = useState(null);
  const [timelineKey, setTimelineKey] = useState('');
  const [timeline, setTimeline] = useState([]);
  const [timelineLoading, setTimelineLoading] = useState(false);
  const [timelineIndex, setTimelineIndex] = useState(-1); // position within sortedRows, for Prev/Next
  const [showDetails, setShowDetails] = useState(false);
  const [addingManualSale, setAddingManualSale] = useState(false);
  const [manualSaleDate, setManualSaleDate] = useState('');
  const [manualSalePrice, setManualSalePrice] = useState('');
  const [manualSaleBusy, setManualSaleBusy] = useState(false);
  const [manualSaleMsg, setManualSaleMsg] = useState('');
  const [editingCommunity, setEditingCommunity] = useState(false);
  const [manualCommunityValue, setManualCommunityValue] = useState('');
  const [manualCommunityBusy, setManualCommunityBusy] = useState(false);
  const [manualCommunityMsg, setManualCommunityMsg] = useState('');
  const [addrCopied, setAddrCopied] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [lists, setLists] = useState([]);
  const [listChoice, setListChoice] = useState('');
  const [newListName, setNewListName] = useState('');
  const [addingToList, setAddingToList] = useState(false);
  const [addMsg, setAddMsg] = useState('');
  const [sharingSelected, setSharingSelected] = useState(false);
  const [selectedShareUrl, setSelectedShareUrl] = useState('');
  const [selectedShareCopied, setSelectedShareCopied] = useState(false);

  const loadLists = async () => {
    try {
      const res = await fetch('/api/market-data?lists=1', { headers: { Authorization: 'Bearer ' + token() } });
      const j = await res.json();
      if (j.ok) setLists(j.lists || []);
    } catch {}
  };
  useEffect(() => { loadLists(); }, []);

  const [subTypeOptions, setSubTypeOptions] = useState([]);
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/market-data?sub_types=1', { headers: { Authorization: 'Bearer ' + token() } });
        const j = await res.json();
        if (j.ok) setSubTypeOptions(j.sub_types || []);
      } catch {}
    })();
  }, []);

  const [mappedCommunities, setMappedCommunities] = useState([]);
  const [communityOptions, setCommunityOptions] = useState([]);
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/market-data?communities=1', { headers: { Authorization: 'Bearer ' + token() } });
        const j = await res.json();
        if (j.ok) setCommunityOptions(j.communities || []);
      } catch {}
    })();
  }, []);

  // Tags are typed in by hand on each listing, so the pick-list is rebuilt
  // from what's actually in use — including right after a tag is edited.
  const [tagOptions, setTagOptions] = useState([]);
  const loadTagOptions = async () => {
    try {
      const res = await fetch('/api/market-data?tags=1', { headers: { Authorization: 'Bearer ' + token() } });
      const j = await res.json();
      if (j.ok) setTagOptions(j.tags || []);
    } catch {}
  };
  useEffect(() => { loadTagOptions(); }, []);

  const [elementarySchools, setElementarySchools] = useState([]);
  const [middleSchools, setMiddleSchools] = useState([]);
  const [highSchools, setHighSchools] = useState([]);
  const [schoolOptions, setSchoolOptions] = useState({ elementary: [], middle: [], high: [] });
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch('/api/market-data?schools=1', { headers: { Authorization: 'Bearer ' + token() } });
        const j = await res.json();
        if (j.ok) setSchoolOptions(j.schools || { elementary: [], middle: [], high: [] });
      } catch {}
    })();
  }, []);

  const toggleSelect = (groupKey) => {
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(groupKey)) next.delete(groupKey); else next.add(groupKey);
      return next;
    });
  };
  const toggleSelectAll = () => {
    const keys = sortedRows.map((r) => r.group_key);
    const allSelected = keys.length > 0 && keys.every((k) => selected.has(k));
    setSelected(allSelected ? new Set() : new Set(keys));
  };

  // Shared by "Add to list" and "Share link" — resolves the chosen list,
  // creating one from the typed name first if that's what was filled in.
  const resolveListId = async () => {
    let listId = listChoice;
    if (!listId && newListName.trim()) {
      const res = await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'create_list', name: newListName.trim() }),
      });
      const j = await res.json();
      if (j.ok) { listId = j.list.id; await loadLists(); setListChoice(listId); setNewListName(''); }
      else return { error: j.error || 'Could not create list.' };
    }
    if (!listId) return { error: 'Pick or name a list.' };
    return { listId };
  };

  const addSelectedToList = async () => {
    const groupKeys = Array.from(selected);
    if (!groupKeys.length) return;
    setAddingToList(true); setAddMsg(''); setSelectedShareUrl('');
    try {
      const { listId, error } = await resolveListId();
      if (error) { setAddMsg(error); setAddingToList(false); return; }
      const res = await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'add_to_list', list_id: listId, group_keys: groupKeys }),
      });
      const j = await res.json();
      if (j.ok) { setAddMsg(`Added ${groupKeys.length} to list ✓`); setSelected(new Set()); loadLists(); }
      else setAddMsg(j.error || 'Could not add to list.');
    } catch { setAddMsg('Error adding to list.'); }
    setAddingToList(false);
    setTimeout(() => setAddMsg(''), 3000);
  };

  // Adds the selection to the chosen/new list, then immediately generates
  // (or reuses) that list's client share link — one click from "selected
  // some rows" to "link ready to send," no detour through the Lists tab.
  const shareSelected = async () => {
    const groupKeys = Array.from(selected);
    if (!groupKeys.length) return;
    setSharingSelected(true); setAddMsg(''); setSelectedShareUrl('');
    try {
      const { listId, error } = await resolveListId();
      if (error) { setAddMsg(error); setSharingSelected(false); return; }
      await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'add_to_list', list_id: listId, group_keys: groupKeys }),
      });
      const res = await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'get_share_link', list_id: listId }),
      });
      const j = await res.json();
      if (j.ok) {
        setSelectedShareUrl(`${window.location.origin}/market-data/share/${j.slug}`);
        setSelected(new Set());
        loadLists();
      } else setAddMsg(j.error || 'Could not create share link.');
    } catch { setAddMsg('Error creating share link.'); }
    setSharingSelected(false);
  };
  const copySelectedShareUrl = () => {
    navigator.clipboard?.writeText(selectedShareUrl);
    setSelectedShareCopied(true); setTimeout(() => setSelectedShareCopied(false), 1500);
  };

  // Shares the current selection directly — no list to pick or name first.
  const quickShare = async () => {
    const groupKeys = Array.from(selected);
    if (!groupKeys.length) return;
    setSharingSelected(true); setAddMsg(''); setSelectedShareUrl('');
    try {
      const res = await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'quick_share', group_keys: groupKeys }),
      });
      const j = await res.json();
      if (j.ok) {
        setSelectedShareUrl(`${window.location.origin}/market-data/share/${j.slug}`);
        setSelected(new Set());
        loadLists();
      } else setAddMsg(j.error || 'Could not create share link.');
    } catch { setAddMsg('Error creating share link.'); }
    setSharingSelected(false);
  };

  const runSearch = async (e) => {
    if (e) e.preventDefault();
    setLoading(true); setSearched(true);
    const params = new URLSearchParams({
      prospects_only: prospectsOnly ? '1' : '0',
      status: statuses.join(','), community, address, zip, off_from: offFrom, off_to: offTo,
      price_min: priceMin, price_max: priceMax, sqft_min: sqftMin, sqft_max: sqftMax,
      beds, sub_type: subTypes.join(','), filter_list_id: listFilters.join(','),
      mapped_community: mappedCommunities.join(','),
      elementary_school: elementarySchools.join(','), middle_school: middleSchools.join(','), high_school: highSchools.join(','),
    });
    // Repeated params, not comma-joined — a hand-typed tag may contain a comma.
    for (const t of tagFilter) params.append('tag_in', t);
    try {
      const res = await fetch('/api/market-data?' + params.toString(), { headers: { Authorization: 'Bearer ' + token() } });
      const j = await res.json();
      if (j.ok) { setRows(j.rows || []); setMode(j.mode); }
    } catch {}
    setLoading(false);
  };

  const resetFilters = () => {
    setCommunity(''); setAddress(''); setZip(''); setStatuses([]);
    setOffFrom(''); setOffTo(''); setPriceMin(''); setPriceMax('');
    setSqftMin(''); setSqftMax(''); setBeds(''); setSubTypes([]);
    setListFilters([]); setTagFilter([]); setMappedCommunities([]);
    setElementarySchools([]); setMiddleSchools([]); setHighSchools([]);
  };

  const openTimeline = async (groupKey, index) => {
    setTimelineKey(groupKey); setTimeline([]); setTimelineLoading(true);
    setTimelineIndex(index != null ? index : -1);
    setShowDetails(false);
    setAddingManualSale(false); setManualSaleDate(''); setManualSalePrice(''); setManualSaleMsg('');
    setEditingCommunity(false); setManualCommunityValue(''); setManualCommunityMsg('');
    try {
      const res = await fetch('/api/market-data?group_key=' + encodeURIComponent(groupKey), { headers: { Authorization: 'Bearer ' + token() } });
      const j = await res.json();
      if (j.ok) setTimeline(j.listings || []);
    } catch {}
    setTimelineLoading(false);
  };

  const saveManualSale = async () => {
    if (!manualSaleDate) { setManualSaleMsg('Pick a sale date.'); return; }
    setManualSaleBusy(true); setManualSaleMsg('');
    try {
      const res = await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'add_manual_sale', group_key: timelineKey, sale_date: manualSaleDate, sale_price: manualSalePrice }),
      });
      const j = await res.json();
      if (j.ok) {
        setAddingManualSale(false); setManualSaleDate(''); setManualSalePrice('');
        await openTimeline(timelineKey, timelineIndex);
        runSearch(); // the property may now drop out of Prospects-only results
      } else setManualSaleMsg(j.error || 'Could not save.');
    } catch { setManualSaleMsg('Error saving.'); }
    setManualSaleBusy(false);
  };

  const removeManualSale = async (mlsNumber) => {
    if (!window.confirm('Remove this off-MLS sale entry?')) return;
    try {
      await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'remove_manual_sale', mls_number: mlsNumber }),
      });
      await openTimeline(timelineKey, timelineIndex);
      runSearch();
    } catch {}
  };

  const saveManualCommunity = async () => {
    const name = manualCommunityValue.trim();
    if (!name) { setManualCommunityMsg('Pick or type a community.'); return; }
    setManualCommunityBusy(true); setManualCommunityMsg('');
    try {
      const res = await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'set_manual_community', group_key: timelineKey, community_name: name }),
      });
      const j = await res.json();
      if (j.ok) {
        setEditingCommunity(false); setManualCommunityValue('');
        await openTimeline(timelineKey, timelineIndex);
        runSearch(); // the new community may affect the Mapped Community filter results
      } else setManualCommunityMsg(j.error || 'Could not save.');
    } catch { setManualCommunityMsg('Error saving.'); }
    setManualCommunityBusy(false);
  };

  const clearManualCommunity = async () => {
    if (!window.confirm('Clear the manually-assigned community? It goes back to unmatched.')) return;
    try {
      await fetch('/api/market-data', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ action: 'clear_manual_community', group_key: timelineKey }),
      });
      await openTimeline(timelineKey, timelineIndex);
      runSearch();
    } catch {}
  };

  const goToTimeline = (delta) => {
    const next = timelineIndex + delta;
    if (next < 0 || next >= sortedRows.length) return;
    const r = sortedRows[next];
    openTimeline(r.group_key, next);
  };

  // Every episode in a timeline shares the same property; timeline[0] (now
  // newest-first) identifies it for the modal header.
  const timelineProperty = timeline[0];

  const rowMlsNumber = (r) => (mode === 'prospects' ? r.last_mls_number : r.mls_number);
  const isStarred = (r) => !!r.starred || (mode === 'all' && r.is_current_prospect);

  const sortKeyVal = (r, key) => {
    switch (key) {
      case 'star': return isStarred(r) ? 1 : 0;
      case 'tag': return (r.tag || '').toLowerCase() || '￿'; // blanks sort last
      case 'address': return (r.address || '').toLowerCase();
      case 'community': return (r.community_name || r.subdivision || r.neighborhood || r.mls_area || '').toLowerCase();
      case 'status': return mode === 'prospects' ? (r.last_status || '') : (r.status_normalized || '');
      case 'price': return (mode === 'prospects' ? r.last_list_price : r.orig_list_price) ?? -1;
      case 'off_market': return (mode === 'prospects' ? r.last_off_market_date : r.off_market_date) || '';
      case 'times_listed': return mode === 'prospects' ? (r.times_listed_without_selling ?? -1) : -1;
      case 'sqft': return r.living_area ?? -1;
      default: return 0;
    }
  };
  const toggleSort = (key) => setSort((s) => (s.key === key ? { key, dir: -s.dir } : { key, dir: key === 'star' ? -1 : 1 }));
  const sortArrow = (key) => (sort.key === key ? (sort.dir === 1 ? ' ▴' : ' ▾') : '');

  const toggleStar = (r) => {
    const mlsNumber = rowMlsNumber(r);
    const next = !r.starred;
    setRows((rs) => rs.map((x) => (rowMlsNumber(x) === mlsNumber ? { ...x, starred: next } : x)));
    fetch('/api/market-data', {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
      body: JSON.stringify({ mls_number: mlsNumber, starred: next }),
    }).catch(() => {});
  };
  const saveTag = (r, tag) => {
    const mlsNumber = rowMlsNumber(r);
    fetch('/api/market-data', {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
      body: JSON.stringify({ mls_number: mlsNumber, tag }),
    }).then(() => loadTagOptions()).catch(() => {});
  };
  const editTag = (r, tag) => {
    const mlsNumber = rowMlsNumber(r);
    setRows((rs) => rs.map((x) => (rowMlsNumber(x) === mlsNumber ? { ...x, tag } : x)));
  };
  // A polygon drawn on the map (array of [lng,lat]) narrows the result set to
  // whatever falls inside it — table, map, export, and the result count all
  // reflect it. The map itself still shows every pin for context; only the
  // list of results is filtered.
  const areaRows = useMemo(() => {
    if (!drawnArea) return rows;
    return rows.filter((r) => r.lat && r.lng && pointInRing(Number(r.lng), Number(r.lat), drawnArea));
  }, [rows, drawnArea]);

  const sortRows = (list) => {
    if (!sort.key) return list;
    const arr = list.slice();
    arr.sort((a, b) => {
      const va = sortKeyVal(a, sort.key), vb = sortKeyVal(b, sort.key);
      if (va < vb) return -1 * sort.dir;
      if (va > vb) return 1 * sort.dir;
      return 0;
    });
    return arr;
  };
  // The table/export/count reflect the drawn-area filter; the map always gets
  // every row (sortedAllRows) so drawing/clearing an area never rebuilds it.
  const sortedRows = useMemo(() => sortRows(areaRows), [areaRows, sort, mode]);
  const sortedAllRows = useMemo(() => sortRows(rows), [rows, sort, mode]);

  const exportCSV = () => {
    const cols = mode === 'prospects'
      ? ['address', 'community_name', 'elementary_school', 'middle_school', 'high_school', 'subdivision', 'neighborhood', 'mls_area', 'property_sub_type', 'beds_total', 'baths_total', 'living_area', 'last_status', 'last_list_price', 'original_list_price', 'last_off_market_date', 'days_since_off_market', 'total_listings', 'times_listed_without_selling']
      : ['address', 'community_name', 'elementary_school', 'middle_school', 'high_school', 'subdivision', 'neighborhood', 'mls_area', 'property_sub_type', 'beds_total', 'baths_total', 'living_area', 'status_normalized', 'orig_list_price', 'current_price', 'close_price', 'listing_contract_date', 'off_market_date', 'close_date', 'mls_number'];
    const esc = (v) => '"' + (v == null ? '' : String(v).replace(/"/g, '""')) + '"';
    const csv = [cols.join(',')].concat(areaRows.map((r) => cols.map((c) => esc(r[c])).join(','))).join('\n');
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'market-data-' + new Date().toISOString().slice(0, 10) + '.csv';
    a.click(); URL.revokeObjectURL(url);
  };

  // Geocodes the whole database (not just the current search), in small bounded
  // batches so no single request risks a serverless timeout. Loops until none remain.
  const runGeocodeBackfill = async () => {
    setGeocoding(true);
    let done = 0;
    try {
      while (true) {
        const res = await fetch('/api/market-data', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
          body: JSON.stringify({ action: 'geocode_batch', limit: 25 }),
        });
        const j = await res.json();
        if (!j.ok) break;
        done += j.processed;
        setGeoProgress({ done, remaining: j.remaining });
        if (j.remaining <= 0 || j.processed === 0) break;
      }
    } catch {}
    setGeocoding(false);
    if (searched) runSearch(); // refresh so newly-geocoded rows get their coordinates
  };

  // Same loop, but scoped to current-prospect addresses only — far fewer
  // Geocoding API requests than backfilling the whole history table.
  const runGeocodeProspectsBackfill = async () => {
    setGeocodingProspects(true);
    let done = 0;
    try {
      while (true) {
        const res = await fetch('/api/market-data', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
          body: JSON.stringify({ action: 'geocode_prospects_batch', limit: 25 }),
        });
        const j = await res.json();
        if (!j.ok) break;
        done += j.processed;
        setGeoProspectsProgress({ done, remaining: j.remaining });
        if (j.remaining <= 0 || j.processed === 0) break;
      }
    } catch {}
    setGeocodingProspects(false);
    if (searched) runSearch();
  };

  return (
    <div className="m-search">
      <div className="m-toggle">
        <button className={'m-togglebtn' + (prospectsOnly ? ' on' : '')} onClick={() => setProspectsOnly(true)}>Prospects only</button>
        <button className={'m-togglebtn' + (!prospectsOnly ? ' on' : '')} onClick={() => setProspectsOnly(false)}>All history</button>
      </div>

      <form className="m-filters" onSubmit={runSearch}>
        <input placeholder="Address…" value={address} onChange={(e) => setAddress(e.target.value)} />
        <input placeholder="Community (MLS text search)…" value={community} onChange={(e) => setCommunity(e.target.value)} />
        <MultiSelect
          placeholder="Any mapped community"
          options={communityOptions.map((c) => ({ value: c, label: c }))}
          selected={mappedCommunities}
          onChange={setMappedCommunities}
        />
        <MultiSelect
          placeholder="Any elementary school"
          options={schoolOptions.elementary.map((s) => ({ value: s, label: s }))}
          selected={elementarySchools}
          onChange={setElementarySchools}
        />
        <MultiSelect
          placeholder="Any middle school"
          options={schoolOptions.middle.map((s) => ({ value: s, label: s }))}
          selected={middleSchools}
          onChange={setMiddleSchools}
        />
        <MultiSelect
          placeholder="Any high school"
          options={schoolOptions.high.map((s) => ({ value: s, label: s }))}
          selected={highSchools}
          onChange={setHighSchools}
        />
        <input placeholder="Zip(s)…" title="One or more zip codes, separated by commas or spaces" className="m-zipinput" value={zip} onChange={(e) => setZip(e.target.value)} />
        <MultiSelect
          placeholder="All statuses"
          options={(prospectsOnly ? STATUSES : [...STATUSES, 'active', 'pending', 'sold', 'unknown']).map((s) => ({ value: s, label: s[0].toUpperCase() + s.slice(1) }))}
          selected={statuses}
          onChange={setStatuses}
        />
        <div className="m-datefield">
          <span className="m-datelabel">Off-market date</span>
          <div className="m-daterange">
            <TypedDateInput value={offFrom} onChange={setOffFrom} title="Off-market from" />
            <span>to</span>
            <TypedDateInput value={offTo} onChange={setOffTo} title="Off-market to" />
            {(offFrom || offTo) && <button type="button" className="m-dateclear" title="Clear dates" onClick={() => { setOffFrom(''); setOffTo(''); }}>✕</button>}
          </div>
        </div>
        <input type="number" placeholder="Min price" value={priceMin} onChange={(e) => setPriceMin(e.target.value)} />
        <input type="number" placeholder="Max price" value={priceMax} onChange={(e) => setPriceMax(e.target.value)} />
        <input type="number" placeholder="Min sqft" value={sqftMin} onChange={(e) => setSqftMin(e.target.value)} />
        <input type="number" placeholder="Max sqft" value={sqftMax} onChange={(e) => setSqftMax(e.target.value)} />
        <input type="number" placeholder="Beds (min)" value={beds} onChange={(e) => setBeds(e.target.value)} />
        <MultiSelect
          placeholder="Any property type"
          options={subTypeOptions.map((t) => ({ value: t, label: t }))}
          selected={subTypes}
          onChange={setSubTypes}
        />
        <MultiSelect
          placeholder="Any list"
          options={lists.map((l) => ({ value: l.id, label: `${l.name} (${l.item_count})` }))}
          selected={listFilters}
          onChange={setListFilters}
        />
        <MultiSelect
          placeholder="Any tag"
          options={tagOptions.map((t) => ({ value: t.tag, label: `${t.tag} (${t.count})` }))}
          selected={tagFilter}
          onChange={setTagFilter}
        />
        <button type="submit" className="m-searchbtn" disabled={loading}>{loading ? 'Searching…' : 'Search'}</button>
        <button type="button" className="m-resetbtn" onClick={() => { resetFilters(); setDrawnArea(null); }}>Reset</button>
        {searched && areaRows.length > 0 && <button type="button" className="m-exportbtn" onClick={exportCSV}>Export CSV</button>}
      </form>

      <div className="m-resultswrap">
          <div className="m-resultbar">
            <div className="m-resultcount">
              {searched ? `${areaRows.length} result${areaRows.length === 1 ? '' : 's'}` : 'Draw a search area and/or set filters above, then hit Search'}
              {drawnArea && (
                <span className="m-areachip">
                  within drawn area
                  <button type="button" onClick={() => setDrawnArea(null)} title="Clear drawn area">✕</button>
                </span>
              )}
            </div>
            <div className="m-viewtoggle">
              <button className={'m-viewbtn' + (view === 'table' ? ' on' : '')} onClick={() => setView('table')}>Table</button>
              <button className={'m-viewbtn' + (view === 'map' ? ' on' : '')} onClick={() => setView('map')}>Map</button>
            </div>
          </div>

          {view === 'map' && (
            <div className="m-geocodebar">
              <span>Addresses without map coordinates won't show as pins.</span>
              <div className="m-geocodebtns">
                {geocodingProspects ? (
                  <span>Geocoding prospects… {geoProspectsProgress ? `${geoProspectsProgress.done} done, ${geoProspectsProgress.remaining} left` : ''}</span>
                ) : (
                  <button className="m-geocodebtn" onClick={runGeocodeProspectsBackfill} disabled={geocoding} title="Only current prospects — far fewer API requests">
                    Geocode prospects only
                  </button>
                )}
                {geocoding ? (
                  <span>Geocoding all… {geoProgress ? `${geoProgress.done} done, ${geoProgress.remaining} left` : ''}</span>
                ) : (
                  <button className="m-geocodebtn secondary" onClick={runGeocodeBackfill} disabled={geocodingProspects}>Geocode all addresses</button>
                )}
              </div>
            </div>
          )}

          {selected.size > 0 && (
            <div className="m-selectbar">
              <span className="m-selectcount">{selected.size} selected</span>
              <select value={listChoice} onChange={(e) => { setListChoice(e.target.value); if (e.target.value) setNewListName(''); }}>
                <option value="">Choose a list…</option>
                {lists.map((l) => <option key={l.id} value={l.id}>{l.name} ({l.item_count})</option>)}
              </select>
              <span className="m-selectorsep">or</span>
              <input placeholder="New list name…" value={newListName}
                onChange={(e) => { setNewListName(e.target.value); if (e.target.value) setListChoice(''); }} />
              <button className="m-addlistbtn" onClick={addSelectedToList} disabled={addingToList || (!listChoice && !newListName.trim())}>
                {addingToList ? 'Adding…' : 'Add to list'}
              </button>
              <button className="m-addlistbtn" onClick={shareSelected} disabled={sharingSelected || (!listChoice && !newListName.trim())} title="Adds the selection to the chosen/new list, then shares that list">
                {sharingSelected ? 'Creating link…' : 'Add to list & share'}
              </button>
              <span className="m-selectorsep">or</span>
              <button className="m-addlistbtn quick" onClick={quickShare} disabled={sharingSelected} title="Shares just these properties — doesn't require a list">
                {sharingSelected ? 'Creating link…' : 'Share selected (no list)'}
              </button>
              {addMsg && <span className="m-selectmsg">{addMsg}</span>}
              <button className="m-clearselectbtn" onClick={() => setSelected(new Set())}>Clear</button>
            </div>
          )}

          {selectedShareUrl && (
            <div className="m-sharepanel">
              <input className="m-shareinput" readOnly value={selectedShareUrl} onFocus={(e) => e.target.select()} />
              <button className="m-listactbtn" onClick={copySelectedShareUrl}>{selectedShareCopied ? 'Copied ✓' : 'Copy link'}</button>
              <button className="m-listactbtn" onClick={() => setSelectedShareUrl('')}>Close</button>
            </div>
          )}

          {view === 'map' ? (
            <MarketMap
              rows={sortedAllRows} mode={mode} isStarred={isStarred}
              onMarkerClick={(groupKey) => openTimeline(groupKey, sortedRows.findIndex((x) => x.group_key === groupKey))}
              selected={selected} toggleSelect={toggleSelect}
              drawnArea={drawnArea} onAreaChange={setDrawnArea}
            />
          ) : !searched ? (
            <p className="m-dim">Hit Search to see results in table view.</p>
          ) : (
          <div className="m-tablewrap">
            <table className="m-table">
              <thead>
                <tr>
                  <th className="m-checkcol">
                    <input type="checkbox" checked={sortedRows.length > 0 && sortedRows.every((r) => selected.has(r.group_key))} onChange={toggleSelectAll} title="Select all" />
                  </th>
                  <th className="m-starcol m-sortable" onClick={() => toggleSort('star')} title="Sort by starred">★</th>
                  <th className="m-sortable" onClick={() => toggleSort('address')}>Address{sortArrow('address')}</th>
                  <th className="m-sortable" onClick={() => toggleSort('community')}>Community{sortArrow('community')}</th>
                  <th className="m-sortable" onClick={() => toggleSort('status')}>Status{sortArrow('status')}</th>
                  <th className="m-sortable" onClick={() => toggleSort('tag')}>Tag{sortArrow('tag')}</th>
                  <th>Lists</th>
                  <th className="m-r m-sortable" onClick={() => toggleSort('price')}>List Price{sortArrow('price')}</th>
                  <th className="m-sortable" onClick={() => toggleSort('off_market')}>Off-Market{sortArrow('off_market')}</th>
                  <th className="m-r m-sortable" onClick={() => toggleSort('times_listed')}>Times Listed{sortArrow('times_listed')}</th>
                  <th className="m-sortable" onClick={() => toggleSort('sqft')} title="Sorts by square footage">Beds/Baths/SqFt{sortArrow('sqft')}</th>
                </tr>
              </thead>
              <tbody>
                {sortedRows.length === 0 && <tr><td colSpan={11} className="m-empty">No matches.</td></tr>}
                {mode === 'prospects' ? sortedRows.map((r, i) => (
                  <tr key={r.group_key} onClick={() => openTimeline(r.group_key, i)} className="m-clickrow">
                    <td className="m-checkcol" onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" checked={selected.has(r.group_key)} onChange={() => toggleSelect(r.group_key)} />
                    </td>
                    <td className="m-starcol" onClick={(e) => e.stopPropagation()}>
                      <button className={'m-starbtn' + (isStarred(r) ? ' on' : '')} onClick={() => toggleStar(r)}>★</button>
                    </td>
                    <td className="m-addr">{r.address}{r.flagged && <span className="m-flag" title="No APN — matched by address">⚑</span>}</td>
                    <td>{r.community_name || r.subdivision || r.neighborhood || r.mls_area || '—'}</td>
                    <td><span className="m-status" style={{ background: (STATUS_COLOR[r.last_status] || '#6a7a82') + '1c', color: STATUS_COLOR[r.last_status] || '#6a7a82' }}>{r.last_status}</span></td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <input className="m-taginput" placeholder="+ tag" value={r.tag || ''}
                        onChange={(e) => editTag(r, e.target.value)} onBlur={(e) => saveTag(r, e.target.value)} />
                    </td>
                    <td>{(r.list_names || []).map((name, j) => <span className="m-listbadge" key={j}>{name}</span>)}</td>
                    <td className="m-r">{fmtMoney(r.last_list_price)}</td>
                    <td>{fmtDate(r.last_off_market_date)} <span className="m-dim">({r.days_since_off_market}d)</span></td>
                    <td className="m-r">{r.times_listed_without_selling}</td>
                    <td>{r.beds_total || '—'}/{r.baths_total || '—'}/{r.living_area ? Number(r.living_area).toLocaleString() : '—'}</td>
                  </tr>
                )) : sortedRows.map((r, i) => (
                  <tr key={r.id} onClick={() => openTimeline(r.group_key, i)} className="m-clickrow">
                    <td className="m-checkcol" onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" checked={selected.has(r.group_key)} onChange={() => toggleSelect(r.group_key)} />
                    </td>
                    <td className="m-starcol" onClick={(e) => e.stopPropagation()}>
                      <button className={'m-starbtn' + (isStarred(r) ? ' on' : '')} title={r.is_current_prospect ? 'Currently a prospect' : ''} onClick={() => toggleStar(r)}>★</button>
                    </td>
                    <td className="m-addr">{r.address}{r.flagged && <span className="m-flag" title="No APN — matched by address">⚑</span>}</td>
                    <td>{r.community_name || r.subdivision || r.neighborhood || r.mls_area || '—'}</td>
                    <td><span className="m-status" style={{ background: (STATUS_COLOR[r.status_normalized] || '#6a7a82') + '1c', color: STATUS_COLOR[r.status_normalized] || '#6a7a82' }}>{r.status_normalized}</span></td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <input className="m-taginput" placeholder="+ tag" value={r.tag || ''}
                        onChange={(e) => editTag(r, e.target.value)} onBlur={(e) => saveTag(r, e.target.value)} />
                    </td>
                    <td>{(r.list_names || []).map((name, j) => <span className="m-listbadge" key={j}>{name}</span>)}</td>
                    <td className="m-r">{fmtMoney(r.orig_list_price)}</td>
                    <td>{fmtDate(r.off_market_date)}</td>
                    <td className="m-r">—</td>
                    <td>{r.beds_total || '—'}/{r.baths_total || '—'}/{r.living_area ? Number(r.living_area).toLocaleString() : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          )}
        </div>

      {timelineKey && (
        <div className="m-modalbg" onClick={() => setTimelineKey('')}>
          <div className="m-modal" onClick={(e) => e.stopPropagation()}>
            <div className="m-modalhead">
              <div className="m-modalnav">
                <button className="m-navbtn" onClick={() => goToTimeline(-1)} disabled={timelineIndex <= 0} title="Previous">‹ Prev</button>
                <button className="m-navbtn" onClick={() => goToTimeline(1)} disabled={timelineIndex < 0 || timelineIndex >= sortedRows.length - 1} title="Next">Next ›</button>
              </div>
              <span>Listing history</span>
              <div className="m-modalright">
                {timelineProperty && (
                  <label className="m-modalselect">
                    <input type="checkbox" checked={selected.has(timelineProperty.group_key)} onChange={() => toggleSelect(timelineProperty.group_key)} />
                    Select
                  </label>
                )}
                <button className="m-modalclose" onClick={() => setTimelineKey('')}>✕</button>
              </div>
            </div>
            {timelineProperty && (
              <div className="m-modalproperty">
                <div className="m-modaladdrrow">
                  <div className="m-modaladdrgroup">
                    <div className="m-modaladdr">{timelineProperty.address}</div>
                    <button className="m-inlinebtn" onClick={() => {
                      navigator.clipboard?.writeText(timelineProperty.address || '');
                      setAddrCopied(true); setTimeout(() => setAddrCopied(false), 1500);
                    }}>{addrCopied ? 'Copied ✓' : 'Copy'}</button>
                    <button className="m-inlinebtn" onClick={() => setShowDetails((d) => !d)}>{showDetails ? 'Hide details' : 'Details'}</button>
                    <button className="m-inlinebtn" onClick={() => setAddingManualSale((v) => !v)}>{addingManualSale ? 'Cancel' : '+ Off-MLS sale'}</button>
                  </div>
                  <div className="m-modallinks">
                    {timelineProperty.address && (
                      <a className="m-mapsbtn" target="_blank" rel="noopener"
                        href={'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(timelineProperty.address)}>
                        📍 Google Maps
                      </a>
                    )}
                    {zillowUrl(timelineProperty.address, timelineProperty.postal_code) && (
                      <a className="m-mapsbtn" target="_blank" rel="noopener"
                        href={zillowUrl(timelineProperty.address, timelineProperty.postal_code)}>
                        🏠 Zillow
                      </a>
                    )}
                  </div>
                </div>
                <div className="m-modalsub">
                  {[timelineProperty.community_name || timelineProperty.subdivision || timelineProperty.neighborhood || timelineProperty.mls_area,
                    timelineProperty.beds_total && `${timelineProperty.beds_total} bd`,
                    timelineProperty.baths_total && `${timelineProperty.baths_total} ba`,
                    timelineProperty.living_area && `${Number(timelineProperty.living_area).toLocaleString()} sqft`]
                    .filter(Boolean).join(' · ')}
                </div>
                <div className="m-communityrow">
                  <span className="m-communitylabel">
                    Community: <b>{timelineProperty.community_name && timelineProperty.community_name !== 'No Community' ? timelineProperty.community_name : '—'}</b>
                  </span>
                  {timelineProperty.community_manual && <span className="m-manualbadge" title="Set by hand, not polygon-matched">manual</span>}
                  {!editingCommunity ? (
                    <button className="m-inlinebtn" onClick={() => {
                      setEditingCommunity(true);
                      setManualCommunityValue(timelineProperty.community_name && timelineProperty.community_name !== 'No Community' ? timelineProperty.community_name : '');
                      setManualCommunityMsg('');
                    }}>
                      {timelineProperty.community_name && timelineProperty.community_name !== 'No Community' ? 'Change' : 'Assign community'}
                    </button>
                  ) : <button className="m-inlinebtn" onClick={() => setEditingCommunity(false)}>Cancel</button>}
                  {timelineProperty.community_manual && !editingCommunity && (
                    <button className="m-inlinebtn" onClick={clearManualCommunity}>Clear</button>
                  )}
                </div>
                {(timelineProperty.elementary_school || timelineProperty.middle_school || timelineProperty.high_school) && (
                  <div className="m-communityrow">
                    <span className="m-communitylabel">
                      Schools: <b>{[timelineProperty.elementary_school, timelineProperty.middle_school, timelineProperty.high_school]
                        .filter((s) => s && s !== '').join(' · ') || '—'}</b>
                    </span>
                  </div>
                )}
                {editingCommunity && (
                  <div className="m-manualform">
                    <div className="m-manualhint">Pick an existing community or type a new one — for addresses that fall outside every drawn map shape.</div>
                    <div className="m-manualrow">
                      <input type="text" list="m-community-options" placeholder="Community name"
                        value={manualCommunityValue} onChange={(e) => setManualCommunityValue(e.target.value)} />
                      <datalist id="m-community-options">
                        {communityOptions.filter((c) => c && c !== 'No Community').map((c) => <option key={c} value={c} />)}
                      </datalist>
                      <button className="m-inlinebtn primary" onClick={saveManualCommunity} disabled={manualCommunityBusy}>{manualCommunityBusy ? 'Saving…' : 'Save'}</button>
                    </div>
                    {manualCommunityMsg && <div className="m-manualmsg">{manualCommunityMsg}</div>}
                  </div>
                )}
                {addingManualSale && (
                  <div className="m-manualform">
                    <div className="m-manualhint">Record a sale that never showed up on the MLS — this drops the property out of Prospects-only results.</div>
                    <div className="m-manualrow">
                      <TypedDateInput value={manualSaleDate} onChange={setManualSaleDate} title="Sale date" />
                      <input type="number" placeholder="Sale price (optional)" value={manualSalePrice} onChange={(e) => setManualSalePrice(e.target.value)} />
                      <button className="m-inlinebtn primary" onClick={saveManualSale} disabled={manualSaleBusy}>{manualSaleBusy ? 'Saving…' : 'Save'}</button>
                    </div>
                    {manualSaleMsg && <div className="m-manualmsg">{manualSaleMsg}</div>}
                  </div>
                )}
                {showDetails && (
                  <div className="m-detailsgrid">
                    <div><span>APN</span><b>{timelineProperty.apn_normalized || '—'}</b></div>
                    <div><span>Postal Code</span><b>{timelineProperty.postal_code || '—'}</b></div>
                    <div><span>Subdivision</span><b>{timelineProperty.subdivision || '—'}</b></div>
                    <div><span>Neighborhood</span><b>{timelineProperty.neighborhood || '—'}</b></div>
                    <div><span>MLS Area</span><b>{timelineProperty.mls_area || '—'}</b></div>
                    <div><span>Property Type</span><b>{timelineProperty.property_sub_type || '—'}</b></div>
                    <div><span>Year Built</span><b>{timelineProperty.year_built || '—'}</b></div>
                    <div><span>Lot Size</span><b>{timelineProperty.lot_size_sqft ? Number(timelineProperty.lot_size_sqft).toLocaleString() + ' sqft' : '—'}</b></div>
                  </div>
                )}
              </div>
            )}
            <div className="m-modalbody">
              {timelineLoading ? <p>Loading…</p> : timeline.length === 0 ? <p>No history found.</p> : (
                <div className="m-timeline">
                  {timeline.map((t) => {
                    const isManual = (t.mls_number || '').startsWith('MANUAL-');
                    return (
                    <div className="m-tlrow" key={t.id}>
                      <div className="m-tlstatus"><span className="m-status">{isManual ? 'off-mls sale' : t.status_normalized}</span></div>
                      <div className="m-tlbody">
                        <div className="m-tlmls">{isManual ? 'Manually added' : `MLS# ${t.mls_number}`}</div>
                        <div className="m-tldates">
                          {t.listing_contract_date && !isManual && <span>Listed {fmtDate(t.listing_contract_date)}</span>}
                          {t.off_market_date && <span>{isManual ? 'Sold' : 'Off-market'} {fmtDate(t.off_market_date)}</span>}
                          {t.close_date && !isManual && <span>Closed {fmtDate(t.close_date)}</span>}
                        </div>
                        <div className="m-tlprices">
                          {t.orig_list_price != null && <span>{isManual ? 'Price' : 'Orig'} {fmtMoney(t.orig_list_price)}</span>}
                          {t.close_price != null && !isManual && <span>Close {fmtMoney(t.close_price)}</span>}
                          {isManual && <button className="m-inlinebtn" onClick={() => removeManualSale(t.mls_number)}>Remove</button>}
                        </div>
                      </div>
                    </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ---- Google Map with status-colored pins ----
function MarketMap({ rows, mode, isStarred, onMarkerClick, selected, toggleSelect, drawnArea, onAreaChange }) {
  const ref = useRef(null);
  const [status, setStatus] = useState('loading'); // loading | ok | noauth
  const [drawingActive, setDrawingActive] = useState(false);
  const [drawPointCount, setDrawPointCount] = useState(0);

  // Read via refs inside the map effect below, which intentionally doesn't
  // rebuild on every selection toggle (that would reset pan/zoom each click).
  const selectedRef = useRef(selected);
  useEffect(() => { selectedRef.current = selected; }, [selected]);
  // Guards against building a second Map instance into the same div if the
  // load effect fires more than once for the same rows/mode (observed in
  // prod on the public share page: a stray second run clobbered the first,
  // working map's "ok" status back to "couldn't load").
  const builtRef = useRef(false);
  const toggleSelectRef = useRef(toggleSelect);
  useEffect(() => { toggleSelectRef.current = toggleSelect; }, [toggleSelect]);
  const onAreaChangeRef = useRef(onAreaChange);
  useEffect(() => { onAreaChangeRef.current = onAreaChange; }, [onAreaChange]);
  // Read inside the map-build effect (which can run again after a new search
  // changes rows, rebuilding the whole map) so an already-drawn area gets
  // re-materialized on the new map instead of visually disappearing.
  const drawnAreaRef = useRef(drawnArea);
  useEffect(() => { drawnAreaRef.current = drawnArea; }, [drawnArea]);
  // Every marker currently on the map, so a drawn/edited/cleared area can
  // show/hide pins by toggling marker.setMap(...) instead of rebuilding the
  // whole map (which would reset pan/zoom and kill the in-progress polygon).
  const markersRef = useRef([]);
  const applyAreaFilter = () => {
    const map = mapObjRef.current;
    if (!map) return;
    const area = drawnAreaRef.current;
    for (const { marker, lat, lng } of markersRef.current) {
      const visible = !area || area.length < 3 || pointInRing(lng, lat, area);
      marker.setMap(visible ? map : null);
    }
  };
  // Re-apply whenever the drawn area is set, edited, or cleared.
  useEffect(() => { applyAreaFilter(); }, [drawnArea]);
  // Google removed DrawingManager from the Maps JS API (v3.65+), so the
  // search-area polygon is built by hand: a plain Polygon whose path grows on
  // each map click, finished by the "Finish area" button. The polygon itself
  // persists across draws/clears independent of the main map-build effect
  // below (which never reruns for area changes — rows/mode are the only
  // real triggers).
  const polygonRef = useRef(null);
  const clickListenerRef = useRef(null);
  const drawPointsRef = useRef([]);
  const mapObjRef = useRef(null);

  const startDrawing = () => {
    if (!mapObjRef.current || typeof window === 'undefined') return;
    const g = window.google.maps;
    if (polygonRef.current) { polygonRef.current.setMap(null); polygonRef.current = null; }
    drawPointsRef.current = [];
    setDrawPointCount(0);
    setDrawingActive(true);
    const map = mapObjRef.current;
    const polygon = new g.Polygon({
      map, paths: [], editable: false, clickable: false,
      fillColor: '#296190', fillOpacity: 0.12, strokeColor: '#296190', strokeWeight: 2, zIndex: 5,
    });
    polygonRef.current = polygon;
    clickListenerRef.current = g.event.addListener(map, 'click', (e) => {
      drawPointsRef.current.push(e.latLng);
      polygon.setPath(drawPointsRef.current);
      setDrawPointCount(drawPointsRef.current.length);
    });
  };
  const cancelDrawing = () => {
    const g = window.google.maps;
    if (clickListenerRef.current) { g.event.removeListener(clickListenerRef.current); clickListenerRef.current = null; }
    if (polygonRef.current) { polygonRef.current.setMap(null); polygonRef.current = null; }
    drawPointsRef.current = [];
    setDrawPointCount(0);
    setDrawingActive(false);
  };
  const finishDrawing = () => {
    const g = window.google.maps;
    if (clickListenerRef.current) { g.event.removeListener(clickListenerRef.current); clickListenerRef.current = null; }
    setDrawingActive(false);
    const polygon = polygonRef.current;
    if (!polygon || drawPointsRef.current.length < 3) { cancelDrawing(); return; }
    polygon.setOptions({ editable: true, clickable: true });
    const emitArea = () => {
      const ring = polygon.getPath().getArray().map((ll) => [ll.lng(), ll.lat()]);
      onAreaChangeRef.current?.(ring);
    };
    emitArea();
    g.event.addListener(polygon.getPath(), 'set_at', emitArea);
    g.event.addListener(polygon.getPath(), 'insert_at', emitArea);
    g.event.addListener(polygon.getPath(), 'remove_at', emitArea);
  };
  const clearArea = () => {
    if (polygonRef.current) { polygonRef.current.setMap(null); polygonRef.current = null; }
    setDrawingActive(false);
    onAreaChangeRef.current?.(null);
  };
  // Clearing the area from outside the map (the result bar's chip) still
  // needs to remove this component's own polygon overlay.
  useEffect(() => {
    if (!drawnArea && polygonRef.current) {
      polygonRef.current.setMap(null);
      polygonRef.current = null;
      setDrawingActive(false);
    }
  }, [drawnArea]);

  // Multiple units in the same building (e.g. a condo complex) all geocode to
  // the same street-level point, which stacks their pins exactly on top of
  // each other and hides all but one. Spread any such group into a small
  // circle around that shared point so every property gets its own visible,
  // clickable pin — same technique mapping tools call "spiderfying."
  const pts = useMemo(() => {
    const raw = rows.filter((r) => r.lat && r.lng);
    const groups = new Map();
    for (const r of raw) {
      const key = `${Number(r.lat).toFixed(5)},${Number(r.lng).toFixed(5)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    const out = [];
    for (const group of groups.values()) {
      if (group.length === 1) {
        out.push({ ...group[0], _lat: Number(group[0].lat), _lng: Number(group[0].lng) });
        continue;
      }
      const baseLat = Number(group[0].lat), baseLng = Number(group[0].lng);
      const metersPerDegLat = 111320;
      const metersPerDegLng = 111320 * Math.cos((baseLat * Math.PI) / 180);
      const radiusMeters = 9 + Math.min(group.length, 14);
      group.forEach((r, i) => {
        const angle = (2 * Math.PI * i) / group.length;
        out.push({
          ...r,
          _lat: baseLat + (radiusMeters * Math.sin(angle)) / metersPerDegLat,
          _lng: baseLng + (radiusMeters * Math.cos(angle)) / metersPerDegLng,
        });
      });
    }
    return out;
  }, [rows]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!MAPS_KEY) { setStatus('noauth'); return; }
    // No early return for an empty pts list — the map still loads (centered on
    // the default area below) so a search area can be drawn before any search
    // has even run, or while nothing geocoded yet matches.

    let cancelled = false;
    window.gm_authFailure = () => { if (!cancelled) setStatus('noauth'); };

    // Same official async bootstrap as the Comps map (app/comps/[slug]/page.js) —
    // loads google.maps.importLibrary once, reused if this script tag already exists.
    const ensureLoader = () => new Promise((resolve, reject) => {
      if (window.google && window.google.maps && window.google.maps.importLibrary) { resolve(); return; }
      const existing = document.getElementById('gmaps-js');
      if (existing) { existing.addEventListener('load', () => resolve()); existing.addEventListener('error', reject); return; }
      (function (g) {
        var h, a, k, p = 'The Google Maps JavaScript API', c = 'google', l = 'importLibrary', q = '__ib__', m = document, b = window;
        b = b[c] || (b[c] = {});
        var d = b.maps || (b.maps = {}), r = new Set(), e = new URLSearchParams(), u = function () {
          return h || (h = new Promise(function (f, n) {
            a = m.createElement('script'); a.id = 'gmaps-js';
            e.set('libraries', [...r] + '');
            e.set('key', MAPS_KEY);
            a.src = 'https://maps.' + c + 'apis.com/maps/api/js?' + e;
            a.onerror = function () { n(Error(p + ' could not load.')); };
            a.onload = function () { f(); };
            m.head.append(a);
          }));
        };
        d[l] ? 0 : d[l] = function (f) { for (var _ = arguments.length, n = new Array(_ > 1 ? _ - 1 : 0), x = 1; x < _; x++) n[x - 1] = arguments[x]; return r.add(f) && u().then(function () { return d[l].apply(d, [f, ...n]); }); };
      })({});
      const check = setInterval(() => { if (window.google && window.google.maps && window.google.maps.importLibrary) { clearInterval(check); resolve(); } }, 50);
      setTimeout(() => { clearInterval(check); if (!(window.google && window.google.maps && window.google.maps.importLibrary)) reject(Error('timeout')); }, 8000);
    });

    // The container div is always mounted, but on some production loads its
    // ref hasn't committed yet by the time these awaits resolve — seen live
    // as "Expected mapDiv ... but was passed undefined." Poll briefly for it
    // instead of giving up on the first check.
    const waitForRef = () => new Promise((resolve) => {
      if (ref.current) { resolve(true); return; }
      let tries = 0;
      const iv = setInterval(() => {
        tries++;
        if (ref.current) { clearInterval(iv); resolve(true); }
        else if (tries > 40) { clearInterval(iv); resolve(false); }
      }, 50);
    });

    (async () => {
      try {
        await ensureLoader();
        const { Map, InfoWindow } = await window.google.maps.importLibrary('maps');
        const { Marker } = await window.google.maps.importLibrary('marker');
        const refReady = await waitForRef();
        if (cancelled || !refReady || !ref.current || builtRef.current) return;
        builtRef.current = true;
        const g = window.google.maps;
        const map = new Map(ref.current, {
          mapTypeId: 'roadmap', mapTypeControl: true, streetViewControl: false, fullscreenControl: true,
        });
        mapObjRef.current = map;
        const bounds = new g.LatLngBounds();
        const info = new InfoWindow();
        // The InfoWindow's content is a raw HTML string, so its checkbox needs
        // a real DOM listener wired up after each render — `currentRow` tracks
        // which property the open popup belongs to.
        let currentRow = null;
        g.event.addListener(info, 'domready', () => {
          if (!currentRow) return;
          const cb = document.getElementById('ms-pin-cb');
          if (!cb) return;
          cb.checked = selectedRef.current.has(currentRow.group_key);
          cb.onclick = (e) => { e.stopPropagation(); toggleSelectRef.current(currentRow.group_key); };
        });
        markersRef.current = [];
        pts.forEach((r) => {
          const pos = { lat: r._lat, lng: r._lng };
          bounds.extend(pos);
          const rowStatus = mode === 'prospects' ? r.last_status : r.status_normalized;
          const color = STATUS_COLOR[rowStatus] || '#6a7a82';
          const starred = isStarred(r);
          const marker = new Marker({
            position: pos, map, title: r.address,
            icon: { path: g.SymbolPath.CIRCLE, scale: starred ? 11 : 8, fillColor: starred ? GOLD : color, fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2 },
          });
          markersRef.current.push({ marker, lat: r._lat, lng: r._lng });
          // Hover shows a quick preview with a select checkbox (handy for
          // building a list straight off the map); click opens the full
          // history modal, same as a table row's click.
          marker.addListener('mouseover', () => {
            currentRow = r;
            const price = fmtMoney(mode === 'prospects' ? r.last_list_price : r.orig_list_price);
            const checked = selectedRef.current.has(r.group_key) ? 'checked' : '';
            info.setContent(
              '<div style="font-family:Jost,sans-serif;max-width:220px;color:#1c2b33">' +
              '<label style="display:flex;align-items:center;gap:7px;cursor:pointer;margin-bottom:4px">' +
              '<input type="checkbox" id="ms-pin-cb" ' + checked + ' />' +
              '<span style="font-weight:700;font-size:15px">' + (r.address || '') + '</span>' +
              '</label>' +
              '<div style="font-size:14px;font-weight:600;margin:2px 0 4px">' + price + '</div>' +
              '<div style="font-size:12px;color:#6a7a82">' + [rowStatus, r.community_name || r.subdivision || r.neighborhood].filter(Boolean).join(' · ') + '</div>' +
              (r.tag ? '<div style="font-size:11.5px;color:#296190;margin-top:4px">#' + r.tag + '</div>' : '') +
              '</div>'
            );
            info.open(map, marker);
          });
          marker.addListener('click', () => onMarkerClick(r.group_key));
        });
        if (pts.length) {
          map.fitBounds(bounds, 60);
          g.event.addListenerOnce(map, 'idle', () => { if (pts.length === 1) map.setZoom(15); });
        } else {
          // Nothing to fit to yet (no search run, or nothing plottable) —
          // center on the general service area so there's still a useful
          // map to draw a search area on.
          map.setCenter(DEFAULT_CENTER);
          map.setZoom(12);
        }

        // Re-materialize an already-drawn area (e.g. drawn before this search
        // ran) onto the freshly built map, same editable style as a polygon
        // that just finished drawing.
        if (drawnAreaRef.current && drawnAreaRef.current.length >= 3) {
          const polygon = new g.Polygon({
            map, paths: drawnAreaRef.current.map(([lng, lat]) => ({ lat, lng })),
            editable: true, clickable: true,
            fillColor: '#296190', fillOpacity: 0.12, strokeColor: '#296190', strokeWeight: 2, zIndex: 5,
          });
          polygonRef.current = polygon;
          const emitArea = () => {
            const ring = polygon.getPath().getArray().map((ll) => [ll.lng(), ll.lat()]);
            onAreaChangeRef.current?.(ring);
          };
          g.event.addListener(polygon.getPath(), 'set_at', emitArea);
          g.event.addListener(polygon.getPath(), 'insert_at', emitArea);
          g.event.addListener(polygon.getPath(), 'remove_at', emitArea);
        }
        applyAreaFilter();

        if (!cancelled) setStatus('ok');
      } catch (e) {
        console.error('market map load error', e);
        if (!cancelled) setStatus('noauth');
      }
    })();

    return () => { cancelled = true; builtRef.current = false; };
  }, [rows, mode]);

  return (
    <div className="m-mapwrap">
      {status === 'ok' && (
        <div className="m-drawctrl">
          {drawingActive ? (
            <>
              <span className="m-drawhint">Click points to outline an area ({drawPointCount} so far)</span>
              <button type="button" className="m-drawbtn" onClick={finishDrawing} disabled={drawPointCount < 3}>Finish area</button>
              <button type="button" className="m-drawbtn secondary" onClick={cancelDrawing}>Cancel</button>
            </>
          ) : drawnArea ? (
            <button type="button" className="m-drawbtn" onClick={clearArea}>Clear drawn area</button>
          ) : (
            <button type="button" className="m-drawbtn" onClick={startDrawing}>Draw search area</button>
          )}
        </div>
      )}
      <div ref={ref} className="m-map" style={{ display: status === 'ok' || status === 'loading' ? 'block' : 'none' }} />
      {status === 'noauth' && <div className="m-mapmsg">The map could not load — check the Google Maps key and billing.</div>}
    </div>
  );
}

const css = `
  .m-wrap { max-width: 1300px; margin: 0 auto; padding: 24px 18px 60px; font-family: 'Jost',system-ui,sans-serif; color: #1c2b33; }
  .m-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 18px; flex-wrap: wrap; gap: 10px; }
  .m-head h1 { font-family: 'Cormorant Garamond',serif; font-size: 30px; margin: 0; }
  .m-headright { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
  .m-link { color: #296190; text-decoration: none; font-size: 14px; }
  .m-link.on { color: #1a2630; font-weight: 700; cursor: default; }
  .m-me { font-size: 13px; color: #6a7a82; }
  .m-uploadbtn { padding: 8px 15px; background: #296190; color: #fff; border: 0; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 13px; font-weight: 600; cursor: pointer; }
  .m-uploadbtn:hover { background: #21506f; }
  .m-tabs { display: flex; gap: 8px; margin-bottom: 20px; border-bottom: 1px solid #e6e9ec; }
  .m-tab { background: none; border: 0; border-bottom: 2px solid transparent; padding: 10px 4px; margin-right: 18px; font-family: 'Jost',sans-serif; font-size: 15px; font-weight: 600; color: #6a7a82; cursor: pointer; }
  .m-tab.on { color: #296190; border-bottom-color: #296190; }

  .m-uploadname { width: 100%; max-width: 420px; padding: 10px 13px; border: 1px solid #d5dbdf; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 14px; margin-bottom: 14px; display: block; }
  .m-dropzone { border: 2px dashed #bcd2e4; border-radius: 12px; padding: 46px 20px; text-align: center; background: #f5f9fc; cursor: pointer; transition: border-color .15s, background .15s; }
  .m-dropzone.over { border-color: #296190; background: #eaf2fa; }
  .m-dropzone.disabled { cursor: default; opacity: .55; }
  .m-pasthead { font-family: 'Cormorant Garamond',serif; font-size: 20px; margin: 28px 0 12px; }
  .m-droptitle { font-family: 'Cormorant Garamond',serif; font-size: 22px; margin: 0 0 6px; color: #1c2b33; }
  .m-dropsub { font-size: 13.5px; color: #6a7a82; margin: 0; }
  .m-results { display: flex; flex-direction: column; gap: 10px; margin-top: 20px; }
  .m-result { background: #fff; border: 1px solid #e6e9ec; border-left: 3px solid #296190; border-radius: 8px; padding: 14px 16px; }
  .m-result.err { border-left-color: #8a2020; }
  .m-resultname { font-weight: 600; font-size: 14px; margin-bottom: 6px; }
  .m-resultstat { font-size: 13px; color: #6a7a82; }
  .m-resultgrid { display: flex; gap: 16px; flex-wrap: wrap; font-size: 13px; color: #4a5a62; }
  .m-resultgrid b { color: #1c2b33; }

  .m-toggle { display: flex; gap: 8px; margin-bottom: 16px; }
  .m-togglebtn { padding: 9px 18px; border: 1px solid #d5dbdf; background: #fff; border-radius: 20px; font-family: 'Jost',sans-serif; font-size: 13.5px; font-weight: 600; color: #4a5a62; cursor: pointer; }
  .m-togglebtn.on { background: #296190; border-color: #296190; color: #fff; }
  .m-filters { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; align-items: center; }
  .m-filters input, .m-filters select { padding: 9px 11px; border: 1px solid #d5dbdf; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 13.5px; background: #fff; }
  .m-filters input[placeholder*="Address"], .m-filters input[placeholder*="Community"] { flex: 1; min-width: 180px; }
  .m-multiselect { position: relative; }
  .m-multiselectbtn { display: flex; align-items: center; gap: 6px; padding: 9px 11px; border: 1px solid #d5dbdf; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 13.5px; background: #fff; color: #1c2b33; cursor: pointer; white-space: nowrap; }
  .m-multiselectbtn.on { border-color: #296190; color: #296190; background: #eaf2fa; }
  .m-multiselectcaret { font-size: 10px; color: #9aa4ab; }
  .m-multiselectpanel { position: absolute; top: calc(100% + 4px); left: 0; z-index: 10; min-width: 200px; max-height: 260px; overflow-y: auto; background: #fff; border: 1px solid #d5dbdf; border-radius: 8px; box-shadow: 0 8px 24px rgba(20,40,60,.14); padding: 6px; display: flex; flex-direction: column; }
  .m-multiselectopt { display: flex; align-items: center; gap: 8px; padding: 7px 8px; font-size: 13px; color: #1c2b33; cursor: pointer; border-radius: 5px; white-space: nowrap; }
  .m-multiselectopt:hover { background: #f5f9fc; }
  .m-multiselectopt input { cursor: pointer; }
  .m-multiselectclear { align-self: flex-end; background: none; border: 0; color: #296190; font-family: 'Jost',sans-serif; font-size: 11.5px; font-weight: 600; cursor: pointer; padding: 2px 6px; margin-bottom: 2px; }
  .m-multiselectsearch { position: sticky; top: 0; z-index: 1; width: 100%; box-sizing: border-box; padding: 7px 8px; margin-bottom: 4px; border: 1px solid #d5dbdf; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 13px; background: #fff; }
  .m-multiselectempty { padding: 8px; font-size: 12.5px; color: #9aa4ab; }
  .m-datefield { display: flex; flex-direction: column; gap: 3px; }
  .m-datelabel { font-size: 10.5px; font-weight: 700; letter-spacing: .04em; text-transform: uppercase; color: #8a9aa2; }
  .m-daterange { display: flex; align-items: center; gap: 6px; }
  .m-daterange span { font-size: 12.5px; color: #9aa4ab; }
  .m-typeddate { display: inline-flex; align-items: center; gap: 2px; border: 1px solid #d5dbdf; border-radius: 6px; padding: 7px 8px; background: #fff; }
  .m-typeddate span { color: #c5ccd1; font-size: 12px; }
  .m-typeddate input { border: 0; padding: 0; font-family: 'Jost',sans-serif; font-size: 13.5px; background: transparent; text-align: center; }
  .m-typeddate input:focus { outline: none; }
  .m-datemm, .m-datedd { width: 22px; }
  .m-dateyy { width: 38px; }
  .m-dateclear { background: none; border: 0; cursor: pointer; font-size: 12px; color: #9aa4ab; padding: 2px 4px; }
  .m-dateclear:hover { color: #8a2020; }
  .m-searchbtn { padding: 9px 18px; background: #296190; color: #fff; border: 0; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 13.5px; font-weight: 600; cursor: pointer; }
  .m-searchbtn:disabled { opacity: .6; cursor: default; }
  .m-resetbtn { padding: 9px 16px; background: #fff; color: #6a7a82; border: 1px solid #d5dbdf; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 13.5px; font-weight: 600; cursor: pointer; }
  .m-resetbtn:hover { border-color: #b8c0c5; color: #4a5a62; }
  .m-zipinput { width: 150px; }
  .m-exportbtn { padding: 9px 16px; background: #1c5b34; color: #fff; border: 0; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 13.5px; font-weight: 600; cursor: pointer; }

  .m-resultbar { display: flex; align-items: center; justify-content: space-between; margin-bottom: 10px; }
  .m-resultcount { font-size: 13px; color: #6a7a82; }
  .m-areachip { display: inline-flex; align-items: center; gap: 6px; margin-left: 10px; background: #eaf2fa; color: #296190; font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 12px; }
  .m-areachip button { background: none; border: 0; color: #296190; cursor: pointer; font-size: 12px; padding: 0; line-height: 1; }
  .m-viewtoggle { display: flex; gap: 4px; background: #eef1f3; border-radius: 8px; padding: 3px; }
  .m-viewbtn { padding: 6px 14px; border: 0; background: none; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 12.5px; font-weight: 600; color: #6a7a82; cursor: pointer; }
  .m-viewbtn.on { background: #fff; color: #296190; box-shadow: 0 1px 3px rgba(20,40,60,.12); }
  .m-geocodebar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; background: #fdf3da; border: 1px solid #f0e2b8; border-radius: 8px; padding: 10px 14px; margin-bottom: 12px; font-size: 13px; color: #6a5215; }
  .m-geocodebtns { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .m-geocodebtn { padding: 7px 14px; background: #296190; color: #fff; border: 0; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 12.5px; font-weight: 600; cursor: pointer; white-space: nowrap; }
  .m-geocodebtn:disabled { opacity: .55; cursor: default; }
  .m-geocodebtn.secondary { background: #fff; color: #6a5215; border: 1px solid #e3cf8f; }
  .m-kmlrow { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
  .m-mapwrap { position: relative; border: 1px solid #e6e9ec; border-radius: 8px; overflow: hidden; background: #fff; }
  .m-drawctrl { position: absolute; top: 10px; left: 10px; z-index: 6; display: flex; align-items: center; gap: 8px; background: #fff; border-radius: 6px; box-shadow: 0 2px 8px rgba(20,40,60,.18); padding: 6px 8px; }
  .m-drawbtn { padding: 7px 13px; background: #296190; color: #fff; border: 0; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 12.5px; font-weight: 600; cursor: pointer; white-space: nowrap; }
  .m-drawbtn:hover { background: #21506f; }
  .m-drawbtn:disabled { opacity: .5; cursor: default; }
  .m-drawbtn.secondary { background: #eef1f3; color: #4a5a62; }
  .m-drawbtn.secondary:hover { background: #e2e7ea; }
  .m-drawhint { font-size: 12px; color: #4a5a62; white-space: nowrap; }
  .m-map { width: 100%; height: 520px; }
  .m-mapmsg { padding: 40px 20px; text-align: center; color: #6a7a82; font-size: 13.5px; }
  .m-tablewrap { overflow-x: auto; border: 1px solid #e6e9ec; border-radius: 8px; background: #fff; box-shadow: 0 4px 16px rgba(20,40,60,.04); }
  .m-table { border-collapse: collapse; width: 100%; font-size: 13px; }
  .m-table th { background: #eef2f5; text-align: left; padding: 11px 12px; font-size: 11.5px; font-weight: 700; color: #3a4a52; text-transform: uppercase; letter-spacing: .03em; border-bottom: 1px solid #dde3e7; white-space: nowrap; position: sticky; top: 0; z-index: 1; }
  .m-table th.m-r, .m-table td.m-r { text-align: right; }
  .m-table th.m-sortable { cursor: pointer; user-select: none; }
  .m-table th.m-sortable:hover { color: #296190; }
  .m-table th + th, .m-table td + td { border-left: 1px solid #f0f3f5; }
  .m-table td { border-bottom: 1px solid #f0f3f5; padding: 11px 12px; white-space: nowrap; }
  .m-table tbody tr:nth-child(even) { background: #fafbfc; }
  .m-clickrow { cursor: pointer; }
  .m-clickrow:hover { background: #eef5fb !important; }
  .m-addr { font-weight: 600; color: #1c2b33; }
  .m-flag { margin-left: 6px; color: #b26a00; }
  .m-status { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .02em; padding: 3px 9px; border-radius: 10px; }
  .m-dim { color: #9aa4ab; font-size: 12px; }
  .m-empty { text-align: center; color: #6a7a82; padding: 24px; }
  .m-listsview { margin-top: 4px; }
  .m-listsgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 12px; }
  .m-listcard { background: #fff; border: 1px solid #e6e9ec; border-radius: 10px; padding: 16px; cursor: pointer; transition: box-shadow .15s, border-color .15s; }
  .m-listcard:hover { border-color: #296190; box-shadow: 0 4px 14px rgba(20,40,60,.08); }
  .m-listcardname { font-weight: 700; font-size: 15px; color: #1c2b33; margin-bottom: 4px; }
  .m-listcardmeta { font-size: 12.5px; color: #6a7a82; }
  .m-backbtn { background: none; border: 0; color: #296190; font-family: 'Jost',sans-serif; font-size: 13.5px; cursor: pointer; padding: 0; margin-bottom: 14px; }
  .m-listhead { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; }
  .m-listhead h2 { font-family: 'Cormorant Garamond',serif; font-size: 24px; margin: 0; }
  .m-listcount { font-size: 15px; color: #9aa4ab; font-weight: 400; }
  .m-listrename { display: flex; gap: 8px; align-items: center; }
  .m-listrename input { padding: 7px 10px; border: 1px solid #d5dbdf; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 15px; }
  .m-listrename button { padding: 6px 12px; border: 1px solid #d5dbdf; background: #fff; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 12.5px; cursor: pointer; }
  .m-listactions { display: flex; gap: 8px; }
  .m-listactbtn { padding: 7px 13px; border: 1px solid #d5dbdf; background: #fff; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 12.5px; font-weight: 600; color: #4a5a62; cursor: pointer; }
  .m-listactbtn:hover { border-color: #296190; color: #296190; }
  .m-listactbtn.danger:hover { border-color: #8a2020; color: #8a2020; }
  .m-listactbtn:disabled { opacity: .5; cursor: default; }
  .m-sharepanel { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; background: #eaf2fa; border: 1px solid #bcd2e4; border-radius: 8px; padding: 10px 14px; margin-bottom: 14px; }
  .m-shareinput { flex: 1; min-width: 220px; padding: 7px 10px; border: 1px solid #d5dbdf; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 12.5px; background: #fff; color: #1c2b33; }
  .m-removebtn { background: none; border: 0; color: #8a2020; font-family: 'Jost',sans-serif; font-size: 12px; cursor: pointer; opacity: .7; }
  .m-removebtn:hover { opacity: 1; text-decoration: underline; }
  .m-checkcol { width: 32px; text-align: center !important; padding: 6px !important; }
  .m-starcol { width: 36px; text-align: center !important; padding: 6px !important; }
  .m-selectbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; background: #eaf2fa; border: 1px solid #bcd2e4; border-radius: 8px; padding: 10px 14px; margin-bottom: 12px; font-size: 13px; }
  .m-selectbar select, .m-selectbar input { padding: 7px 9px; border: 1px solid #d5dbdf; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 12.5px; background: #fff; }
  .m-selectcount { font-weight: 700; color: #1c2b33; white-space: nowrap; }
  .m-selectorsep { color: #9aa4ab; font-size: 12px; }
  .m-addlistbtn { padding: 7px 14px; background: #296190; color: #fff; border: 0; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 12.5px; font-weight: 600; cursor: pointer; white-space: nowrap; }
  .m-addlistbtn:disabled { opacity: .5; cursor: default; }
  .m-addlistbtn.quick { background: #1c5b34; }
  .m-selectmsg { color: #1c5b34; font-weight: 600; }
  .m-clearselectbtn { background: none; border: 0; color: #6a7a82; font-family: 'Jost',sans-serif; font-size: 12.5px; cursor: pointer; text-decoration: underline; margin-left: auto; }
  .m-starbtn { background: none; border: 0; cursor: pointer; font-size: 16px; color: #d5dbdf; padding: 2px; line-height: 1; }
  .m-starbtn.on { color: #e0a800; }
  .m-starbtn:hover { color: #b8860b; }
  .m-taginput { width: 100px; padding: 5px 7px; border: 1px solid #e6e9ec; border-radius: 5px; font-family: 'Jost',sans-serif; font-size: 12.5px; background: #fafbfc; }
  .m-taginput:focus { outline: none; border-color: #296190; background: #fff; }
  .m-listbadge { display: inline-block; background: #eaf2fa; color: #296190; font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 10px; margin: 1px 3px 1px 0; white-space: nowrap; }

  .m-modalbg { position: fixed; inset: 0; background: rgba(20,30,38,.55); display: flex; align-items: center; justify-content: center; z-index: 100; padding: 24px; }
  .m-modal { background: #fff; border-radius: 10px; width: 100%; max-width: 560px; max-height: 80vh; display: flex; flex-direction: column; overflow: hidden; box-shadow: 0 20px 60px rgba(0,0,0,.3); }
  .m-modalhead { display: flex; align-items: center; justify-content: space-between; padding: 14px 18px; border-bottom: 1px solid #e6e9ec; font-weight: 600; gap: 10px; }
  .m-modalclose { background: none; border: 0; cursor: pointer; font-size: 16px; color: #6a7a82; }
  .m-modalright { display: flex; align-items: center; gap: 12px; }
  .m-modalselect { display: flex; align-items: center; gap: 5px; font-size: 12.5px; font-weight: 600; color: #4a5a62; cursor: pointer; user-select: none; }
  .m-modalselect input { cursor: pointer; }
  .m-modalnav { display: flex; gap: 6px; }
  .m-navbtn { background: none; border: 1px solid #d5dbdf; border-radius: 6px; padding: 5px 10px; font-family: 'Jost',sans-serif; font-size: 12px; font-weight: 600; color: #4a5a62; cursor: pointer; }
  .m-navbtn:hover:not(:disabled) { border-color: #296190; color: #296190; }
  .m-navbtn:disabled { opacity: .35; cursor: default; }
  .m-modalproperty { padding: 12px 18px; background: #f5f9fc; border-bottom: 1px solid #e6e9ec; }
  .m-modaladdrrow { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .m-modaladdrgroup { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .m-modaladdr { font-weight: 700; font-size: 15px; color: #1c2b33; }
  .m-inlinebtn { background: none; border: 0; color: #b8341f; font-family: 'Jost',sans-serif; font-size: 12.5px; font-weight: 600; cursor: pointer; padding: 0; }
  .m-inlinebtn:hover { text-decoration: underline; }
  .m-inlinebtn:disabled { opacity: .5; cursor: default; text-decoration: none; }
  .m-inlinebtn.primary { color: #1c5b34; }
  .m-manualform { margin-top: 10px; padding: 10px 12px; background: #fff; border: 1px solid #bcd2e4; border-radius: 8px; }
  .m-manualhint { font-size: 12px; color: #6a7a82; margin-bottom: 8px; }
  .m-manualrow { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .m-manualrow input[type="number"], .m-manualrow input[type="text"] { padding: 7px 9px; border: 1px solid #d5dbdf; border-radius: 6px; font-family: 'Jost',sans-serif; font-size: 13px; width: 200px; }
  .m-manualmsg { font-size: 12px; color: #8a2020; margin-top: 6px; }
  .m-communityrow { display: flex; align-items: center; gap: 8px; margin-top: 6px; }
  .m-communitylabel { font-size: 12.5px; color: #6a7a82; }
  .m-communitylabel b { color: #1c2b33; }
  .m-manualbadge { font-size: 10.5px; font-weight: 600; color: #8a6a1c; background: #fdf3da; border: 1px solid #e9d59c; border-radius: 4px; padding: 1px 6px; text-transform: uppercase; letter-spacing: .02em; }
  .m-modallinks { display: flex; gap: 8px; }
  .m-mapsbtn { font-size: 12.5px; font-weight: 600; color: #296190; text-decoration: none; white-space: nowrap; border: 1px solid #bcd2e4; border-radius: 6px; padding: 5px 10px; }
  .m-mapsbtn:hover { background: #eaf2fa; }
  .m-detailsgrid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 16px; margin-top: 12px; padding-top: 12px; border-top: 1px dashed #dde3e7; }
  .m-detailsgrid div { display: flex; justify-content: space-between; font-size: 12.5px; padding: 3px 0; border-bottom: 1px solid #eef1f3; }
  .m-detailsgrid span { color: #9aa4ab; } .m-detailsgrid b { color: #1c2b33; font-weight: 600; }
  .m-modalsub { font-size: 12.5px; color: #6a7a82; margin-top: 2px; }
  .m-modalbody { padding: 16px 18px; overflow-y: auto; }
  .m-timeline { display: flex; flex-direction: column; gap: 12px; }
  .m-tlrow { display: flex; gap: 12px; padding-bottom: 12px; border-bottom: 1px solid #f0f3f5; }
  .m-tlbody { flex: 1; }
  .m-tlmls { font-size: 13px; font-weight: 600; margin-bottom: 4px; }
  .m-tldates, .m-tlprices { display: flex; gap: 10px; flex-wrap: wrap; font-size: 12.5px; color: #6a7a82; }
  .m-tlprices { margin-top: 2px; }
`;
