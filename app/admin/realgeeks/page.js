'use client';

import { useState, useEffect } from 'react';
import { supabaseBrowser } from '../../../lib/supabase-browser';
import { RealGeeksLeads, RealGeeksUpload, RealGeeksStyle } from '../../../components/admin/RealGeeksLeads';

// Real Geeks on its own page. The list and the upload live in
// components/admin/RealGeeksLeads.js because the Main Database mounts the same
// two as tabs -- this page is the auth gate and the header around them.

export default function RealGeeksPage() {
  const [session, setSession] = useState(null);
  const [checking, setChecking] = useState(true);
  const [tab, setTab] = useState('leads');
  const token = () => session?.access_token;

  useEffect(() => {
    let done = false;
    supabaseBrowser.auth.getSession().then(({ data }) => {
      if (done) return;
      setSession(data.session); setChecking(false);
    });
    const t = setTimeout(() => { if (!done) setChecking(false); }, 6000);
    const { data: sub } = supabaseBrowser.auth.onAuthStateChange((_e, s) => setSession(s));
    return () => { done = true; clearTimeout(t); sub.subscription.unsubscribe(); };
  }, []);

  if (checking) return <div className="rg-wrap"><p>Loading…</p><RealGeeksStyle /></div>;
  if (!session) return (
    <div className="rg-wrap"><p>Please <a href="/admin">sign in</a> first.</p><RealGeeksStyle /></div>
  );

  return (
    <div className="rg-wrap">
      <div className="rg-head">
        <h1>Real Geeks</h1>
        <div className="rg-headright">
          <a className="rg-link" href="/admin/farm">Main Database</a>
          <a className="rg-link" href="/admin/map">MB Map</a>
          <a className="rg-link" href="/admin/market-data">Off Market</a>
          <a className="rg-link" href="/admin/realscout">RealScout</a>
          <a className="rg-link on" aria-current="page" href="/admin/realgeeks">Real Geeks</a>
          <a className="rg-link" href="/admin/comps">Comps</a>
          <a className="rg-link" href="/admin">Leads</a>
          <span className="rg-me">{session.user.email}</span>
        </div>
      </div>

      <div className="rg-tabs">
        <button className={'rg-tab' + (tab === 'leads' ? ' on' : '')} onClick={() => setTab('leads')}>Leads</button>
        <button className={'rg-tab' + (tab === 'upload' ? ' on' : '')} onClick={() => setTab('upload')}>Upload</button>
      </div>

      {tab === 'leads' ? <RealGeeksLeads token={token} /> : <RealGeeksUpload token={token} />}
      <RealGeeksStyle />
    </div>
  );
}
