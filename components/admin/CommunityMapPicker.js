'use client';

/*
  Picking a community by pointing at it.

  This is the pacifichighlandsranchhomes.com neighbourhoods map, ported rather
  than redesigned -- same Leaflet + Positron base, same soft fade outside the
  area, same Map/Satellite toggle, same searchable side list beside the shapes.
  Three things change because this is an admin filter and not a marketing page:

    - Shapes are shaded by how many parcels are in them, not by whether they
      are single-family or townhomes. On the public map the question is what
      kind of home this is; here it is where the parcels are.
    - A click toggles the community into the filter instead of opening a facts
      card. The side list and the dropdown hold the same selection.
    - It opens at the areas and only draws the 161 communities once one is
      chosen, because 161 shapes at once is a smear rather than a map. Several
      areas can be shown together, and "Select all" takes everything the list
      is currently showing -- which the areas and the search box both narrow,
      so it is "all of these" rather than "all 161".

  The boundaries are Sez's Google My Maps export, already in Supabase. They
  cover Carmel Valley and nothing else, which the panel says out loud -- a map
  that quietly omits Del Mar and Rancho Santa Fe would read as "no parcels
  there" rather than "no boundaries drawn there".
*/

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

const LEAFLET_CSS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
const LEAFLET_JS = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services/';
// Positron through OpenFreeMap, exactly as assets/basemap.js does it on the
// public sites. CARTO's raster tiles now want an API key and stamp "API KEY
// REQUIRED" across every one of them, which is what the first build drew.
const ML = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl';
const MLL = 'https://unpkg.com/@maplibre/maplibre-gl-leaflet@0.0.22/leaflet-maplibre-gl.js';
const POSITRON_STYLE = 'https://tiles.openfreemap.org/styles/positron';

// Low count to high. Same green family as the public map's single-family
// shades, so the two read as one system.
const SHADES = ['#d7efe4', '#a9ddc6', '#6fc7a4', '#3cb489', '#179c74', '#0a7f62'];
const PICKED = '#0064e0';

let mlLoader = null;
function maplibre() {
  if (window.L && window.L.maplibreGL) return Promise.resolve();
  if (!mlLoader) {
    mlLoader = new Promise((resolve, reject) => {
      if (!document.querySelector(`link[href="${ML}.css"]`)) {
        const css = document.createElement('link');
        css.rel = 'stylesheet'; css.href = ML + '.css';
        document.head.appendChild(css);
      }
      const a = document.createElement('script');
      a.src = ML + '.js';
      a.onload = () => {
        const b = document.createElement('script');
        b.src = MLL;
        b.onload = resolve; b.onerror = reject;
        document.head.appendChild(b);
      };
      a.onerror = reject;
      document.head.appendChild(a);
    });
    mlLoader.catch(() => { mlLoader = null; });
  }
  return mlLoader;
}

let loader = null;
function leaflet() {
  if (typeof window === 'undefined') return Promise.reject(new Error('no window'));
  if (window.L) return Promise.resolve(window.L);
  if (!loader) {
    loader = new Promise((resolve, reject) => {
      if (!document.querySelector(`link[href="${LEAFLET_CSS}"]`)) {
        const css = document.createElement('link');
        css.rel = 'stylesheet'; css.href = LEAFLET_CSS;
        document.head.appendChild(css);
      }
      const js = document.createElement('script');
      js.src = LEAFLET_JS;
      js.onload = () => resolve(window.L);
      js.onerror = () => reject(new Error('leaflet failed to load'));
      document.head.appendChild(js);
    });
    loader.catch(() => { loader = null; });
  }
  return loader;
}

// The convex hull of every shape, grown a little, so the fade outside the
// neighbourhoods does not clip the ones on the edge. Straight from phr-map.js.
function hull(points) {
  const pts = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a[1] - o[1]) * (b[0] - o[0]) - (a[0] - o[0]) * (b[1] - o[1]);
  const build = (src) => {
    const out = [];
    for (const p of src) {
      while (out.length > 1 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop();
      out.push(p);
    }
    out.pop();
    return out;
  };
  return build(pts).concat(build(pts.slice().reverse()));
}
function grow(ring, k) {
  if (!ring.length) return ring;
  const cy = ring.reduce((s, p) => s + p[0], 0) / ring.length;
  const cx = ring.reduce((s, p) => s + p[1], 0) / ring.length;
  return ring.map(([y, x]) => [cy + (y - cy) * k, cx + (x - cx) * k]);
}

export default function CommunityMapPicker({ open, onClose, selected, onChange, token }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  // Areas, plural: Sez picks Pacific Highlands Ranch and Del Mar Mesa together
  // and wants both areas' communities in the list and on the map at once.
  // Empty means every area, which is what "All areas" goes back to.
  const [areas, setAreas] = useState([]);
  const [q, setQ] = useState('');
  const [basemap, setBasemap] = useState('light');
  const basemapRef = useRef('light');

  const boxRef = useRef(null);
  const mapRef = useRef(null);
  // Keyed by name -> a LIST of layers: 14 communities are drawn as two or more
  // separate polygons in My Maps (a park or a road splits them), and keying by
  // name alone would leave every extra piece orphaned on the map, never
  // restyled and never hidden.
  const layersRef = useRef(new Map());
  const baseRef = useRef({ light: null, sat: null });
  const fadeRef = useRef(null);
  // The click handler reads the live selection, so it lives in a ref rather
  // than being closed over at bind time -- otherwise every click would see the
  // selection as it was when the shape was drawn.
  const pickRef = useRef(null);

  useEffect(() => {
    if (!open || data || busy) return;
    setBusy(true); setErr('');
    fetch('/api/farm?boundaries=1', { headers: { Authorization: 'Bearer ' + token } })
      .then((r) => r.json())
      .then((j) => { if (j.error) setErr(j.error); else setData(j); })
      .catch(() => setErr('Could not load the boundaries.'))
      .finally(() => setBusy(false));
  }, [open, data, busy, token]);

  const shapes = data?.shapes || [];
  // Shading by rank, not by value. The counts run from 1 to 584 with a long
  // tail -- on a straight scale against the largest, four fifths of the
  // neighbourhoods came out in the palest band and the map read as blank.
  // Breaking at the quantiles gives every band roughly the same number of
  // shapes, which is what makes the picture legible.
  const breaks = useMemo(() => {
    const sorted = [...new Set(shapes.map((s) => s.count).filter((n) => n > 0))].sort((a, b) => a - b);
    if (!sorted.length) return [];
    return SHADES.slice(1).map((_, i) => sorted[Math.floor(((i + 1) / SHADES.length) * (sorted.length - 1))]);
  }, [shapes]);
  const shadeFor = useCallback((n) => {
    if (!n) return '#e7ebee';
    let i = 0;
    while (i < breaks.length && n > breaks[i]) i += 1;
    return SHADES[Math.min(i, SHADES.length - 1)];
  }, [breaks]);

  const visible = useMemo(
    () => shapes.filter((s) => !areas.length || areas.includes(s.area)), [shapes, areas]);
  // One row per community, not per polygon: the 175 shapes are 161 names, and
  // a list that showed Sterling twice would look like a bug rather than like
  // a neighbourhood that a road cuts in half.
  const listed = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const byName = new Map();
    for (const s of visible) if (!byName.has(s.name)) byName.set(s.name, s);
    return [...byName.values()]
      .filter((s) => !needle || s.name.toLowerCase().includes(needle))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [visible, q]);

  const picked = useMemo(() => new Set(selected || []), [selected]);

  const toggle = useCallback((name) => {
    const next = new Set(selected || []);
    if (next.has(name)) next.delete(name); else next.add(name);
    onChange([...next]);
  }, [selected, onChange]);
  pickRef.current = toggle;

  // Select all / Clear, over exactly what the list is showing -- the areas
  // chosen and the search box both narrow it, so "Select all" after typing
  // "ridge" picks the ridges and not all 161. It ADDS to the selection rather
  // than replacing it, so picking PHR's communities and then Del Mar Mesa's
  // keeps both; Clear takes away only the ones on screen, for the same reason.
  const listedNames = useMemo(() => listed.map((s) => s.name), [listed]);
  const allListedPicked = listedNames.length > 0 && listedNames.every((n) => picked.has(n));
  const pickAllListed = useCallback(() => {
    const next = new Set(selected || []);
    for (const n of listedNames) next.add(n);
    onChange([...next]);
  }, [selected, onChange, listedNames]);
  const clearListed = useCallback(() => {
    const next = new Set(selected || []);
    for (const n of listedNames) next.delete(n);
    onChange([...next]);
  }, [selected, onChange, listedNames]);

  const styleFor = useCallback((s, hover) => {
    const on = picked.has(s.name);
    if (on) return { color: PICKED, weight: 3, fillColor: PICKED, fillOpacity: hover ? 0.55 : 0.45 };
    return {
      color: '#ffffff', weight: 1.5, opacity: 1,
      fillColor: shadeFor(s.count),
      fillOpacity: hover ? 0.9 : (s.count ? 0.7 : 0.35),
    };
  }, [picked, shadeFor]);

  // Build the map once the panel is open and the shapes have arrived.
  useEffect(() => {
    if (!open || !shapes.length || !boxRef.current || mapRef.current) return;
    let dead = false;
    leaflet().then((L) => {
      if (dead || !boxRef.current) return;
      const map = L.map(boxRef.current, { zoomControl: true, attributionControl: true, scrollWheelZoom: true });
      mapRef.current = map;
      baseRef.current.sat = L.layerGroup([
        L.tileLayer(ESRI + 'World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: '&copy; Esri' }),
        L.tileLayer(ESRI + 'Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 }),
      ]);
      // Satellite shows immediately; Positron swaps in when MapLibre lands, and
      // if it never does the map stays usable rather than empty.
      baseRef.current.sat.addTo(map);
      maplibre().then(() => {
        if (dead || !mapRef.current) return;
        baseRef.current.light = L.maplibreGL({
          style: POSITRON_STYLE,
          attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> &middot; <a href="https://openfreemap.org" target="_blank" rel="noopener">OpenFreeMap</a>',
        });
        if (basemapRef.current === 'light') {
          map.removeLayer(baseRef.current.sat);
          baseRef.current.light.addTo(map);
        }
      }).catch(() => { /* vector tiles unavailable: satellite stands in */ });

      const every = [];
      for (const s of shapes) every.push(...s.ring);
      if (every.length > 2) {
        const world = [[-90, -180], [-90, 180], [90, 180], [90, -180]];
        fadeRef.current = L.polygon([world, grow(hull(every), 1.08)], {
          stroke: false, fillColor: '#f4f6f8', fillOpacity: 0.62, interactive: false,
        }).addTo(map);
      }
      for (const s of shapes) {
        const layer = L.polygon(s.ring, styleFor(s)).addTo(map);
        layer.bindTooltip(`${s.name} — ${s.count.toLocaleString()} parcels`, { sticky: true });
        layer.on('click', () => pickRef.current && pickRef.current(s.name));
        const held = layersRef.current.get(s.name) || { layers: [], s };
        held.layers.push(layer);
        layersRef.current.set(s.name, held);
      }
      const bounds = L.latLngBounds(every);
      if (bounds.isValid()) map.fitBounds(bounds, { padding: [24, 24] });
      setTimeout(() => map.invalidateSize(), 60);
    }).catch(() => setErr('The map library could not be loaded.'));
    return () => { dead = true; };
  }, [open, shapes, styleFor]);

  // Restyle on every selection change, and hide what the area filter excludes.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const show = new Set(visible.map((s) => s.name));
    for (const [name, held] of layersRef.current) {
      const want = show.has(name);
      for (const layer of held.layers) {
        if (want && !map.hasLayer(layer)) layer.addTo(map);
        if (!want && map.hasLayer(layer)) map.removeLayer(layer);
        if (want) layer.setStyle(styleFor(held.s));
      }
    }
  }, [visible, styleFor]);

  // Basemap toggle. Positron may not have loaded yet, in which case there is
  // nothing to switch to and satellite simply stays.
  useEffect(() => {
    basemapRef.current = basemap;
    const map = mapRef.current, b = baseRef.current;
    if (!map || !b.sat) return;
    const on = basemap === 'sat' ? b.sat : b.light, off = basemap === 'sat' ? b.light : b.sat;
    if (!on) return;
    if (off && map.hasLayer(off)) map.removeLayer(off);
    if (!map.hasLayer(on)) on.addTo(map);
    // No bringToBack here: MapLibre's layer sits in the same pane, so sending
    // the fade back puts it behind the base map, where it does nothing.
    if (fadeRef.current) fadeRef.current.setStyle({ fillOpacity: basemap === 'sat' ? 0.3 : 0.62 });
  }, [basemap]);

  // Tear the map down when the panel closes, so reopening starts clean.
  useEffect(() => {
    if (open) return;
    if (mapRef.current) { mapRef.current.remove(); mapRef.current = null; }
    layersRef.current = new Map();
    fadeRef.current = null;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [open, onClose]);

  // Zooming to a split community has to cover all of its pieces, not the first.
  const zoomTo = (name) => {
    const held = layersRef.current.get(name);
    if (!held || !mapRef.current || !held.layers.length) return;
    const all = held.layers[0].getBounds();
    for (const layer of held.layers.slice(1)) all.extend(layer.getBounds());
    mapRef.current.fitBounds(all, { maxZoom: 16, padding: [50, 50] });
  };

  if (!open) return null;
  // Counts are per community, so summing the shapes would double-count the
  // split ones.
  const uniqueShown = new Map();
  for (const s of visible) if (!uniqueShown.has(s.name)) uniqueShown.set(s.name, s.count);
  const totalShown = [...uniqueShown.values()].reduce((n, c) => n + c, 0);

  return (
    <div className="cmp-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="cmp-panel" role="dialog" aria-label="Pick communities on the map">
        <div className="cmp-head">
          <b>Pick communities on the map</b>
          <span className="cmp-dim">
            {picked.size ? `${picked.size} selected · ` : ''}
            {uniqueShown.size} communities · {totalShown.toLocaleString()} parcels
          </span>
          <div className="cmp-base">
            <button type="button" className={basemap === 'light' ? 'on' : ''} onClick={() => setBasemap('light')}>Map</button>
            <button type="button" className={basemap === 'sat' ? 'on' : ''} onClick={() => setBasemap('sat')}>Satellite</button>
          </div>
          <button type="button" className="cmp-x" onClick={onClose} aria-label="Close">×</button>
        </div>

        <div className="cmp-areas">
          <button type="button" className={areas.length === 0 ? 'on' : ''}
            onClick={() => setAreas([])}
            title="Every area. Clears the area chips; it does not clear the communities you have picked.">
            All areas ({new Set(shapes.map((s) => s.name)).size})
          </button>
          {(data?.areas || []).map((a) => {
            const n = new Set(shapes.filter((s) => s.area === a.name).map((s) => s.name)).size;
            if (!n) return null;
            const on = areas.includes(a.name);
            return (
              <button key={a.name} type="button" className={on ? 'on' : ''}
                title={on ? `Showing ${a.name}. Click to stop showing it.`
                          : `Add ${a.name} to what the list and the map show.`}
                onClick={() => setAreas(on ? areas.filter((x) => x !== a.name) : [...areas, a.name])}>
                {a.name} ({n})
              </button>
            );
          })}
        </div>

        <div className="cmp-body">
          <div className="cmp-side">
            <input className="cmp-search" placeholder="Search communities…" value={q}
              onChange={(e) => setQ(e.target.value)} />
            <div className="cmp-bulk">
              <button type="button" onClick={pickAllListed}
                disabled={listedNames.length === 0 || allListedPicked}
                title={areas.length || q.trim()
                  ? `Pick all ${listedNames.length} communities shown here`
                  : `Pick all ${listedNames.length} communities`}>
                Select all{listedNames.length ? ` (${listedNames.length})` : ''}
              </button>
              <button type="button" onClick={clearListed}
                disabled={!listedNames.some((n) => picked.has(n))}
                title="Unpick the communities shown here, leaving any others you have picked">
                Clear
              </button>
              {/* Said plainly, because the count that matters is the one being
                  carried back to the filter bar, not the one on screen. */}
              <span className="cmp-count">
                {picked.size ? `${picked.size} picked` : 'none picked'}
              </span>
            </div>
            <div className="cmp-list">
              {listed.length === 0 && <div className="cmp-empty">Nothing matches.</div>}
              {listed.map((s) => (
                <button key={s.name} type="button"
                  className={'cmp-item' + (picked.has(s.name) ? ' on' : '')}
                  onClick={() => toggle(s.name)}
                  onDoubleClick={() => zoomTo(s.name)}
                  onMouseEnter={() => {
                    const held = layersRef.current.get(s.name);
                    if (!held) return;
                    for (const layer of held.layers) {
                      if (mapRef.current?.hasLayer(layer)) { layer.setStyle(styleFor(s, true)); layer.bringToFront(); }
                    }
                  }}
                  onMouseLeave={() => {
                    const held = layersRef.current.get(s.name);
                    if (held) for (const layer of held.layers) layer.setStyle(styleFor(s));
                  }}>
                  <span className="cmp-dot" style={{ background: picked.has(s.name) ? PICKED : shadeFor(s.count) }} />
                  <span className="cmp-name">{s.name}</span>
                  <span className="cmp-n">{s.count.toLocaleString()}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="cmp-mapwrap">
            {busy && <div className="cmp-state">Loading the boundaries…</div>}
            {err && <div className="cmp-state cmp-err">{err}</div>}
            <div ref={boxRef} className="cmp-map" />
          </div>
        </div>

        <div className="cmp-foot">
          <span className="cmp-note">
            These are your Google My Maps boundaries, and they cover Carmel Valley only.
            Del Mar, Rancho Santa Fe and Fairbanks Ranch have parcels here but no shapes drawn,
            so they cannot be picked on the map — use the ZIP box for those.
          </span>
          <span className="cmp-spacer" />
          {picked.size > 0 && (
            <button type="button" className="cmp-clear" onClick={() => onChange([])}>Clear {picked.size}</button>
          )}
          <button type="button" className="cmp-done" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}

// The picker's own styling, so a page can use the picker without having to
// carry its rules. Both the Main Database and the MB Map render this; the
// rules are scoped to .cmp-* and .leaflet-container, so rendering it twice on
// one page would be harmless and rendering it nowhere is the only real risk.
export function CommunityPickerStyle() {
  return <style>{pickerCss}</style>;
}

const pickerCss = `
  /* Picking communities on the map. The shapes are the same Google My Maps
     boundaries that fill the Community column, drawn the way the public
     neighbourhood maps draw them. */
  .cmp-backdrop { position: fixed; inset: 0; background: rgba(14, 26, 34, 0.45);
    display: flex; align-items: center; justify-content: center; z-index: 900; padding: 24px; }
  .cmp-panel { background: #fff; border-radius: 12px; width: min(1180px, 100%); height: min(760px, 92vh);
    display: flex; flex-direction: column; overflow: hidden; box-shadow: 0 24px 60px rgba(0,0,0,.3); }
  .cmp-head { display: flex; align-items: center; gap: 12px; padding: 13px 16px; border-bottom: 1px solid #e6ecef; }
  .cmp-head b { font-size: 15px; color: #1a2630; }
  .cmp-dim { font-size: 12.5px; color: #6b7b85; }
  .cmp-base { margin-left: auto; display: flex; border: 1px solid #ccd6dd; border-radius: 7px; overflow: hidden; }
  .cmp-base button { border: none; background: #fff; padding: 5px 12px; font-size: 12.5px; cursor: pointer; color: #46535a; }
  .cmp-base button.on { background: #0b5c8a; color: #fff; }
  .cmp-x { border: none; background: none; font-size: 24px; line-height: 1; color: #6b7b85; cursor: pointer; padding: 0 4px; }
  .cmp-areas { display: flex; gap: 7px; flex-wrap: wrap; padding: 11px 16px; border-bottom: 1px solid #eef2f4; }
  .cmp-areas button { border: 1px solid #d6dfe4; background: #fff; border-radius: 999px;
    padding: 4px 12px; font-size: 12.5px; color: #42525c; cursor: pointer; }
  .cmp-areas button.on { background: #0b5c8a; border-color: #0b5c8a; color: #fff; }
  .cmp-body { flex: 1; display: flex; min-height: 0; }
  .cmp-side { width: 272px; border-right: 1px solid #eef2f4; display: flex; flex-direction: column; min-height: 0; }
  .cmp-search { margin: 11px; padding: 7px 10px; border: 1px solid #ccd6dd; border-radius: 7px; font-size: 13px; }
  .cmp-bulk { display: flex; align-items: center; gap: 6px; padding: 0 11px 9px; }
  .cmp-bulk button { border: 1px solid #d6dfe4; background: #fff; border-radius: 6px;
    padding: 4px 9px; font-size: 12px; color: #2b3a44; cursor: pointer; }
  .cmp-bulk button:hover:not(:disabled) { background: #f1f6f9; border-color: #b9c9d3; }
  .cmp-bulk button:disabled { opacity: 0.45; cursor: default; }
  .cmp-count { margin-left: auto; font-size: 11.5px; color: #6b7a85; white-space: nowrap; }
  .cmp-list { flex: 1; overflow: auto; padding: 0 7px 11px; }
  .cmp-item { display: flex; align-items: center; gap: 8px; width: 100%; border: none; background: none;
    padding: 6px 8px; border-radius: 6px; cursor: pointer; text-align: left; font-size: 13px; color: #2b3a44; }
  .cmp-item:hover { background: #f1f6f9; }
  .cmp-item.on { background: #e7f0fb; color: #0b4c8a; font-weight: 600; }
  .cmp-dot { width: 11px; height: 11px; border-radius: 3px; flex: none; }
  .cmp-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cmp-n { font-size: 12px; color: #78868f; font-variant-numeric: tabular-nums; }
  .cmp-empty { padding: 14px 10px; font-size: 13px; color: #78868f; }
  .cmp-mapwrap { flex: 1; position: relative; min-width: 0; }
  .cmp-map { position: absolute; inset: 0; }
  .cmp-state { position: absolute; z-index: 5; top: 12px; left: 12px; background: #fff; border: 1px solid #e0e7eb;
    border-radius: 7px; padding: 7px 12px; font-size: 13px; color: #46535a; }
  .cmp-err { color: #a3331f; border-color: #e7c3bb; }
  .cmp-foot { display: flex; align-items: center; gap: 12px; padding: 11px 16px; border-top: 1px solid #e6ecef; }
  .cmp-note { font-size: 12px; color: #6b7b85; max-width: 760px; line-height: 1.45; }
  .cmp-spacer { flex: 1; }
  .cmp-clear { border: 1px solid #ccd6dd; background: #fff; border-radius: 7px; padding: 6px 13px; font-size: 13px; cursor: pointer; color: #46535a; }
  .cmp-done { border: none; background: #0b5c8a; color: #fff; border-radius: 7px; padding: 7px 18px; font-size: 13px; font-weight: 600; cursor: pointer; }
  .leaflet-container { font: inherit; }
`;
