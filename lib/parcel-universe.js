import { supabaseAdmin } from './supabase';

// ===== rebuilding the stored parcel list =====
//
// public.mls_parcel_universe holds which homes exist in the four ZIPs and what
// each one's APN is -- worked out from 35,654 county address points, which is
// far too slow to do on every search (it was, and the searches timed out; see
// the top of add_mls_parcels_mapped_view.sql).
//
// It only goes out of date when parcels are ADDED, which means an MLS upload.
// A star, a tag, the map's community names and a parcel's seller score are
// still read live and need no rebuild.
//
// Since 21 December the per-parcel FLAGS are stored too, in
// public.parcel_flags: which lists a home is on, whether anyone has opened an
// email, what style its owner's address is, whether a listing failed to sell.
// They used to be worked out on every search, and that is what was timing out
// -- a two-filter search spent 1.2s scanning 98,197 owner contacts and 1.2s
// aggregating 32,495 listings before it could count anything, however few
// homes matched. Stored, the same search is 17ms.
//
// The price is that each of those flags now has a moment when it goes stale,
// so every import that feeds one calls refreshParcelFlags below. If you add a
// new source of a flag, add its refresh too, or the page will quietly show
// yesterday's answer.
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

// ===== rebuilding just the flags =====
//
// Cheaper than the universe (about 2.5s) and needed far more often: every
// import that touches owners, contacts, lead matches, RealScout activity,
// Real Geeks valuations or the Mailchimp tables changes a flag.
//
// Never throws, for the same reason as above: an import that worked should
// not report failure because the flags are a few seconds behind. A stale flag
// shows the previous answer, which is wrong but not alarming; a thrown error
// in the middle of an upload loses the upload.
export async function refreshParcelFlags() {
  const { data, error } = await supabaseAdmin.rpc('refresh_parcel_flags');
  if (!error) return { ok: true, detail: data };
  const missing = error.code === 'PGRST202' || error.code === '42883';
  console.error('refresh_parcel_flags failed:', error.message);
  return {
    ok: false,
    note: missing
      ? 'Lead, contact and Mailchimp flags were not rebuilt: run add_parcel_flags.sql in the Supabase SQL editor. The Parcels tab will show the flags as they were before this import.'
      : 'Lead, contact and Mailchimp flags were not rebuilt: ' + error.message,
  };
}
