// Load a PropStream property export into the farm schema, under each APN.
//
//   node tools/import_propstream.cjs <stage> <path-to-export.csv>
//   stages, in order: batch, rows, props, people, contacts
//
// THE RULE: everything a PropStream row knows about a home is filed under that
// home's 10-digit APN. Phones and emails go on the parcel, not on the name on
// the deed, because a skip trace is keyed by the parcel and a home with no
// owner record would otherwise have nowhere to put them.
//
// Nothing is ever overwritten and nothing is deleted. Existing property columns
// are only filled where they are empty; a phone or email already on a home is
// not filed twice. Every stage is idempotent, so a re-run writes nothing new --
// which is what makes it safe to stop half way and start again.
//
// Run the stages one at a time and read the counts each prints. After the last
// one, refresh the matviews (select public.refresh_parcel_universe()) or none
// of it appears on the Parcels tab: parcel_flags holds a snapshot.
//
// First loaded: the 14,297-row 92130 export of 22 December 2026.

// PropStream 92130 export -> farm schema, under each home's APN.
// Stages, run one at a time. Every stage is idempotent: re-running it writes
// nothing new. Nothing is ever overwritten and nothing is deleted.
const { createClient } = require(require('path').join(require('path').resolve(__dirname,'..'),'node_modules/@supabase/supabase-js/dist/index.cjs'));
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const root = path.resolve(__dirname, '..');
const CSV = process.argv[3];
const env = fs.readFileSync(path.join(root, '.env.local'),'utf8');
const get = (k) => (env.match(new RegExp('^'+k+'=(.*)$','m'))||[])[1].trim();
const URL = get('NEXT_PUBLIC_SUPABASE_URL'), KEY = get('SUPABASE_SERVICE_ROLE_KEY');
const pub  = createClient(URL, KEY, { auth:{persistSession:false} });
const farm = createClient(URL, KEY, { auth:{persistSession:false}, db:{schema:'farm'} });

const FILE = CSV ? path.basename(CSV) : null;
const NOTES = 'PropStream export, all saved properties, 92130, Dec 22 2026, uploaded by Sez. '
            + 'Phones, emails and people filed under each APN; nothing overwritten.';

// ---------- csv ----------
function parseLine(line){const out=[];let c='',inq=false;
  for(let i=0;i<line.length;i++){const ch=line[i];
    if(inq){ if(ch==='"'){ if(line[i+1]==='"'){c+='"';i++;} else inq=false; } else c+=ch; }
    else { if(ch==='"') inq=true; else if(ch===','){out.push(c);c='';} else c+=ch; } }
  out.push(c); return out;}
function readRows(){
  const txt = fs.readFileSync(CSV,'utf8');
  const lines = txt.split(/\r?\n/);
  const cols = parseLine(lines[0]);
  const rows = [];
  for (let i=1;i<lines.length;i++){
    if (!lines[i]) continue;
    const f = parseLine(lines[i]);
    const o = {}; cols.forEach((c,j)=>o[c]=f[j]);
    o.__row = i;                                  // 1-based row in the file
    const d = (o['APN']||'').replace(/\D/g,'');
    o.__apn = d.length===10 ? d : null;
    rows.push(o);
  }
  // One APN appears twice (4121 Via Candidiz #40). Keep the LATER row, per Sez.
  const byApn = new Map();
  for (const r of rows) if (r.__apn) byApn.set(r.__apn, r);
  return { rows, byApn };
}
const S  = (v) => { const x=(v==null?'':String(v)).trim(); return x || null; };
const NUM= (v) => { const x=(v==null?'':String(v)).replace(/[$,%,\s]/g,'').replace(/,/g,''); if(!x) return null; const n=Number(x); return Number.isFinite(n)?n:null; };
const INT= (v) => { const n=NUM(v); if(n==null) return null; const i=Math.round(n);
  // These columns are integer. PropStream carries a few impossible lot sizes
  // (a condo on 93,369 acres); what will not fit is left empty, not reshaped.
  return (i > 2147483647 || i < -2147483648) ? null : i; };
const DATE=(v) => { const s=S(v); if(!s) return null;
  let m=s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if(m){let[,mm,dd,yy]=m; if(yy.length===2) yy=(Number(yy)>50?'19':'20')+yy;
    return `${yy}-${mm.padStart(2,'0')}-${dd.padStart(2,'0')}`;}
  if(/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0,10);
  return null; };
// farm.properties.address_key: upper-cased, every non-alphanumeric stripped.
// v_mail_recipients compares the mailing address to it exactly this way to
// decide owner_lives_elsewhere, so a different shape would corrupt that field.
const addrKey = (a) => (a||'').toUpperCase().replace(/[^A-Z0-9]/g,'') || null;
const digits  = (s) => (s||'').replace(/\D/g,'').replace(/^1(?=\d{10}$)/,'');
const mailOf  = (s) => (s||'').trim().toLowerCase();
const isDnc   = (s) => /^(y|t|1|true|yes|public)/i.test((s||'').trim());

// farm.properties.property_type is constrained to these four. PropStream's own
// label is kept verbatim in import_rows.data, so nothing is lost by folding it.
function propType(v){
  const t=(v||'').toLowerCase();
  if(!t) return null;
  if(t.includes('vacant land')||t.includes('land (general)')) return 'land';
  if(t.includes('timeshare')||t.includes('common area')) return 'other';
  if(t.includes('condominium')||t.includes('duplex')||t.includes('multi-family')
     ||t.includes('townhouse')||t.includes('apartment')) return 'attached';
  if(t.includes('single family')||t.includes('(single)')) return 'single_family';
  return 'other';
}

const ENTITY = /\b(TRUST|TR|LLC|L L C|INC|CORP|COMPANY|CO|LP|LLP|PARTNERS|FOUNDATION|ESTATE|FAMILY|REVOCABLE|LIVING|SURVIVORS?|ET AL|BANK|ASSN|ASSOCIATION|HOLDINGS|PROPERTIES|INVESTMENTS?)\b/i;
// People for a home: the owner fields when they look like a person, else the
// buyers on the last sale. Owner 1/2 are two people, not two sales.
function peopleFor(r){
  const out=[];
  const f1=S(r['Owner 1 First Name']), l1=S(r['Owner 1 Last Name']);
  const f2=S(r['Owner 2 First Name']), l2=S(r['Owner 2 Last Name']);
  if (f1 && l1 && !ENTITY.test(f1+' '+l1)) {
    out.push({first:f1,last:l1,note:'PropStream owner.'});
    if (f2 && l2 && !ENTITY.test(f2+' '+l2)) out.push({first:f2,last:l2,note:'PropStream owner 2.'});
    return out;
  }
  for (const k of ['Last Sale Buyer Name 1','Last Sale Buyer Name 2']) {
    const b=S(r[k]); if(!b || ENTITY.test(b)) continue;
    const parts=b.split(/\s+/); if(parts.length<2) continue;
    out.push({first:parts.slice(1).join(' '), last:parts[0],
              note:'PropStream buyer on the last sale ('+(k.endsWith('1')?'1':'2')+').'});
  }
  return out;
}

const chunk = (a,n)=>{const o=[];for(let i=0;i<a.length;i+=n)o.push(a.slice(i,i+n));return o;};
async function all(client, table, cols, filter) {
  const out=[]; const PAGE=1000;
  for (let from=0;;from+=PAGE){
    let q=client.from(table).select(cols).range(from,from+PAGE-1);
    if (filter) q=filter(q);
    const {data,error}=await q; if(error) throw new Error(table+': '+error.message);
    out.push(...data); if(data.length<PAGE) break;
  }
  return out;
}
const statePath = path.join(root, '.propstream-import-state.json');
const loadState = ()=> fs.existsSync(statePath)? JSON.parse(fs.readFileSync(statePath,'utf8')) : {};
const saveState = (s)=> fs.writeFileSync(statePath, JSON.stringify(s,null,2));

// ---------- stages ----------
async function stageBatch(){
  const st=loadState();
  const {data:found}=await farm.from('import_batches').select('id,row_count').eq('file_name',FILE).limit(1);
  if (found && found.length){ st.batch_id=found[0].id; saveState(st);
    return console.log('batch already exists:', st.batch_id); }
  const id=crypto.randomUUID();
  const {rows}=readRows();
  const {error}=await farm.from('import_batches').insert({
    id, source:'other', file_name:FILE, row_count:rows.length, notes:NOTES });
  if(error) throw new Error(error.message);
  st.batch_id=id; saveState(st);
  console.log('batch created:', id, '| row_count', rows.length);
}

async function stageRows(){
  const st=loadState(); if(!st.batch_id) throw new Error('run stage batch first');
  const {count}=await farm.from('import_rows').select('id',{count:'exact',head:true}).eq('batch_id',st.batch_id);
  const {rows}=readRows();
  if ((count||0) >= rows.length) return console.log('import_rows already loaded:', count);
  if ((count||0) > 0) return console.log('PARTIAL import_rows ('+count+'), refusing to double-write; clear them first.');
  let done=0;
  for (const part of chunk(rows, 500)) {
    const payload = part.map(r=>{ const d={...r}; delete d.__row; delete d.__apn;
      // The detail panel finds a home's PropStream row by data->>_apn10, so the
      // key has to be in the stored row; without it the profile shows nothing.
      if (r.__apn) d._apn10 = r.__apn;
      return { batch_id: st.batch_id, row_number: r.__row, data: d }; });
    const {error}=await farm.from('import_rows').insert(payload);
    if(error) throw new Error(error.message);
    done+=part.length; process.stdout.write('\r  import_rows '+done+'/'+rows.length);
  }
  console.log('\n  done');
}

async function stageProps(){
  const st=loadState(); if(!st.batch_id) throw new Error('run stage batch first');
  const {byApn}=readRows();
  const existing=new Map((await all(farm,'properties',
    'apn,address_line,city,state,zip,address_key,property_type,beds,baths,living_sqft,lot_sqft,year_built,last_sale_date,last_sale_price'))
    .map(p=>[p.apn,p]));
  const toInsert=[], toUpdate=[];
  for (const [apn,r] of byApn) {
    const addr=S(r['Address']);
    if(!addr) continue;                               // address_line is NOT NULL
    const want={
      apn, address_line:addr, unit:null,
      city:S(r['City']), state:S(r['State'])||'CA', zip:S(r['Zip']),
      // address_key is GENERATED ALWAYS from address_line + unit; the database
      // computes it, so it is never sent.
      property_type:propType(r['Property Type']),
      beds:NUM(r['Bedrooms']), baths:NUM(r['Total Bathrooms']),
      living_sqft:INT(r['Building Sqft']), lot_sqft:INT(r['Lot Size Sqft']),
      year_built:INT(r['Year Built']),
      last_sale_date:DATE(r['Last Sale Date']), last_sale_price:NUM(r['Last Sale Amount']),
    };
    const cur=existing.get(apn);
    if(!cur){ toInsert.push(want); continue; }
    // Fill only what is missing. Never overwrite a value already on the row.
    const patch={};
    for (const k of ['city','state','zip','property_type','beds','baths',
                     'living_sqft','lot_sqft','year_built','last_sale_date','last_sale_price'])
      if ((cur[k]==null || cur[k]==='') && want[k]!=null) patch[k]=want[k];
    if (Object.keys(patch).length) toUpdate.push({apn, patch});
  }
  console.log('to insert:', toInsert.length, '| to fill gaps on:', toUpdate.length);
  let n=0;
  for (const part of chunk(toInsert,500)){
    const {error}=await farm.from('properties').insert(part);
    if(error) throw new Error('insert: '+error.message);
    n+=part.length; process.stdout.write('\r  inserted '+n+'/'+toInsert.length);
  }
  if(toInsert.length) console.log('');
  n=0;
  for (const u of toUpdate){
    const {error}=await farm.from('properties').update(u.patch).eq('apn',u.apn);
    if(error) throw new Error('update '+u.apn+': '+error.message);
    if(++n % 200===0) process.stdout.write('\r  filled '+n+'/'+toUpdate.length);
  }
  console.log('\r  filled '+n+'/'+toUpdate.length);
}

async function stagePeople(){
  const st=loadState(); if(!st.batch_id) throw new Error('run stage batch first');
  const {byApn}=readRows();
  const props=new Set((await all(farm,'properties','apn')).map(p=>p.apn));
  const have=new Set((await all(farm,'contacts','source,source_id',q=>q.eq('source','other')))
    .map(c=>c.source_id).filter(Boolean));
  const emailsByApn=new Map();
  for (const [apn,r] of byApn){
    const e=[1,2,3,4].map(n=>mailOf(r['Email '+n])).filter(Boolean);
    if(e.length) emailsByApn.set(apn,e);
  }
  const newContacts=[], links=[];
  let skippedNoProp=0;
  for (const [apn,r] of byApn){
    if(!props.has(apn)){ skippedNoProp++; continue; }   // FK would reject
    const ppl=peopleFor(r);
    ppl.forEach((p,i)=>{
      const sid='propstream:'+apn+':'+(i+1);
      if(have.has(sid)) return;
      const id=crypto.randomUUID();
      // Only the first person gets the home's first email: PropStream does not
      // say which address belongs to which person.
      const em=(i===0 && emailsByApn.get(apn)) ? emailsByApn.get(apn)[0] : null;
      newContacts.push({ id, first_name:p.first, last_name:p.last, email:em, phone:null,
        source:'other', source_id:sid, email_opt_in:false, notes:p.note });
      links.push({ contact_id:id, apn, relationship:'owner' });
    });
  }
  console.log('new contacts:', newContacts.length, '| links:', links.length,
              '| homes skipped (no property row):', skippedNoProp);
  let n=0;
  for (const part of chunk(newContacts,500)){
    const {error}=await farm.from('contacts').insert(part);
    if(error) throw new Error('contacts: '+error.message);
    n+=part.length; process.stdout.write('\r  contacts '+n+'/'+newContacts.length);
  }
  if(newContacts.length) console.log('');
  n=0;
  for (const part of chunk(links,500)){
    const {error}=await farm.from('contact_properties').upsert(part,{onConflict:'contact_id,apn',ignoreDuplicates:true});
    if(error) throw new Error('links: '+error.message);
    n+=part.length; process.stdout.write('\r  links '+n+'/'+links.length);
  }
  console.log('');
}

async function stageContacts(){
  const st=loadState(); if(!st.batch_id) throw new Error('run stage batch first');
  const {byApn}=readRows();
  const props=new Set((await all(farm,'properties','apn')).map(p=>p.apn));
  // What each home already has, so a value is never filed twice.
  const seen=new Map();
  for (const oc of await all(farm,'owner_contacts','apn,kind,value')){
    if(!oc.apn) continue;
    if(!seen.has(oc.apn)) seen.set(oc.apn,new Set());
    seen.get(oc.apn).add(oc.kind+'|'+(oc.kind==='phone'?digits(oc.value):mailOf(oc.value)));
  }
  // Attach to the home's current owner where there is one, so the existing
  // owner-keyed panel shows them too.
  const ownerByApn=new Map((await all(farm,'property_owners','apn,owner_id,is_current',
    q=>q.eq('is_current',true))).map(o=>[o.apn,o.owner_id]));
  const out=[]; let skippedNoProp=0;
  for (const [apn,r] of byApn){
    if(!props.has(apn)){ skippedNoProp++; continue; }
    const had=seen.get(apn)||new Set();
    const owner=ownerByApn.get(apn)||null;
    for (let i=1;i<=5;i++){
      const v=S(r['Phone '+i]); if(!v) continue;
      const d=digits(v); if(!d) continue;
      const k='phone|'+d; if(had.has(k)) continue; had.add(k);
      out.push({ owner_id:owner, apn, kind:'phone', value:v, label:S(r['Phone '+i+' Type']),
                 dnc:isDnc(r['Phone '+i+' DNC']), rank:i, source:'propstream', batch_id:st.batch_id });
    }
    for (let i=1;i<=4;i++){
      const v=S(r['Email '+i]); if(!v) continue;
      const m=mailOf(v); if(!m) continue;
      const k='email|'+m; if(had.has(k)) continue; had.add(k);
      out.push({ owner_id:owner, apn, kind:'email', value:v, label:null,
                 dnc:false, rank:i, source:'propstream', batch_id:st.batch_id });
    }
  }
  const ph=out.filter(o=>o.kind==='phone'), em=out.filter(o=>o.kind==='email');
  console.log('new phones:', ph.length, '(DNC:', ph.filter(o=>o.dnc).length+')',
              '| new emails:', em.length, '| skipped (no property row):', skippedNoProp);
  console.log('  with an owner attached:', out.filter(o=>o.owner_id).length,
              '| APN only:', out.filter(o=>!o.owner_id).length);
  let n=0;
  for (const part of chunk(out,500)){
    const {error}=await farm.from('owner_contacts').insert(part);
    if(error) throw new Error('owner_contacts: '+error.message);
    n+=part.length; process.stdout.write('\r  owner_contacts '+n+'/'+out.length);
  }
  console.log('');
}

const STAGES={ batch:stageBatch, rows:stageRows, props:stageProps, people:stagePeople, contacts:stageContacts };
(async()=>{
  const s=process.argv[2];
  if(!STAGES[s]){ console.log('usage: node tools/import_propstream.cjs <'+Object.keys(STAGES).join('|')+'> <export.csv>'); process.exit(1); }
  if(!CSV || !fs.existsSync(CSV)){ console.error('give the path to the export CSV as the second argument'); process.exit(1); }
  await STAGES[s]();
})().catch(e=>{ console.error('FAILED:', e.message); process.exit(1); });
