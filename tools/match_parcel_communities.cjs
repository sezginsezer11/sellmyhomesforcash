// Tag every parcel with the community and area from Sez's Google My Maps.
//
//   node tools/match_parcel_communities.cjs [--dry-run]
//
// THE RULE: community and area come from the map boundaries, never from the
// MLS's own community / subdivision / neighborhood text. See
// add_parcel_communities.sql for why.
//
// For each APN it takes one coordinate and tests it against the 175 polygons in
// public.community_boundaries:
//
//   1. the SanGIS address point   -- the county's own situs point, and the only
//                                    source that covers never-listed homes
//   2. the MLS geocode            -- for parcels SanGIS doesn't carry
//
// A condo building has many address points on one APN. They are a few metres
// apart and in the same polygon, so the first one is used; where a parcel's
// points disagree, the disagreement is reported rather than silently resolved.

const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const { createClient } = require(path.join(root, 'node_modules/@supabase/supabase-js/dist/index.cjs'));
for (const line of fs.readFileSync(path.join(root, '.env.local'), 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

const ZIPS = ['92130', '92067', '92014', '92091'];
const zipFilter = ZIPS.map((z) => `postal_code.like.${z}*`).join(',');

// Ray casting, the same test lib/kml.js uses — repeated here because that file
// is ESM and this script is not, and a copy of eight lines beats a build step.
function pointInRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const hit = (yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

// Unlike lib/kml.js matchCommunity(), this returns the polygon itself: the area
// is the layer it belongs to, which the name alone can't give.
function findPolygon(lat, lng, polygons) {
  for (const p of polygons) {
    if (p.geometry_type === 'polygon' && pointInRing(lng, lat, p.ring)) return p;
  }
  return null;
}

async function pageAll(build, order = 'id') {
  let all = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().order(order, { ascending: true }).range(from, from + 999);
    if (error) return { data: null, error };
    all = all.concat(data || []);
    if (!data || data.length < 1000) break;
  }
  return { data: all, error: null };
}

(async () => {
  const dryRun = process.argv.includes('--dry-run');

  const { data: polygons, error: polyErr } = await db
    .from('community_boundaries').select('name,layer,geometry_type,ring');
  if (polyErr) { console.error('could not read the map:', polyErr.message); process.exit(1); }
  const rings = (polygons || []).filter((p) => p.geometry_type === 'polygon');
  console.log('map polygons     :', rings.length, 'in', new Set(rings.map((p) => p.layer)).size, 'layers');
  if (!rings.length) { console.error('No community boundaries uploaded yet.'); process.exit(1); }

  // ---- one coordinate per parcel ----
  const coord = new Map();   // apn -> { lat, lng, coord_source }
  const multi = [];          // parcels whose own address points disagree

  const { data: points, error: ptErr } = await pageAll(() => db
    .from('sangis_address_points').select('apn,lat,lng').not('apn', 'is', null).not('lat', 'is', null));
  if (ptErr) { console.error('could not read the address points:', ptErr.message); process.exit(1); }
  const perApn = new Map();
  for (const p of points || []) {
    const list = perApn.get(p.apn) || [];
    list.push(p);
    perApn.set(p.apn, list);
  }
  for (const [apn, list] of perApn) {
    coord.set(apn, { lat: list[0].lat, lng: list[0].lng, coord_source: 'sangis' });
    if (list.length > 1) {
      const names = new Set(list.map((p) => {
        const hit = findPolygon(Number(p.lat), Number(p.lng), rings);
        return hit ? hit.name : '';
      }));
      if (names.size > 1) multi.push({ apn, names: [...names] });
    }
  }
  console.log('from SanGIS      :', coord.size, 'parcels');

  // The MLS fills the gaps — parcels SanGIS has no point for.
  const { data: mls, error: mlsErr } = await pageAll(() => db
    .from('mls_parcels').select('apn_normalized,lat,lng').or(zipFilter)
    .not('apn_normalized', 'is', null).not('lat', 'is', null).neq('lat', 0), 'group_key');
  if (mlsErr) { console.error('could not read the MLS parcels:', mlsErr.message); process.exit(1); }
  let fromMls = 0;
  for (const r of mls || []) {
    const apn = (r.apn_normalized || '').replace(/\D/g, '');
    if (!apn || coord.has(apn)) continue;
    coord.set(apn, { lat: r.lat, lng: r.lng, coord_source: 'mls' });
    fromMls++;
  }
  console.log('from the MLS     :', fromMls, 'more');
  console.log('parcels to test  :', coord.size);

  // ---- the test itself ----
  const rows = [];
  const byArea = new Map();
  let inside = 0, outside = 0;
  for (const [apn, c] of coord) {
    const hit = findPolygon(Number(c.lat), Number(c.lng), rings);
    if (hit) { inside++; byArea.set(hit.layer, (byArea.get(hit.layer) || 0) + 1); }
    else outside++;
    rows.push({
      apn,
      community: hit ? hit.name : '',     // '' = tested, outside every boundary
      area: hit ? (hit.layer || null) : '',
      lat: c.lat, lng: c.lng, coord_source: c.coord_source,
      matched_at: new Date().toISOString(),
    });
  }

  console.log('\nin a community   :', inside);
  console.log('outside every one:', outside);
  console.log('\nby area:');
  for (const [area, n] of [...byArea].sort((a, b) => b[1] - a[1])) console.log('  ', String(n).padStart(6), area || '(no layer)');
  if (multi.length) {
    console.log('\nparcels whose own address points land in different communities:', multi.length);
    for (const m of multi.slice(0, 5)) console.log('   ', m.apn, '->', m.names.map((n) => n || '(outside)').join(' / '));
  }

  if (dryRun) { console.log('\n--dry-run: nothing written'); return; }

  let written = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const part = rows.slice(i, i + 500);
    const { error } = await db.from('parcel_communities').upsert(part, { onConflict: 'apn' });
    if (error) {
      console.error('\nwrite failed:', error.code === '42P01'
        ? 'run add_parcel_communities.sql in the Supabase SQL editor first'
        : error.message);
      process.exit(1);
    }
    written += part.length;
    process.stdout.write(`\r  written ${written}…`);
  }
  console.log(`\nwrote ${written} rows`);
})();
