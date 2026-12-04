import { supabaseAdmin } from './supabase';

// ===== rebuilding the stored parcel list =====
//
// public.mls_parcel_universe holds which homes exist in the four ZIPs and what
// each one's APN is -- worked out from 35,654 county address points, which is
// far too slow to do on every search (it was, and the searches timed out; see
// the top of add_mls_parcels_mapped_view.sql).
//
// It only goes out of date when parcels are ADDED, which means an MLS upload.
// Everything else the Main Database shows -- flags, tags, the map's community
// names, which leads point at a parcel -- is read live and needs no rebuild.
//
// Never throws. A failed rebuild means the list is a little behind, not that
// the upload that just succeeded should report failure: a parcel uploaded
// since the last rebuild still appears, carrying whatever APN its own export
// gave it.
export async function refreshParcelUniverse() {
  const { data, error } = await supabaseAdmin.rpc('refresh_parcel_universe');
  if (!error) return { ok: true, detail: data };
  const missing = error.code === 'PGRST202' || error.code === '42883';
  console.error('refresh_parcel_universe failed:', error.message);
  return {
    ok: false,
    note: missing
      ? 'The parcel list was not rebuilt: run add_mls_parcels_mapped_view.sql in the Supabase SQL editor. New parcels still appear, with the APN their own export carried.'
      : 'The parcel list was not rebuilt: ' + error.message,
  };
}
