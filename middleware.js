import { NextResponse } from 'next/server';

// Gate every farm API route in one place.
//
// Each admin route also checks the caller itself (requireAdmin), and those stay
// — this is defence in depth, not a replacement. What it buys is that the check
// is default-on: a farm route added later is covered the day it is written,
// whether or not whoever wrote it remembered. These routes run with the service
// role key, so an unprotected one would serve every parcel, owner name and
// mailing address to anyone who found the URL.
//
// It deliberately does NOT cover the /admin/farm page. The admin pages sign in
// with supabaseBrowser, which keeps the session in localStorage, so no cookie
// reaches middleware and gating the page would lock out real admins. The page
// holds no data of its own — every row arrives through /api/farm, which is
// gated here.
//
// Verifying the token is an HTTP call to Supabase rather than supabase-js, to
// keep the client library out of the edge bundle. The anon key is the apikey;
// the caller's own token is what identifies them.

function adminEmails() {
  return (process.env.ADMIN_EMAILS || 'sez@carmelvalley.com')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

const deny = (reason) =>
  NextResponse.json({ error: 'Not authorized', reason }, { status: 401 });

export async function middleware(request) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return deny('no token');

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  // Without these the check cannot run, and a check that cannot run must fail
  // closed rather than wave the request through.
  if (!url || !anon) return deny('auth not configured');

  let email = null;
  try {
    const res = await fetch(url + '/auth/v1/user', {
      headers: { apikey: anon, Authorization: 'Bearer ' + token },
    });
    if (!res.ok) return deny('token rejected');
    email = (await res.json())?.email || null;
  } catch {
    return deny('auth check failed');
  }

  if (!email || !adminEmails().includes(email.toLowerCase())) return deny('not an admin');

  return NextResponse.next();
}

export const config = {
  // The routes that serve other people's personal details -- parcel owners
  // and their phone numbers, Real Geeks leads and the private notes agents
  // write about them, and which lead lives at which address. Widening this to
  // every /api path would double the auth call on routes that serve public
  // listing data for no gain, and matching /admin/* would lock out the
  // localStorage-based sign-in described above.
  matcher: [
    '/api/farm/:path*', '/api/farm',
    '/api/realgeeks/:path*', '/api/realgeeks',
    '/api/lead-match/:path*', '/api/lead-match',
  ],
};
