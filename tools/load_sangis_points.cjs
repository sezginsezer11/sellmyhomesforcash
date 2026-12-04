// Load the SanGIS "Address Points to APN" export into public.sangis_address_points.
//
//   node tools/load_sangis_points.cjs <points.csv> [--replace] [--dry-run]
//
// The file is the four-ZIP extract of San Diego County's address points: one
// row per address, carrying the APN it sits on. It is what turns an owner list
// keyed by street address into one keyed by APN, and it covers homes that have
// never been listed, which the MLS by definition cannot.
//
// --replace empties the table first, which is what a monthly refresh wants;
// without it rows are appended. --dry-run parses and converts but writes
// nothing, for checking a new file before it touches the database.
//
// address_key is built by the project's own normalizeAddressKey, the same
// function that fills mls_listings.address_key, so the two join directly. If
// that function changes, this table has to be reloaded or the join quietly
// stops matching.

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const { stateplane6ToLatLng } = require('./sangis_coords.cjs');

// A small CSV reader rather than a dependency: quoted fields with embedded
// commas do appear (community names), so splitting on commas is not enough.
function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = false;
      } else cur += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

const clean = (v) => {
  const s = (v == null ? '' : String(v)).trim();
  return s && s.toLowerCase() !== 'null' ? s : null;
};
// ADDRNMBR arrives as "16066.000000000000000".
const num = (v) => {
  const s = clean(v);
  if (!s) return null;
  return s.replace(/\.0+$/, '');
};

// "6061 W AFRICAN HOLLY TRL" out of the parts SanGIS publishes separately.
function addressLine(r) {
  return [r.addr_number, r.addr_frac, r.addr_pre_dir, r.addr_name, r.addr_suffix, r.addr_post_dir]
    .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim() || null;
}

function* readRows(file) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  // Strip the UTF-8 BOM the export starts with, or the first header name
  // ("OID_") never matches.
  const header = parseCsvLine(lines[0].replace(/^﻿/, '')).map((h) => h.trim().toUpperCase());
  const at = (cells, name) => {
    const i = header.indexOf(name);
    return i === -1 ? null : cells[i];
  };
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const cells = parseCsvLine(lines[i]);
    const r = {
      apn: (clean(at(cells, 'APN')) || '').replace(/\D/g, '') || null,
      parcel_id: clean(at(cells, 'PARCELID')),
      addr_number: num(at(cells, 'ADDRNMBR')),
      addr_frac: clean(at(cells, 'ADDRFRAC')),
      addr_pre_dir: clean(at(cells, 'ADDRPDIR')),
      addr_name: clean(at(cells, 'ADDRNAME')),
      addr_post_dir: clean(at(cells, 'ADDRPOSTD')),
      addr_suffix: clean(at(cells, 'ADDRSFX')),
      addr_unit: clean(at(cells, 'ADDRUNIT')),
      jurisdiction: clean(at(cells, 'ADDRJUR')),
      zip: clean(at(cells, 'ADDRZIP')),
      community: clean(at(cells, 'COMMUNITY')),
      address_type: clean(at(cells, 'ADDRESS_TYPE')),
      x: Number(at(cells, 'X_COORD')),
      y: Number(at(cells, 'Y_COORD')),
    };
    r.address_line = addressLine(r);
    const ll = stateplane6ToLatLng(r.x, r.y);
    r.lat = ll ? ll.lat : null;
    r.lng = ll ? ll.lng : null;
    yield r;
  }
}

module.exports = { readRows, parseCsvLine };

if (require.main === module) {
  const { createClient } = require(path.join(root, 'node_modules/@supabase/supabase-js/dist/index.cjs'));
  // .env.local is not loaded outside Next.js, so read it here.
  for (const line of fs.readFileSync(path.join(root, '.env.local'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  const { normalizeAddressKey } = require(path.join(root, 'lib/mls.js'));
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false },
  });

  const file = process.argv[2];
  const replace = process.argv.includes('--replace');
  const dryRun = process.argv.includes('--dry-run');
  if (!file) {
    console.error('usage: node tools/load_sangis_points.cjs <points.csv> [--replace] [--dry-run]');
    process.exit(1);
  }

  (async () => {
    const batch = [];
    let read = 0, skipped = 0, inserted = 0, withCoords = 0;
    const apns = new Set();

    const flush = async () => {
      if (!batch.length) return;
      if (!dryRun) {
        const { error } = await db.from('sangis_address_points').insert(batch);
        if (error) { console.error('\ninsert failed:', error.message); process.exit(1); }
      }
      inserted += batch.length;
      batch.length = 0;
      process.stdout.write(`\r  ${dryRun ? 'prepared' : 'inserted'} ${inserted}…`);
    };

    if (replace && !dryRun) {
      const { error } = await db.from('sangis_address_points').delete().gt('id', 0);
      if (error) { console.error('could not empty the table:', error.message); process.exit(1); }
      console.log('emptied sangis_address_points');
    }

    for (const r of readRows(file)) {
      read++;
      // A point with neither an address nor an APN is no use as a lookup.
      if (!r.address_line && !r.apn) { skipped++; continue; }
      if (r.apn) apns.add(r.apn);
      if (r.lat != null) withCoords++;
      batch.push({
        apn: r.apn,
        parcel_id: r.parcel_id,
        addr_number: r.addr_number,
        addr_frac: r.addr_frac,
        addr_pre_dir: r.addr_pre_dir,
        addr_name: r.addr_name,
        addr_post_dir: r.addr_post_dir,
        addr_suffix: r.addr_suffix,
        addr_unit: r.addr_unit,
        jurisdiction: r.jurisdiction,
        zip: r.zip,
        community: r.community,
        address_type: r.address_type,
        address_line: r.address_line,
        address_key: normalizeAddressKey(r.address_line, r.zip),
        lat: r.lat,
        lng: r.lng,
      });
      if (batch.length >= 500) await flush();
    }
    await flush();

    console.log(`\nread ${read}, ${dryRun ? 'prepared' : 'inserted'} ${inserted}, skipped ${skipped}`);
    console.log('distinct parcels :', apns.size);
    console.log('with coordinates :', withCoords);

    if (!dryRun) {
      const { count } = await db.from('sangis_address_points').select('id', { count: 'exact', head: true });
      console.log('rows in table now:', count);

      // These points ARE the county half of the Main Database, so a fresh load
      // means the stored parcel list is out of date until it is rebuilt.
      const { data, error } = await db.rpc('refresh_parcel_universe');
      console.log('parcel list     :', error ? 'NOT rebuilt — ' + error.message : data);
    }
  })().catch((e) => { console.error('ERR', e.message); process.exit(1); });
}
