// Does the State Plane conversion in sangis_coords.cjs actually agree with
// reality? Compare it against the lat/lng Google already produced for the same
// parcels (mls_listings.lat/lng), parcel by parcel.
//
//   node tools/check_sangis_coords.cjs <points.csv>
//
// An address point and a geocoded address are not the same thing — one is the
// county's structure point, the other is Google's idea of the address — so a
// few tens of metres apart is agreement. Hundreds of kilometres means the
// projection parameters are wrong, which is exactly how the missing false
// northing was caught.

const path = require('path');
const fs = require('fs');
const root = path.resolve(__dirname, '..');
const { createClient } = require(path.join(root, 'node_modules/@supabase/supabase-js/dist/index.cjs'));
for (const line of fs.readFileSync(path.join(root, '.env.local'), 'utf8').split('\n')) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
}
const { readRows } = require('./load_sangis_points.cjs');
const { metresBetween } = require('./sangis_coords.cjs');

const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const ZIPS = ['92130', '92067', '92014', '92091'];

(async () => {
  const file = process.argv[2];
  if (!file) { console.error('usage: node tools/check_sangis_coords.cjs <points.csv>'); process.exit(1); }

  // One point per parcel from SanGIS — a condo building has many, and comparing
  // every one of them against a single geocoded address would measure the
  // building, not the projection.
  const sangis = new Map();
  for (const r of readRows(file)) {
    if (r.apn && r.lat != null && !sangis.has(r.apn)) sangis.set(r.apn, { lat: r.lat, lng: r.lng });
  }
  console.log('SanGIS parcels with a converted coordinate:', sangis.size);

  // Google's, read in stable order so paging can't repeat or skip rows.
  const google = new Map();
  for (const zip of ZIPS) {
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db.from('mls_listings')
        .select('apn_normalized,lat,lng,address')
        .like('postal_code', zip + '%')
        .not('lat', 'is', null).not('apn_normalized', 'is', null)
        .order('apn_normalized', { ascending: true }).order('id', { ascending: true })
        .range(from, from + 999);
      if (error) { console.error('ERR', error.message); process.exit(1); }
      for (const r of data || []) {
        const apn = (r.apn_normalized || '').replace(/\D/g, '');
        if (apn && !google.has(apn)) google.set(apn, { lat: r.lat, lng: r.lng, address: r.address });
      }
      if (!data || data.length < 1000) break;
    }
  }
  console.log('Parcels Google has already placed      :', google.size);

  const diffs = [];
  for (const [apn, g] of google) {
    const s = sangis.get(apn);
    if (s) diffs.push({ apn, metres: metresBetween(s, g), address: g.address });
  }
  diffs.sort((a, b) => a.metres - b.metres);
  const pct = (p) => diffs[Math.floor((diffs.length - 1) * p)];
  console.log('\ncompared          :', diffs.length, 'parcels in both');
  if (!diffs.length) return;
  console.log('median apart      :', pct(0.5).metres.toFixed(1), 'm');
  console.log('90th percentile   :', pct(0.9).metres.toFixed(1), 'm');
  console.log('99th percentile   :', pct(0.99).metres.toFixed(1), 'm');
  console.log('worst             :', diffs[diffs.length - 1].metres.toFixed(0), 'm  (' + diffs[diffs.length - 1].address + ')');
  console.log('over 200 m apart  :', diffs.filter((d) => d.metres > 200).length);
  console.log('over 1 km apart   :', diffs.filter((d) => d.metres > 1000).length);
  console.log('\nfurthest five:');
  for (const d of diffs.slice(-5)) console.log('  ', d.metres.toFixed(0).padStart(7), 'm', d.apn, d.address);
})();
