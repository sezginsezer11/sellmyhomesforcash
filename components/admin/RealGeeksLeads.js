'use client';

import { Fragment, useState, useEffect, useRef, useCallback } from 'react';
// The same six columns the Main Database writes, so one mail drop can be built
// out of parcels and leads together without reconciling two shapes.
import { mailingRow, mailingCsv, isMailable } from '../../lib/mailing-csv';

// ===== Real Geeks leads, as components =====
//
// Mounted twice: on /admin/realgeeks as its own page, and as two tabs inside
// the Main Database, where the point is to see a lead beside the parcel it
// matches. One copy, so the two can never drift apart.
//
// Each component carries its own <style>, so it works wherever it is mounted
// rather than depending on the page around it having the rg- rules.

const EMPTY = {
  q: '', address: '', zip: '', cities: [], statuses: [], urgencies: [],
  types: [], sources: [], agents: [], areas: [], timeframes: [], homeTypes: [],
  tags: [], tagMode: 'any', priceMin: '', priceMax: '',
  activeFrom: '', activeTo: '', hasEmail: '', hasPhone: '', contactable: false,
  // '' any, 'yes' matched to a parcel in the Main Database, 'no' not matched
  match: '',
};

const fmtNum = (n) => (n == null ? '—' : Number(n).toLocaleString());
const fmtMoney = (n) => (n == null ? '—' : '$' + Number(n).toLocaleString());
const fmtDate = (v) => (v ? new Date(v).toLocaleDateString() : '—');
const fmtWhen = (v) => (v ? new Date(v).toLocaleString() : '—');

// "(858) 755-2305" from "8587552305", left alone if it is anything else.
const fmtPhone = (v) => {
  const d = (v || '').replace(/\D/g, '');
  if (d.length === 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  if (d.length === 11 && d[0] === '1') return `(${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}`;
  return v || '—';
};

const fullName = (l) => [l.first_name, l.last_name].filter(Boolean).join(' ') || '—';

// Hot reads as urgent, cold as dormant. Anything Real Geeks sends that isn't
// one of these keeps the neutral colour rather than being forced into a band.
const URGENCY_CLASS = { hot: 'hot', warm: 'warm', cold: 'cold' };

const SHOWN_TAGS = 3;

// Typed date entry, three boxes — the same as the Off Market and Main Database
// searches, because a picker is slower than typing a date you already know.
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
    <span className="rg-typeddate" title={title}>
      <input className="rg-datemm" placeholder="MM" inputMode="numeric" maxLength={2} value={m}
        onChange={(e) => { const v = e.target.value.replace(/\D/g, '').slice(0, 2); setM(v); if (v.length === 2) dRef.current?.focus(); }}
        onBlur={() => commit(m, d, y)} />
      <span>/</span>
      <input ref={dRef} className="rg-datedd" placeholder="DD" inputMode="numeric" maxLength={2} value={d}
        onChange={(e) => { const v = e.target.value.replace(/\D/g, '').slice(0, 2); setD(v); if (v.length === 2) yRef.current?.focus(); }}
        onBlur={() => commit(m, d, y)} />
      <span>/</span>
      <input ref={yRef} className="rg-dateyy" placeholder="YYYY" inputMode="numeric" maxLength={4} value={y}
        onChange={(e) => { const v = e.target.value.replace(/\D/g, '').slice(0, 4); setY(v); }}
        onBlur={() => commit(m, d, y)} />
    </span>
  );
}

// Checkbox list in a popover — several statuses or tags at once, which a
// <select> can't do without becoming a multi-line box.
function MultiSelect({ placeholder, options, selected, onChange, pending }) {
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
    : selected.length === 1 ? selected[0]
    : `${bareLabel} (${selected.length})`;

  const shown = search.trim()
    ? options.filter((o) => o.label.toLowerCase().includes(search.trim().toLowerCase()))
    : options;

  return (
    <div className="rg-multiselect" ref={ref}>
      <button type="button" className={'rg-multiselectbtn' + (selected.length ? ' on' : '')} onClick={() => setOpen((o) => !o)}>
        {label}<span className="rg-multiselectcaret">▾</span>
      </button>
      {open && (
        <div className="rg-multiselectpanel">
          {options.length === 0 && <div className="rg-multiselectempty">{pending ? 'Loading…' : 'No options.'}</div>}
          {options.length > 5 && (
            <input ref={searchRef} type="text" className="rg-multiselectsearch" placeholder="Type to search…"
              value={search} onChange={(e) => setSearch(e.target.value)} onClick={(e) => e.stopPropagation()} />
          )}
          {selected.length > 0 && <button type="button" className="rg-multiselectclear" onClick={() => onChange([])}>Clear</button>}
          {shown.length === 0 && options.length > 0 && <div className="rg-multiselectempty">No matches.</div>}
          {shown.map((o) => (
            <label key={o.value} className="rg-multiselectopt">
              <input type="checkbox" checked={selected.includes(o.value)} onChange={() => toggle(o.value)} />
              {o.label}
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

function Th({ sortKey, label, cls, sort, dir, onSort, sortable }) {
  const can = sortKey && sortable.includes(sortKey);
  const className = [cls, can ? 'rg-sortable' : null].filter(Boolean).join(' ') || undefined;
  if (!can) return <th className={className}>{label}</th>;
  const on = sort === sortKey;
  return (
    <th className={className} aria-sort={on ? (dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className={'rg-sortbtn' + (on ? ' on' : '')} onClick={() => onSort(sortKey)}>
        {label}{on ? <span className="rg-arrow">{dir === 'asc' ? '▲' : '▼'}</span> : null}
      </button>
    </th>
  );
}

export function RealGeeksLeads({ token, compact = false }) {
  const [form, setForm] = useState(EMPTY);        // what the boxes hold
  const [query, setQuery] = useState(EMPTY);      // what was last searched for
  const [leads, setLeads] = useState([]);
  const [matched, setMatched] = useState(0);
  const [sort, setSort] = useState('last_active_at');
  const [dir, setDir] = useState('desc');
  const [sortable, setSortable] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [options, setOptions] = useState(null);
  const [optionsPending, setOptionsPending] = useState(false);
  const [open, setOpen] = useState(null);         // id of the expanded row
  const [matching, setMatching] = useState(false);
  const [matchSummary, setMatchSummary] = useState(null);
  const [picked, setPicked] = useState(() => new Set());   // ids ticked for export
  const [exportNote, setExportNote] = useState('');
  const askedForOptions = useRef(false);

  // ---- the ticked leads ----
  const toggleOne = (id) => setPicked((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const allPicked = leads.length > 0 && leads.every((l) => picked.has(l.id));
  const toggleAll = () => setPicked(allPicked ? new Set() : new Set(leads.map((l) => l.id)));
  const clearPicked = () => setPicked(new Set());
  // What an export writes: the ticked ones if any are ticked, otherwise
  // everything the filters matched.
  const exportSet = () => (picked.size ? leads.filter((l) => picked.has(l.id)) : leads);

  const download = (text, name) => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url; a.download = name; a.click();
    URL.revokeObjectURL(url);
  };
  const stamp = () => new Date().toISOString().slice(0, 10);

  const exportMailing = () => {
    const set = exportSet();
    const rows = set
      .map((l) => mailingRow({
        name: [l.first_name, l.last_name].filter(Boolean).join(' '),
        address: l.street,
        city: l.city,
        state: l.state,
        zip: l.zip,
      }))
      .filter(isMailable);
    download(mailingCsv(rows), `realgeeks-mailing-${stamp()}.csv`);
    // A line with an address but no name still mails -- the mail house prints
    // it to the occupant -- but it is not something to find out about later.
    const nameless = rows.filter((r) => !r.Name).length;
    setExportNote(`${fmtNum(rows.length)} mailable address${rows.length === 1 ? '' : 'es'} of ${fmtNum(set.length)} lead${set.length === 1 ? '' : 's'}`
      + (nameless ? ` — ${fmtNum(nameless)} of them with no name on file.` : '.'));
  };

  const exportFull = () => {
    const cols = ['first_name', 'last_name', 'email', 'phone', 'alternate_phone', 'street', 'city', 'state',
      'zip', 'lead_type', 'status', 'urgency', 'timeframe', 'source', 'assigned_agent', 'area',
      'home_type', 'min_price', 'max_price', 'tags', 'last_active_at', 'lead_manager_url'];
    const esc = (v) => '"' + (v == null ? '' : String(Array.isArray(v) ? v.join('; ') : v).replace(/"/g, '""')) + '"';
    const set = exportSet();
    const body = [cols.join(',')].concat(set.map((l) => cols.map((k) => esc(l[k])).join(',')));
    download(body.join('\r\n') + '\r\n', `realgeeks-leads-${stamp()}.csv`);
    setExportNote(`${fmtNum(set.length)} lead${set.length === 1 ? '' : 's'} exported.`);
  };

  // Recomputes which parcel each lead belongs to and stores the answer. Run
  // after uploading leads, and again after uploading owner contacts -- the
  // second one is what makes matching by email find anything.
  const runMatch = async () => {
    setMatching(true); setMatchSummary(null);
    try {
      const res = await fetch('/api/lead-match', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
        body: JSON.stringify({ source: 'realgeeks' }),
      });
      const j = await res.json();
      if (j.ok) { setMatchSummary(j.summary); run(query, sort, dir); }
      else setError(j.error || 'Matching failed.');
    } catch { setError('Matching failed.'); }
    setMatching(false);
  };

  const set = (k) => (v) => setForm((f) => ({ ...f, [k]: v }));

  const params = useCallback((f, sortKey, dirVal) => {
    const p = new URLSearchParams();
    if (f.q) p.set('q', f.q);
    if (f.address) p.set('address', f.address);
    if (f.zip) p.set('zip', f.zip);
    if (f.priceMin) p.set('price_min', f.priceMin);
    if (f.priceMax) p.set('price_max', f.priceMax);
    if (f.activeFrom) p.set('active_from', f.activeFrom);
    if (f.activeTo) p.set('active_to', f.activeTo);
    if (f.hasEmail) p.set('has_email', f.hasEmail);
    if (f.hasPhone) p.set('has_phone', f.hasPhone);
    if (f.contactable) p.set('contactable', '1');
    if (f.match) p.set('match', f.match);
    for (const v of f.cities) p.append('city', v);
    for (const v of f.statuses) p.append('status', v);
    for (const v of f.urgencies) p.append('urgency', v);
    for (const v of f.types) p.append('type', v);
    for (const v of f.sources) p.append('source', v);
    for (const v of f.agents) p.append('agent', v);
    for (const v of f.areas) p.append('area', v);
    for (const v of f.timeframes) p.append('timeframe', v);
    for (const v of f.homeTypes) p.append('home_type', v);
    for (const v of f.tags) p.append('tag', v);
    if (f.tags.length) p.set('tag_mode', f.tagMode);
    p.set('sort', sortKey);
    p.set('dir', dirVal);
    return p;
  }, []);

  const run = useCallback(async (f, sortKey, dirVal) => {
    // A new search is a new list, so the ticks from the last one go with it.
    setLoading(true); setError(''); setPicked(new Set()); setExportNote('');
    try {
      const res = await fetch('/api/realgeeks?' + params(f, sortKey, dirVal).toString(),
        { headers: { Authorization: 'Bearer ' + token() } });
      const j = await res.json();
      if (!j.ok) { setError(j.error || 'Could not load leads.'); setLeads([]); setMatched(0); }
      else {
        setLeads(j.leads || []); setMatched(j.matched || 0);
        setSortable(j.sortable || []); setSort(j.sort); setDir(j.dir);
      }
    } catch { setError('Could not load leads.'); }
    setLoading(false);
  }, [params, token]);

  useEffect(() => { run(EMPTY, 'last_active_at', 'desc'); }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  // The pickers cost a full scan of the table, so they are not fetched until
  // the search bar is actually touched. Opening the page to read the list
  // shouldn't pay for options nobody looked at.
  const ensureOptions = async () => {
    if (askedForOptions.current) return;
    askedForOptions.current = true;
    setOptionsPending(true);
    try {
      const res = await fetch('/api/realgeeks?action=options', { headers: { Authorization: 'Bearer ' + token() } });
      const j = await res.json();
      if (j.ok) setOptions(j);
    } catch { /* the bar still works without them */ }
    setOptionsPending(false);
  };

  const opts = (key) => ((options?.[key] || []).map((o) => ({ value: o.name, label: `${o.name} (${fmtNum(o.count)})` })));

  const search = (e) => { e?.preventDefault(); setQuery(form); run(form, sort, dir); };
  const reset = () => { setForm(EMPTY); setQuery(EMPTY); run(EMPTY, 'last_active_at', 'desc'); };

  const onSort = (key) => {
    const nextDir = sort === key ? (dir === 'asc' ? 'desc' : 'asc') : dir;
    setSort(key); setDir(nextDir); run(query, key, nextDir);
  };

  return (
    <>
      <form className="rg-filters" onSubmit={search} onFocusCapture={ensureOptions} onMouseDownCapture={ensureOptions}>
        <div className="rg-filterrow">
          <input className="rg-in rg-wide" placeholder="Name, email or phone…" value={form.q} onChange={(e) => set('q')(e.target.value)} />
          <input className="rg-in rg-wide" placeholder="Street address…" value={form.address} onChange={(e) => set('address')(e.target.value)} />
          <input className="rg-in rg-narrow" placeholder="Zip(s)" value={form.zip} onChange={(e) => set('zip')(e.target.value)} />
          <MultiSelect placeholder="Any city" options={opts('cities')} selected={form.cities} onChange={set('cities')} pending={optionsPending} />
          <MultiSelect placeholder="Any status" options={opts('statuses')} selected={form.statuses} onChange={set('statuses')} pending={optionsPending} />
          <MultiSelect placeholder="Any urgency" options={opts('urgencies')} selected={form.urgencies} onChange={set('urgencies')} pending={optionsPending} />
        </div>

        <div className="rg-filterrow">
          <MultiSelect placeholder="Any type" options={opts('types')} selected={form.types} onChange={set('types')} pending={optionsPending} />
          <MultiSelect placeholder="Any source" options={opts('sources')} selected={form.sources} onChange={set('sources')} pending={optionsPending} />
          <MultiSelect placeholder="Any agent" options={opts('agents')} selected={form.agents} onChange={set('agents')} pending={optionsPending} />
          <MultiSelect placeholder="Any area" options={opts('areas')} selected={form.areas} onChange={set('areas')} pending={optionsPending} />
          <MultiSelect placeholder="Any timeframe" options={opts('timeframes')} selected={form.timeframes} onChange={set('timeframes')} pending={optionsPending} />
          <MultiSelect placeholder="Any home type" options={opts('home_types')} selected={form.homeTypes} onChange={set('homeTypes')} pending={optionsPending} />
        </div>

        <div className="rg-filterrow">
          <MultiSelect placeholder="Any tag" options={opts('tags')} selected={form.tags} onChange={set('tags')} pending={optionsPending} />
          {form.tags.length > 1 && (
            <select className="rg-in rg-narrow" value={form.tagMode} onChange={(e) => set('tagMode')(e.target.value)}
              title="Leads carrying any one of the chosen tags, or only those carrying all of them">
              <option value="any">any of these tags</option>
              <option value="all">all of these tags</option>
            </select>
          )}
          <span className="rg-pair" title="Their maximum price — what they told Real Geeks they would spend">
            <span className="rg-pairlabel">Budget</span>
            <input className="rg-in rg-narrow" placeholder="Min" inputMode="numeric" value={form.priceMin} onChange={(e) => set('priceMin')(e.target.value)} />
            <input className="rg-in rg-narrow" placeholder="Max" inputMode="numeric" value={form.priceMax} onChange={(e) => set('priceMax')(e.target.value)} />
          </span>
          <span className="rg-pair">
            <span className="rg-pairlabel">Last active</span>
            <TypedDateInput value={form.activeFrom} onChange={set('activeFrom')} title="On or after" />
            <span className="rg-to">to</span>
            <TypedDateInput value={form.activeTo} onChange={set('activeTo')} title="On or before" />
          </span>
        </div>

        <div className="rg-filterrow">
          <select className="rg-in" value={form.hasEmail} onChange={(e) => set('hasEmail')(e.target.value)}>
            <option value="">Email: any</option>
            <option value="1">Has an email</option>
            <option value="0">No email</option>
          </select>
          <select className="rg-in" value={form.hasPhone} onChange={(e) => set('hasPhone')(e.target.value)}>
            <option value="">Phone: any</option>
            <option value="1">Has a phone</option>
            <option value="0">No phone</option>
          </select>
          <label className="rg-check" title="Leaves out wrong numbers, bad email addresses and anyone who opted out of email">
            <input type="checkbox" checked={form.contactable} onChange={(e) => set('contactable')(e.target.checked)} />
            OK to contact
          </label>
          <select className="rg-in" value={form.match} onChange={(e) => set('match')(e.target.value)}
            title="Whether this lead has been matched to a parcel in the Main Database, by address or by email">
            <option value="">Main Database: any</option>
            <option value="yes">Matched to a parcel</option>
            <option value="no">Not matched</option>
          </select>
          <button className="rg-btn" type="submit">Search</button>
          <button className="rg-btn rg-ghost" type="button" onClick={reset}>Reset</button>
          <button className="rg-btn rg-ghost" type="button" onClick={runMatch} disabled={matching}
            title="Recompute which parcel each lead belongs to, by street address and by owner email">
            {matching ? 'Matching…' : 'Match to Main Database'}
          </button>
        </div>
      </form>

      {matchSummary && (
        <div className="rg-matchnote">
          Matched <b>{fmtNum(matchSummary.matched_leads)}</b> of {fmtNum(matchSummary.leads)} leads to{' '}
          <b>{fmtNum(matchSummary.parcels)}</b> parcels — {fmtNum(matchSummary.address_matches)} by address,{' '}
          {fmtNum(matchSummary.email_matches)} by owner email.
          {(matchSummary.notes || []).map((n, i) => <span className="rg-matchwarn" key={i}>{n}</span>)}
        </div>
      )}

      <div className="rg-stats">
        <span>Matched <b>{fmtNum(matched)}</b></span>
        {options && <span>Leads on file <b>{fmtNum(options.total)}</b></span>}
        {leads.length < matched && <span className="rg-dim">showing the first {fmtNum(leads.length)}</span>}
        {picked.size > 0 && (
          <>
            <span className="rg-selcount">{fmtNum(picked.size)} selected</span>
            {picked.size < leads.length && (
              <button type="button" className="rg-textbtn" onClick={toggleAll}>
                Select all {fmtNum(leads.length)}
              </button>
            )}
            <button type="button" className="rg-textbtn" onClick={clearPicked}>Clear</button>
          </>
        )}
        <span className="rg-spacer" />
        {leads.length > 0 && (
          <>
            <button type="button" className="rg-btn rg-ghost" onClick={exportMailing}
              title="Name, Address1, Address2, city, state, zip — the shape a mail house merges against">
              {picked.size ? `Mailing list for ${fmtNum(picked.size)}` : 'Export mailing list'}
            </button>
            <button type="button" className="rg-btn rg-ghost" onClick={exportFull}
              title="Every column on screen, for a spreadsheet">
              {picked.size ? `Export ${fmtNum(picked.size)} selected` : 'Export all columns'}
            </button>
          </>
        )}
      </div>
      {exportNote && <p className="rg-exportnote">{exportNote}</p>}

      {error && <p className="rg-warn">{error}</p>}
      {loading ? <p className="rg-dim">Loading…</p> : leads.length === 0 ? (
        <p className="rg-dim">No leads match.</p>
      ) : (
        <div className="rg-tablewrap">
          <table className="rg-table">
            <thead>
              <tr>
                <th className="rg-check">
                  <input type="checkbox" checked={allPicked} onChange={toggleAll}
                    ref={(el) => { if (el) el.indeterminate = !allPicked && picked.size > 0; }}
                    title={allPicked ? 'Unpick every lead' : 'Pick every lead that matched'} />
                </th>
                <th />
                <Th sortKey="last_name" label="Name" sort={sort} dir={dir} onSort={onSort} sortable={sortable} />
                <th>Phone</th>
                <th>Email</th>
                <th>Address</th>
                <Th sortKey="city" label="City" sort={sort} dir={dir} onSort={onSort} sortable={sortable} />
                <Th sortKey="zip" label="Zip" sort={sort} dir={dir} onSort={onSort} sortable={sortable} />
                <th>Type</th>
                <Th sortKey="status" label="Status" sort={sort} dir={dir} onSort={onSort} sortable={sortable} />
                <Th sortKey="urgency" label="Urgency" sort={sort} dir={dir} onSort={onSort} sortable={sortable} />
                <th>Agent</th>
                <Th sortKey="max_price" label="Budget" cls="rg-r" sort={sort} dir={dir} onSort={onSort} sortable={sortable} />
                <Th sortKey="last_active_at" label="Last active" sort={sort} dir={dir} onSort={onSort} sortable={sortable} />
                <th>Main Database</th>
                <th>Tags</th>
              </tr>
            </thead>
            <tbody>
              {leads.map((l) => {
                const isOpen = open === l.id;
                const flags = [
                  l.wrong_number === true && 'wrong number',
                  l.bad_email === true && 'bad email',
                  l.opted_out_email === true && 'opted out of email',
                ].filter(Boolean);
                return (
                  <Fragment key={l.id}>
                    <tr className={[isOpen ? 'rg-open' : null, picked.has(l.id) ? 'rg-picked' : null].filter(Boolean).join(' ') || undefined}>
                      <td className="rg-check">
                        <input type="checkbox" checked={picked.has(l.id)} onChange={() => toggleOne(l.id)}
                          title="Pick this lead for the export" />
                      </td>
                      <td className="rg-expand">
                        <button type="button" className="rg-expandbtn" onClick={() => setOpen(isOpen ? null : l.id)}
                          title={isOpen ? 'Hide details' : 'Show notes, second contact and what they are looking for'}>
                          {isOpen ? '−' : '+'}
                        </button>
                      </td>
                      <td className="rg-name">
                        {fullName(l)}
                        {flags.length > 0 && <span className="rg-flag" title={flags.join(', ')}>!</span>}
                      </td>
                      <td>{l.phone ? <a href={'tel:' + l.phone}>{fmtPhone(l.phone)}</a> : '—'}</td>
                      <td className="rg-email">{l.email ? <a href={'mailto:' + l.email}>{l.email}</a> : '—'}</td>
                      <td className="rg-addr">{l.street || '—'}</td>
                      <td>{l.city || '—'}</td>
                      <td>{l.zip || '—'}</td>
                      <td>{l.lead_type || '—'}</td>
                      <td>{l.status || '—'}</td>
                      <td>
                        {l.urgency
                          ? <span className={'rg-urgency ' + (URGENCY_CLASS[l.urgency.toLowerCase()] || '')}>{l.urgency}</span>
                          : '—'}
                      </td>
                      <td>{l.assigned_agent || '—'}</td>
                      <td className="rg-r">{l.max_price ? fmtMoney(l.max_price) : '—'}</td>
                      <td>{fmtDate(l.last_active_at)}</td>
                      <td className="rg-match">
                        {(l.matches || []).length === 0 ? <span className="rg-dim">—</span> : (
                          (l.matches || []).map((m) => (
                            <a className={'rg-matchpill ' + m.method} key={m.method + m.apn}
                               href={'/admin/farm?q=' + m.apn}
                               title={m.method === 'address' ? 'Their own address is this parcel: ' + m.matched_on
                                                             : 'This email is on an owner of this parcel: ' + m.matched_on}>
                              {m.apn}
                            </a>
                          ))
                        )}
                      </td>
                      <td className="rg-tags">
                        {(l.tags || []).slice(0, SHOWN_TAGS).map((t) => <span className="rg-tag" key={t}>{t}</span>)}
                        {(l.tags || []).length > SHOWN_TAGS && (
                          <span className="rg-tagmore" title={(l.tags || []).join(', ')}>+{l.tags.length - SHOWN_TAGS}</span>
                        )}
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="rg-detailrow">
                        <td colSpan={16}>
                          <div className="rg-detail">
                            <div className="rg-detailcol">
                              <h4>Looking for</h4>
                              <dl>
                                <dt>Home type</dt><dd>{l.home_type || '—'}</dd>
                                <dt>Beds / baths</dt><dd>{[l.min_beds, l.min_baths].some((v) => v != null) ? `${l.min_beds ?? '—'}+ / ${l.min_baths ?? '—'}+` : '—'}</dd>
                                <dt>Price</dt><dd>{l.min_price || l.max_price ? `${fmtMoney(l.min_price)} – ${fmtMoney(l.max_price)}` : '—'}</dd>
                                <dt>Square footage</dt><dd>{fmtNum(l.square_footage)}</dd>
                                <dt>Area</dt><dd>{l.area || '—'}</dd>
                                <dt>Timeframe</dt><dd>{l.timeframe || '—'}</dd>
                                <dt>Searches run</dt><dd>{fmtNum(l.number_of_searches)}</dd>
                                <dt>Average property price</dt><dd>{l.average_property_price ? fmtMoney(l.average_property_price) : '—'}</dd>
                              </dl>
                            </div>

                            <div className="rg-detailcol">
                              <h4>History</h4>
                              <dl>
                                <dt>Lead started</dt><dd>{fmtWhen(l.start_date)}</dd>
                                <dt>Last active</dt><dd>{fmtWhen(l.last_active_at)}</dd>
                                <dt>Last spoken to</dt><dd>{fmtWhen(l.last_communication_at)}</dd>
                                <dt>Last favourited</dt><dd>{fmtWhen(l.last_favorited_at)}</dd>
                                <dt>Last sent a property</dt><dd>{fmtWhen(l.last_shared_property_at)}</dd>
                                <dt>Last valuation</dt><dd>{fmtWhen(l.last_valuation_at)}</dd>
                                {l.property_valuation_address && <><dt>Valued</dt><dd>{l.property_valuation_address}</dd></>}
                                <dt>Source</dt><dd>{[l.source, l.source_details].filter(Boolean).join(' — ') || '—'}</dd>
                                <dt>First uploaded</dt><dd>{fmtWhen(l.first_imported_at)}</dd>
                              </dl>
                            </div>

                            <div className="rg-detailcol rg-detailwide">
                              <h4>Notes</h4>
                              {l.important_notes ? <p className="rg-note">{l.important_notes}</p> : null}
                              {l.misc_notes ? <p className="rg-note rg-note2">{l.misc_notes}</p> : null}
                              {!l.important_notes && !l.misc_notes && <p className="rg-dim">None.</p>}

                              {(l.second_name || l.second_email || l.second_phone) && (
                                <>
                                  <h4>Second contact</h4>
                                  <p className="rg-second">
                                    {l.second_name || '—'}
                                    {l.second_phone ? ` · ${fmtPhone(l.second_phone)}` : ''}
                                    {l.second_email ? ` · ${l.second_email}` : ''}
                                  </p>
                                </>
                              )}

                              {flags.length > 0 && (
                                <p className="rg-flags">
                                  {flags.map((f) => <span className="rg-flagpill" key={f}>{f}</span>)}
                                </p>
                              )}
                              {l.opted_in_lender_tcpa === true && (
                                <p className="rg-dim">Opted in to lender contact (TCPA).</p>
                              )}

                              {(l.tags || []).length > 0 && (
                                <p className="rg-alltags">{(l.tags || []).map((t) => <span className="rg-tag" key={t}>{t}</span>)}</p>
                              )}

                              {l.lead_manager_url && (
                                <p><a className="rg-link" href={l.lead_manager_url} target="_blank" rel="noopener">Open in Real Geeks ↗</a></p>
                              )}
                              {l.id_synthetic && (
                                <p className="rg-dim">This lead arrived without a Real Geeks id, so it is keyed on its name, email and phone.</p>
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
    </>
  );
}

export function RealGeeksUpload({ token }) {
  const [dragOver, setDragOver] = useState(false);
  const [results, setResults] = useState([]);
  const [uploadName, setUploadName] = useState('');
  const [pastUploads, setPastUploads] = useState([]);
  const [loadingPast, setLoadingPast] = useState(true);
  const [pastErr, setPastErr] = useState('');
  const fileInputRef = useRef(null);
  const nameReady = uploadName.trim().length > 0;

  const loadPastUploads = async () => {
    try {
      const res = await fetch('/api/realgeeks?action=uploads', { headers: { Authorization: 'Bearer ' + token() } });
      const j = await res.json();
      if (j.ok) { setPastUploads(j.uploads || []); setPastErr(''); }
      else setPastErr(j.error || 'Could not load past uploads.');
    } catch { setPastErr('Could not load past uploads.'); }
    setLoadingPast(false);
  };
  useEffect(() => { loadPastUploads(); }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  const processFiles = async (fileList) => {
    if (!nameReady) return;
    const files = Array.from(fileList).filter((f) => /\.(csv|tsv|txt)$/i.test(f.name));
    if (!files.length) return;
    for (const file of files) {
      setResults((rs) => [...rs, { filename: file.name, status: 'working' }]);
      try {
        const text = await file.text();
        const res = await fetch('/api/realgeeks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() },
          body: JSON.stringify({ action: 'upload_csv', filename: file.name, csv_text: text, name: uploadName.trim() }),
        });
        const j = await res.json();
        setResults((rs) => rs.map((r) => (r.filename === file.name && r.status === 'working')
          ? (j.ok ? { ...r, status: 'ok', summary: j.summary } : { ...r, status: 'error', error: j.error || 'Upload failed.', summary: j.summary })
          : r));
        if (j.ok) loadPastUploads();
      } catch {
        setResults((rs) => rs.map((r) => (r.filename === file.name && r.status === 'working')
          ? { ...r, status: 'error', error: 'Upload error.' } : r));
      }
    }
  };

  const onDrop = (e) => {
    e.preventDefault(); setDragOver(false);
    if (e.dataTransfer.files?.length) processFiles(e.dataTransfer.files);
  };

  return (
    <div className="rg-upload">
      <div className="rg-uploadrow">
        <input className="rg-uploadname" placeholder="Name this upload (e.g. All leads, Dec 2026)…"
          value={uploadName} onChange={(e) => setUploadName(e.target.value)} />
      </div>

      <div
        className={'rg-dropzone' + (dragOver ? ' over' : '') + (nameReady ? '' : ' disabled')}
        onDragOver={(e) => { e.preventDefault(); if (nameReady) setDragOver(true); }}
        onDragLeave={() => setDragOver(false)}
        onDrop={onDrop}
        onClick={() => { if (nameReady) fileInputRef.current?.click(); }}
      >
        <p className="rg-droptitle">Drag &amp; drop the Real Geeks lead export here</p>
        <p className="rg-dropsub">
          {nameReady
            ? 'The CSV from leads.realgeeks.com, any column order. A lead already here is updated in place, never duplicated. Click to browse.'
            : 'Name this upload above first.'}
        </p>
        <input ref={fileInputRef} type="file" accept=".csv,.tsv,.txt" multiple style={{ display: 'none' }} disabled={!nameReady}
          onChange={(e) => { if (e.target.files?.length) processFiles(e.target.files); e.target.value = ''; }} />
      </div>

      {results.length > 0 && (
        <div className="rg-results">
          {results.slice().reverse().map((r, i) => (
            <div className={'rg-result' + (r.status === 'error' ? ' err' : '')} key={i}>
              <div className="rg-resultname">{r.filename}</div>
              {r.status === 'working' && <div className="rg-resultstat">Uploading…</div>}
              {r.status === 'error' && <div className="rg-resultstat">{r.error}</div>}
              {r.summary && (
                <>
                  <div className="rg-resultgrid">
                    <span>Read <b>{fmtNum(r.summary.read)}</b></span>
                    <span>Leads added <b>{fmtNum(r.summary.inserted)}</b></span>
                    <span>Leads updated <b>{fmtNum(r.summary.updated)}</b></span>
                    <span>With an email <b>{fmtNum(r.summary.with_email)}</b></span>
                    <span>With a phone <b>{fmtNum(r.summary.with_phone)}</b></span>
                    <span>Tagged <b>{fmtNum(r.summary.tagged)}</b></span>
                  </div>
                  <div className="rg-resultgrid rg-resultgrid2">
                    <span>No email and no phone <b>{fmtNum(r.summary.no_contact)}</b></span>
                    {r.summary.wrong_number > 0 && <span className="rg-flagstat">Wrong numbers <b>{fmtNum(r.summary.wrong_number)}</b></span>}
                    {r.summary.bad_email > 0 && <span className="rg-flagstat">Bad emails <b>{fmtNum(r.summary.bad_email)}</b></span>}
                    {r.summary.opted_out_email > 0 && <span className="rg-flagstat">Opted out of email <b>{fmtNum(r.summary.opted_out_email)}</b></span>}
                  </div>
                  {(r.summary.notes || []).map((n, j) => <p className="rg-warn" key={j}>{n}</p>)}
                  {(r.summary.unmapped || []).length > 0 && (
                    <p className="rg-dim rg-unmapped">
                      Columns kept with the row but not filed into a field: {r.summary.unmapped.join(', ')}
                    </p>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="rg-pasthead">Past uploads</div>
      {pastErr && <p className="rg-warn">{pastErr}</p>}
      {loadingPast ? <p className="rg-dim">Loading…</p> : pastUploads.length === 0 ? (
        <p className="rg-dim">No uploads yet.</p>
      ) : (
        <div className="rg-tablewrap">
          <table className="rg-table">
            <thead>
              <tr>
                <th>Name</th><th>File</th><th>When</th>
                <th className="rg-r">Read</th><th className="rg-r">Added</th><th className="rg-r">Updated</th>
                <th className="rg-r">With email</th><th className="rg-r">With phone</th>
              </tr>
            </thead>
            <tbody>
              {pastUploads.map((u) => (
                <tr key={u.id}>
                  <td>{u.label || '—'}</td>
                  <td className="rg-addr">{u.file_name || '—'}</td>
                  <td>{fmtWhen(u.imported_at)}</td>
                  <td className="rg-r">{fmtNum(u.row_count)}</td>
                  <td className="rg-r">{u.summary ? fmtNum(u.summary.inserted) : '—'}</td>
                  <td className="rg-r">{u.summary ? fmtNum(u.summary.updated) : '—'}</td>
                  <td className="rg-r">{u.summary ? fmtNum(u.summary.with_email) : '—'}</td>
                  <td className="rg-r">{u.summary ? fmtNum(u.summary.with_phone) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

const css = `
  .rg-wrap { max-width: 1400px; margin: 0 auto; padding: 24px 16px 60px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #1a2630; }
  .rg-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 18px; }
  .rg-head h1 { font-size: 26px; margin: 0; }
  .rg-headright { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
  .rg-link { color: #296190; text-decoration: none; font-size: 14px; }
  .rg-link:hover { text-decoration: underline; }
  .rg-link.on { color: #1a2630; font-weight: 700; cursor: default; }
  .rg-link.on:hover { text-decoration: none; }
  .rg-me { font-size: 13px; color: #6a7a82; }
  .rg-dim { color: #6a7a82; font-size: 14px; }
  .rg-warn { background: #fbf6e9; border: 1px solid #e0cf8f; border-radius: 8px; padding: 10px 14px; font-size: 13.5px; color: #6a5a20; }

  .rg-tabs { display: flex; gap: 6px; border-bottom: 1px solid #dde4e8; margin-bottom: 16px; }
  .rg-tab { background: none; border: none; border-bottom: 2px solid transparent; padding: 8px 14px; font-size: 14.5px; color: #4a5a63; cursor: pointer; }
  .rg-tab.on { color: #1c5b34; border-bottom-color: #1c5b34; font-weight: 600; }

  .rg-filters { display: flex; flex-direction: column; gap: 8px; background: #f7f9fa; border: 1px solid #e3e9ec; border-radius: 10px; padding: 12px; margin-bottom: 14px; }
  .rg-filterrow { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .rg-in { font-size: 13.5px; padding: 6px 9px; border: 1px solid #cfd8dd; border-radius: 7px; background: #fff; color: #1a2630; }
  .rg-wide { min-width: 210px; flex: 1 1 210px; max-width: 320px; }
  .rg-narrow { width: 92px; }
  .rg-pair { display: inline-flex; align-items: center; gap: 5px; }
  .rg-pairlabel { font-size: 12.5px; color: #5a6a72; }
  .rg-to { font-size: 12.5px; color: #8a979d; }
  .rg-check { display: inline-flex; align-items: center; gap: 6px; font-size: 13.5px; color: #35454d; }
  .rg-btn { font-size: 13.5px; padding: 7px 16px; border-radius: 7px; border: 1px solid #1c5b34; background: #1c5b34; color: #fff; cursor: pointer; }
  .rg-btn.rg-ghost { background: #fff; color: #35454d; border-color: #cfd8dd; }

  .rg-typeddate { display: inline-flex; align-items: center; gap: 2px; font-size: 13px; color: #8a979d; }
  .rg-typeddate input { font-size: 13px; padding: 6px 4px; border: 1px solid #cfd8dd; border-radius: 6px; text-align: center; background: #fff; color: #1a2630; }
  .rg-datemm, .rg-datedd { width: 34px; }
  .rg-dateyy { width: 48px; }

  .rg-multiselect { position: relative; }
  .rg-multiselectbtn { font-size: 13.5px; padding: 6px 10px; border: 1px solid #cfd8dd; border-radius: 7px; background: #fff; color: #35454d; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; max-width: 220px; }
  .rg-multiselectbtn.on { border-color: #1c5b34; color: #1c5b34; font-weight: 600; }
  .rg-multiselectcaret { font-size: 10px; color: #8a979d; }
  .rg-multiselectpanel { position: absolute; z-index: 20; top: calc(100% + 4px); left: 0; min-width: 230px; max-height: 300px; overflow: auto; background: #fff; border: 1px solid #cfd8dd; border-radius: 8px; box-shadow: 0 6px 20px rgba(20,40,50,.12); padding: 6px; }
  .rg-multiselectsearch { width: 100%; font-size: 13px; padding: 6px 8px; border: 1px solid #e0e7ea; border-radius: 6px; margin-bottom: 4px; }
  .rg-multiselectopt { display: flex; align-items: center; gap: 7px; padding: 5px 7px; font-size: 13.5px; border-radius: 6px; cursor: pointer; }
  .rg-multiselectopt:hover { background: #f2f6f8; }
  .rg-multiselectclear { background: none; border: none; color: #296190; font-size: 12.5px; cursor: pointer; padding: 3px 7px; }
  .rg-multiselectempty { padding: 8px; font-size: 13px; color: #8a979d; }

  .rg-stats { display: flex; gap: 18px; flex-wrap: wrap; font-size: 13.5px; color: #46535a; margin-bottom: 12px; }
  .rg-stats b { color: #1a2630; font-size: 15px; }

  .rg-tablewrap { overflow-x: auto; border: 1px solid #e3e9ec; border-radius: 10px; }
  .rg-table { border-collapse: collapse; width: 100%; font-size: 13.5px; }
  .rg-table th, .rg-table td { padding: 8px 10px; border-bottom: 1px solid #eef2f4; text-align: left; white-space: nowrap; }
  .rg-table th { background: #f7f9fa; font-size: 12.5px; color: #5a6a72; font-weight: 600; position: sticky; top: 0; }
  .rg-table tr:last-child td { border-bottom: none; }
  .rg-table a { color: #296190; text-decoration: none; }
  .rg-table a:hover { text-decoration: underline; }
  .rg-r { text-align: right; }
  .rg-name { font-weight: 600; }
  .rg-addr, .rg-email { max-width: 260px; overflow: hidden; text-overflow: ellipsis; }
  .rg-sortable { padding: 0; }
  .rg-sortbtn { background: none; border: none; font: inherit; color: inherit; cursor: pointer; padding: 8px 10px; width: 100%; text-align: inherit; }
  .rg-sortbtn.on { color: #1c5b34; }
  .rg-arrow { font-size: 9px; margin-left: 4px; }
  .rg-open td { background: #f4f8f6; }
  .rg-picked td { background: #eef5f0; }
  .rg-check { width: 34px; padding-right: 0 !important; }
  .rg-check input { cursor: pointer; margin: 0; }
  .rg-spacer { flex: 1; }
  .rg-selcount { font-weight: 600; color: #1c5b34; }
  .rg-textbtn { background: none; border: none; padding: 0; color: #296190; font-size: 13.5px; cursor: pointer; text-decoration: underline; }
  .rg-exportnote { font-size: 13px; color: #46535a; margin: -6px 0 12px; }

  .rg-expand { width: 28px; padding-right: 0; }
  .rg-expandbtn { width: 20px; height: 20px; line-height: 1; border: 1px solid #cfd8dd; border-radius: 5px; background: #fff; color: #5a6a72; cursor: pointer; font-size: 13px; }
  .rg-flag { display: inline-block; margin-left: 6px; width: 15px; height: 15px; line-height: 15px; text-align: center; border-radius: 50%; background: #f3e0e0; color: #8a2020; font-size: 11px; font-weight: 700; }

  .rg-urgency { padding: 2px 8px; border-radius: 10px; font-size: 12px; background: #eef2f4; color: #4a5a63; }
  .rg-urgency.hot { background: #f6e3de; color: #a33a1c; }
  .rg-urgency.warm { background: #faf0dc; color: #8a6414; }
  .rg-urgency.cold { background: #e6edf2; color: #4a6472; }

  .rg-tags { white-space: normal; max-width: 260px; }
  .rg-tag { display: inline-block; background: #eef2f4; color: #4a5a63; border-radius: 10px; padding: 1px 8px; font-size: 11.5px; margin: 1px 3px 1px 0; }
  .rg-tagmore { font-size: 11.5px; color: #8a979d; cursor: default; }

  .rg-detailrow td { background: #fbfcfd; white-space: normal; }
  .rg-detail { display: flex; gap: 28px; flex-wrap: wrap; padding: 6px 2px 10px; }
  .rg-detailcol { min-width: 230px; flex: 1 1 230px; }
  .rg-detailwide { flex: 2 1 360px; }
  .rg-detail h4 { margin: 8px 0 6px; font-size: 12px; text-transform: uppercase; letter-spacing: .05em; color: #1c5b34; }
  .rg-detail dl { display: grid; grid-template-columns: auto 1fr; gap: 3px 12px; margin: 0; font-size: 13px; }
  .rg-detail dt { color: #6a7a82; }
  .rg-detail dd { margin: 0; color: #1a2630; }
  .rg-note { background: #fff; border: 1px solid #e3e9ec; border-radius: 8px; padding: 8px 11px; font-size: 13.5px; margin: 0 0 6px; white-space: pre-wrap; }
  .rg-note2 { color: #4a5a63; }
  .rg-second { font-size: 13.5px; margin: 0 0 6px; }
  .rg-flags { margin: 8px 0 0; }
  .rg-flagpill { display: inline-block; background: #f3e0e0; color: #8a2020; border-radius: 10px; padding: 2px 9px; font-size: 11.5px; margin-right: 5px; }
  .rg-alltags { margin: 8px 0 0; }

  .rg-upload { max-width: 1100px; }
  .rg-uploadrow { display: flex; gap: 8px; margin-bottom: 10px; }
  .rg-uploadname { flex: 1; font-size: 14px; padding: 9px 12px; border: 1px solid #cfd8dd; border-radius: 8px; }
  .rg-dropzone { border: 2px dashed #c3d0d6; border-radius: 12px; padding: 30px 20px; text-align: center; cursor: pointer; background: #fbfcfd; }
  .rg-dropzone.over { border-color: #1c5b34; background: #f1f7f3; }
  .rg-dropzone.disabled { opacity: .6; cursor: not-allowed; }
  .rg-droptitle { font-size: 15.5px; font-weight: 600; margin: 0 0 6px; }
  .rg-dropsub { font-size: 13.5px; color: #6a7a82; margin: 0; }
  .rg-results { margin-top: 14px; display: flex; flex-direction: column; gap: 10px; }
  .rg-result { border: 1px solid #e3e9ec; border-radius: 10px; padding: 12px 14px; background: #fff; }
  .rg-result.err { border-color: #e2c2c2; background: #fdf7f7; }
  .rg-resultname { font-weight: 600; font-size: 14px; margin-bottom: 6px; }
  .rg-resultstat { font-size: 13.5px; color: #6a7a82; margin-bottom: 6px; }
  .rg-resultgrid { display: flex; gap: 16px; flex-wrap: wrap; font-size: 13px; color: #46535a; }
  .rg-resultgrid2 { margin-top: 5px; }
  .rg-resultgrid b { color: #1a2630; }
  .rg-flagstat b { color: #8a2020; }
  .rg-unmapped { margin-top: 7px; }
  .rg-match { white-space: normal; max-width: 180px; }
  .rg-matchpill { display: inline-block; border-radius: 10px; padding: 1px 8px; font-size: 11.5px; margin: 1px 3px 1px 0; text-decoration: none; }
  .rg-matchpill.address { background: #e4efe7; color: #1c5b34; }
  .rg-matchpill.email { background: #e6edf2; color: #2a5878; }
  .rg-matchpill:hover { text-decoration: underline; }
  .rg-matchnote { background: #f1f7f3; border: 1px solid #cfe2d6; border-radius: 8px; padding: 9px 13px; font-size: 13.5px; color: #24503a; margin-bottom: 12px; }
  .rg-matchwarn { display: block; margin-top: 5px; color: #6a5a20; font-size: 13px; }
  .rg-pasthead { margin: 26px 0 10px; font-size: 13px; text-transform: uppercase; letter-spacing: .05em; color: #5a6a72; font-weight: 600; }
`;

export function RealGeeksStyle() {
  return <style>{css}</style>;
}
