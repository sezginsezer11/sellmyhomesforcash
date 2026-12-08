import { NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../lib/supabase';
import { adminEmails, isAdminEmail } from '../../../lib/admin-emails';

// Setting a password for an admin account, from the admin screen.
//
// Two rules make this safe to expose at all:
//   1. The caller must already be signed in as an admin.
//   2. The account being changed must itself be on the ADMIN_EMAILS list.
// Without (2) this endpoint would be a way to take over any seller account in
// the project, which is a far larger power than the screen advertises.
//
// A password is never logged, never echoed back, and never stored anywhere but
// Supabase Auth, which hashes it.

async function requireAdmin(request) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data?.user || !isAdminEmail(data.user.email)) return null;
  return data.user;
}

async function findByEmail(email) {
  // listUsers is paged; the project has a handful of users, but page until the
  // address is found rather than assuming it is on the first page.
  for (let page = 1; page <= 20; page += 1) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page, perPage: 200 });
    if (error) return { error };
    const hit = (data.users || []).find((u) => (u.email || '').toLowerCase() === email);
    if (hit) return { user: hit };
    if ((data.users || []).length < 200) return { user: null };
  }
  return { user: null };
}

// Which admin addresses exist as accounts, and when each last signed in.
export async function GET(request) {
  const me = await requireAdmin(request);
  if (!me) return NextResponse.json({ error: 'Not authorized' }, { status: 401 });

  const wanted = adminEmails();
  const { data, error } = await supabaseAdmin.auth.admin.listUsers({ page: 1, perPage: 200 });
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const byEmail = new Map((data.users || []).map((u) => [(u.email || '').toLowerCase(), u]));
  const accounts = wanted.map((email) => {
    const u = byEmail.get(email);
    return {
      email,
      exists: !!u,
      confirmed: !!u?.email_confirmed_at,
      last_sign_in_at: u?.last_sign_in_at || null,
      created_at: u?.created_at || null,
      is_you: email === (me.email || '').toLowerCase(),
    };
  });
  return NextResponse.json({ accounts, env_set: !!process.env.ADMIN_EMAILS });
}

export async function POST(request) {
  const me = await requireAdmin(request);
  if (!me) return NextResponse.json({ error: 'Not authorized' }, { status: 401 });

  let body = {};
  try { body = await request.json(); } catch { /* handled by the checks below */ }

  const email = (body.email || '').toString().trim().toLowerCase();
  const password = (body.password || '').toString();

  if (!email) return NextResponse.json({ error: 'Which account?' }, { status: 400 });
  if (!adminEmails().includes(email)) {
    return NextResponse.json({
      error: 'That address is not on the admin list, so its password cannot be set here. Add it to ADMIN_EMAILS first.',
    }, { status: 403 });
  }
  // Supabase accepts six characters. This screen hands out keys to every lead
  // and every owner record in the project, so it asks for more.
  if (password.length < 12) {
    return NextResponse.json({ error: 'Use at least 12 characters.' }, { status: 400 });
  }

  const { user, error: findErr } = await findByEmail(email);
  if (findErr) return NextResponse.json({ error: findErr.message }, { status: 500 });

  if (!user) {
    const { data, error } = await supabaseAdmin.auth.admin.createUser({
      email, password, email_confirm: true,
    });
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ ok: true, email: data.user.email, created: true });
  }

  const { error } = await supabaseAdmin.auth.admin.updateUserById(user.id, { password });
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ ok: true, email, created: false });
}
