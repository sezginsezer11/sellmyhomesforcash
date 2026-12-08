import { NextResponse } from 'next/server';
import crypto from 'node:crypto';
import { supabaseAdmin } from '../../../lib/supabase';
import { isAdminEmail } from '../../../lib/admin-emails';

// Creating an account from the admin card, behind an invite code.
//
// The check has to live here rather than in the browser: anything the page can
// read, a stranger can read too. The code never leaves this process, and the
// account is created with the service key, so the anon key alone cannot make
// one -- provided public sign-ups are also turned off in the Supabase
// dashboard, which is the other half of this and cannot be done from code.
//
// With ADMIN_SIGNUP_CODE unset, sign-up is off. That is the safe default: an
// environment that forgot to set it should refuse everyone, not accept anyone.

function codeMatches(given) {
  const want = process.env.ADMIN_SIGNUP_CODE || '';
  if (!want) return false;
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(want, 'utf8');
  // timingSafeEqual throws on a length mismatch, which would itself leak the
  // length, so both sides are hashed to a fixed width first.
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export async function POST(request) {
  let body = {};
  try { body = await request.json(); } catch { /* handled below */ }

  const email = (body.email || '').toString().trim().toLowerCase();
  const password = (body.password || '').toString();
  const code = (body.code || '').toString();

  if (!process.env.ADMIN_SIGNUP_CODE) {
    return NextResponse.json({ error: 'Sign-up is turned off. Ask Sez to create the account.' }, { status: 403 });
  }
  if (!codeMatches(code)) {
    return NextResponse.json({ error: 'That invite code is not right.' }, { status: 403 });
  }
  if (!email || !email.includes('@')) {
    return NextResponse.json({ error: 'Enter a valid email address.' }, { status: 400 });
  }
  if (password.length < 12) {
    return NextResponse.json({ error: 'Use at least 12 characters.' }, { status: 400 });
  }

  const { data, error } = await supabaseAdmin.auth.admin.createUser({
    email, password, email_confirm: true,
  });
  if (error) {
    // Supabase says "already been registered" here. That is worth telling the
    // holder of a valid invite code, who would otherwise retry forever.
    return NextResponse.json({ error: error.message }, { status: 400 });
  }

  // Says whether the new account can actually see anything, so nobody is left
  // wondering why an account that was just created shows an empty screen.
  return NextResponse.json({
    ok: true,
    email: data.user.email,
    has_admin_access: isAdminEmail(data.user.email),
  });
}
