'use client';

import { useState, useEffect, useCallback } from 'react';
import { supabaseBrowser } from '../../../lib/supabase-browser';

// Admin accounts, and the one thing this screen is for: choosing a password
// for one of them. The password is typed here and sent straight to Supabase
// Auth, which hashes it. It is never stored by this app, never logged, and
// never read back -- there is nothing to show you afterwards but the fact that
// it changed.

function fmtDate(s) {
  if (!s) return '—';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export default function AdminUsersPage() {
  const [session, setSession] = useState(null);
  const [checking, setChecking] = useState(true);
  const [accounts, setAccounts] = useState([]);
  const [envSet, setEnvSet] = useState(true);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);

  // Which account's password is being set, and the two fields for it. Kept in
  // one place so switching accounts cannot leave a typed password behind in a
  // field you can no longer see.
  const [openFor, setOpenFor] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [show, setShow] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState('');
  const [saveErr, setSaveErr] = useState('');

  useEffect(() => {
    let done = false;
    supabaseBrowser.auth.getSession().then(({ data }) => {
      if (done) return;
      setSession(data.session);
      setChecking(false);
    });
    const { data: sub } = supabaseBrowser.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => { done = true; sub.subscription.unsubscribe(); };
  }, []);

  const load = useCallback(async (token) => {
    setLoading(true); setErr('');
    try {
      const res = await fetch('/api/admin-users', { headers: { Authorization: 'Bearer ' + token } });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j) setErr((j && j.error) || `Could not load the accounts (${res.status}).`);
      else { setAccounts(j.accounts || []); setEnvSet(j.env_set !== false); }
    } catch (e) {
      setErr('Could not load the accounts: ' + ((e && e.message) || 'the request failed'));
    }
    setLoading(false);
  }, []);

  useEffect(() => { if (session?.access_token) load(session.access_token); }, [session, load]);

  const closeForm = () => { setOpenFor(''); setPw(''); setPw2(''); setShow(false); setSaveErr(''); };

  const save = async (e) => {
    e.preventDefault();
    setSaveErr(''); setSaved('');
    if (pw !== pw2) { setSaveErr('The two passwords are different.'); return; }
    if (pw.length < 12) { setSaveErr('Use at least 12 characters.'); return; }
    setSaving(true);
    try {
      const res = await fetch('/api/admin-users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session.access_token },
        body: JSON.stringify({ email: openFor, password: pw }),
      });
      const j = await res.json().catch(() => null);
      if (!res.ok || !j?.ok) setSaveErr((j && j.error) || `Could not save it (${res.status}).`);
      else {
        setSaved(j.created
          ? `Account created for ${j.email}. It can sign in now.`
          : `New password saved for ${j.email}. Any session it already had stays signed in until it signs out.`);
        closeForm();
        load(session.access_token);
      }
    } catch (e2) {
      setSaveErr('Could not save it: ' + ((e2 && e2.message) || 'the request failed'));
    }
    setSaving(false);
  };

  if (checking) return <div className="u-wrap"><p>Loading…</p><style>{css}</style></div>;

  if (!session) {
    return (
      <div className="u-wrap">
        <h1>Admin accounts</h1>
        <p className="u-sub">Sign in first, then come back here.</p>
        <p><a className="u-tool" href="/admin">Go to admin sign in</a></p>
        <style>{css}</style>
      </div>
    );
  }

  return (
    <div className="u-wrap">
      <div className="u-head">
        <h1>Admin accounts</h1>
        <div className="u-head-right">
          <a className="u-tool" href="/admin">← Leads</a>
          <span className="u-me">{session.user.email}</span>
        </div>
      </div>

      <p className="u-sub">
        Everyone on the <code>ADMIN_EMAILS</code> list, and whether they have an account yet.
        Setting a password here takes effect immediately.
      </p>

      {!envSet && (
        <p className="u-warn">
          <b>ADMIN_EMAILS is not set on this environment</b>, so the list below is just the
          built-in fallback. Set it in Vercel to change who can sign in.
        </p>
      )}
      {err && <p className="u-err" role="alert">{err}</p>}
      {saved && <p className="u-ok">{saved}</p>}

      {loading && !accounts.length ? <p>Loading accounts…</p> : (
        <div className="u-list">
          {accounts.map((a) => (
            <div className="u-card" key={a.email}>
              <div className="u-row">
                <div>
                  <div className="u-email">
                    {a.email}
                    {a.is_you && <span className="u-pill">you</span>}
                    {!a.exists && <span className="u-pill warn">no account yet</span>}
                    {a.exists && !a.confirmed && <span className="u-pill warn">email not confirmed</span>}
                  </div>
                  <div className="u-meta">
                    {a.exists
                      ? <>Created {fmtDate(a.created_at)} · Last signed in {a.last_sign_in_at ? fmtDate(a.last_sign_in_at) : 'never'}</>
                      : <>No account exists for this address yet. Setting a password creates one.</>}
                  </div>
                </div>
                <button
                  className="u-btn"
                  onClick={() => (openFor === a.email ? closeForm() : (closeForm(), setOpenFor(a.email)))}
                >
                  {openFor === a.email ? 'Cancel' : (a.exists ? 'Set a new password' : 'Create account')}
                </button>
              </div>

              {openFor === a.email && (
                <form className="u-form" onSubmit={save}>
                  <label>
                    New password
                    <input
                      type={show ? 'text' : 'password'}
                      value={pw}
                      onChange={(e) => setPw(e.target.value)}
                      autoComplete="new-password"
                      minLength={12}
                      required
                      autoFocus
                    />
                  </label>
                  <label>
                    Again
                    <input
                      type={show ? 'text' : 'password'}
                      value={pw2}
                      onChange={(e) => setPw2(e.target.value)}
                      autoComplete="new-password"
                      minLength={12}
                      required
                    />
                  </label>
                  <label className="u-show">
                    <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} />
                    Show what I typed
                  </label>
                  <p className="u-hint">
                    At least 12 characters. Your browser&apos;s password manager can generate and
                    remember one for you — this screen will not show it to you again.
                  </p>
                  {saveErr && <p className="u-err" role="alert">{saveErr}</p>}
                  <button className="u-btn primary" type="submit" disabled={saving}>
                    {saving ? 'Saving…' : (a.exists ? 'Save new password' : 'Create account with this password')}
                  </button>
                </form>
              )}
            </div>
          ))}
        </div>
      )}

      <style>{css}</style>
    </div>
  );
}

const css = `
  .u-wrap { max-width: 760px; margin: 0 auto; padding: 28px 20px 64px; font-family: 'Jost',system-ui,sans-serif; color: #1c2b33; }
  .u-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 6px; }
  .u-head h1, .u-wrap > h1 { font-family: 'Cormorant Garamond',serif; font-size: 30px; margin: 0; }
  .u-head-right { display: flex; align-items: center; gap: 12px; }
  .u-tool { color: #296190; text-decoration: none; font-weight: 500; }
  .u-me { color: #6a7a82; font-size: 13.5px; }
  .u-sub { color: #6a7a82; font-size: 14.5px; line-height: 1.55; margin: 0 0 18px; }
  .u-sub code { background: #eef2f5; padding: 1px 5px; border-radius: 4px; font-size: 13px; }
  .u-list { display: flex; flex-direction: column; gap: 12px; }
  .u-card { background: #fff; border: 1px solid #e6e9ec; border-radius: 10px; padding: 16px 18px; }
  .u-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
  .u-email { font-weight: 500; font-size: 15.5px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .u-meta { color: #6a7a82; font-size: 13px; margin-top: 4px; }
  .u-pill { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; background: #eef2f5; color: #52636d; padding: 2px 7px; border-radius: 999px; }
  .u-pill.warn { background: #fdf0e6; color: #a1570a; }
  .u-btn { background: #fff; border: 1px solid #c9d3da; color: #1c2b33; border-radius: 7px; padding: 8px 14px; cursor: pointer; font: inherit; font-size: 14px; }
  .u-btn:hover { border-color: #296190; color: #296190; }
  .u-btn.primary { background: #296190; border-color: #296190; color: #fff; }
  .u-btn.primary:disabled { opacity: .6; cursor: default; }
  .u-form { margin-top: 14px; padding-top: 14px; border-top: 1px solid #eef1f3; display: flex; flex-direction: column; gap: 10px; max-width: 360px; }
  .u-form label { display: flex; flex-direction: column; gap: 4px; font-size: 13.5px; color: #52636d; }
  .u-form input[type=password], .u-form input[type=text] { border: 1px solid #c9d3da; border-radius: 7px; padding: 9px 11px; font: inherit; font-size: 15px; }
  .u-show { flex-direction: row !important; align-items: center; gap: 7px !important; }
  .u-hint { color: #6a7a82; font-size: 12.5px; line-height: 1.5; margin: 0; }
  .u-err { color: #8a2020; font-size: 13.5px; margin: 2px 0 0; }
  .u-ok { color: #1c5b34; font-size: 14px; background: #eef7f1; border: 1px solid #cfe6d8; border-radius: 8px; padding: 10px 12px; }
  .u-warn { color: #a1570a; font-size: 14px; background: #fdf6ee; border: 1px solid #f0dcc4; border-radius: 8px; padding: 10px 12px; }
`;
