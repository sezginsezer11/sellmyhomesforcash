import { supabaseAdmin } from '../supabase';

// ===== street address -> APN =====
//
// Shared on purpose. The farm import uses it to decide which parcel an owner
// list row belongs to, and the lead matcher uses it to decide which parcel a
// RealScout or Real Geeks lead lives at. If those two ever disagreed, the same
// address would be one home during an upload and a different one on screen.
//
// Keys must come from lib/mls.js normalizeAddressKey() -- the same function
// that fills mls_listings.address_key and sangis_address_points.address_key.
// That is the only reason these tables join at all.

export const apnKey = (v) => (v || '').toString().replace(/\D/g, '');

const CHUNK = 200;
export const chunked = (arr, n = CHUNK) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

// The county's address points first, the MLS second. The county knows every
// parcel including the ones never listed; the MLS only knows what has been on
// the market, but it covers a few addresses the county export misses.
export async function resolveApnsByAddress(addressKeys) {
  const found = new Map();
  const sources = { sangis: 0, mls: 0 };
  const keys = [...new Set(addressKeys.filter(Boolean))];
  if (!keys.length) return { found, sources, note: null };

  let note = null;
  for (const part of chunked(keys)) {
    const { data, error } = await supabaseAdmin
      .from('sangis_address_points').select('address_key,apn').in('address_key', part);
    if (error) {
      // Not loaded yet (42P01) or not granted (42501): say so once, then fall
      // through to the MLS rather than failing the whole run.
      note = error.code === '42P01'
        ? 'The SanGIS address points are not loaded yet, so addresses were matched against the MLS only.'
        : 'SanGIS lookup unavailable (' + error.message + ') — matched against the MLS only.';
      break;
    }
    for (const r of data || []) {
      const apn = apnKey(r.apn);
      if (apn && r.address_key && !found.has(r.address_key)) { found.set(r.address_key, apn); sources.sangis++; }
    }
  }

  const stillMissing = keys.filter((k) => !found.has(k));
  for (const part of chunked(stillMissing)) {
    const { data, error } = await supabaseAdmin
      .from('mls_listings').select('address_key,apn_normalized')
      .in('address_key', part).not('apn_normalized', 'is', null);
    if (error) break;
    for (const r of data || []) {
      const apn = apnKey(r.apn_normalized);
      if (apn && r.address_key && !found.has(r.address_key)) { found.set(r.address_key, apn); sources.mls++; }
    }
  }
  return { found, sources, note };
}
