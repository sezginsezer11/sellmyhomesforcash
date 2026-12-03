import Papa from 'papaparse';
import { toNum } from '../mls';

// ===== Real Geeks lead export =====
//
// Real Geeks gives no API, so the leads arrive as a file exported from
// leads.realgeeks.com. Same approach as lib/farm/import.js: map by header
// NAME rather than column position, keep every row verbatim, and report the
// headers that matched nothing instead of dropping them quietly.
//
// The export seen so far has 54 columns. All 54 are mapped below, so
// `unmapped` coming back non-empty means Real Geeks changed the export — which
// is worth knowing the day it happens, not six uploads later.

function normHeader(h) {
  return (h || '').toString().toLowerCase().replace(/[^a-z0-9]/g, '');
}

const HEADER_MAP = {
  // who they are
  firstname: 'first_name', lastname: 'last_name', email: 'email',
  phone: 'phone', alternatephone: 'alternate_phone', officephone: 'office_phone', fax: 'fax',

  // where they are. Real Geeks labels it "Street Address"; some older exports
  // say just "Address".
  streetaddress: 'street', address: 'street',
  city: 'city', state: 'state', zip: 'zip', zipcode: 'zip',

  // how Real Geeks files them
  type: 'lead_type', source: 'source', sourcedetails: 'source_details',
  status: 'status', timeframe: 'timeframe', urgency: 'urgency', area: 'area',
  assignedagent: 'assigned_agent', assignedlender: 'assigned_lender',

  // what they said they want
  hometype: 'home_type',
  minimumbedrooms: 'min_beds', minimumbathrooms: 'min_baths',
  minimumprice: 'min_price', maximumprice: 'max_price',
  squarefootage: 'square_footage',
  averagepropertyprice: 'average_property_price',
  numberofsearches: 'number_of_searches',

  // notes
  importantnotes: 'important_notes', miscnotes: 'misc_notes',

  // the second person on the lead
  secondcontactname: 'second_name', secondcontactemail: 'second_email',
  secondcontactphone: 'second_phone', secondcontactcellphone: 'second_cell_phone',
  secondcontactofficephone: 'second_office_phone', secondcontactfax: 'second_fax',
  secondcontactaddress: 'second_street', secondcontactcity: 'second_city',
  secondcontactstate: 'second_state', secondcontactzip: 'second_zip',

  // flags
  wrongnumber: 'wrong_number', bademail: 'bad_email',
  optedoutemail: 'opted_out_email', optedinlendertcpa: 'opted_in_lender_tcpa',

  // timestamps
  startdate: 'start_date', lastactiveat: 'last_active_at',
  lastcommunicationat: 'last_communication_at',
  lastfavoritedpropertyat: 'last_favorited_at',
  lastsharedpropertyviaemailat: 'last_shared_property_at',
  lastpropertyvaluationat: 'last_valuation_at',

  // identity and links
  tags: 'tags', uniqueidentifier: 'id', leadmanagerurl: 'lead_manager_url',
  propertyvaluationaddress: 'property_valuation_address',
};

const TEXT_FIELDS = [
  'first_name', 'last_name', 'email', 'phone', 'alternate_phone', 'office_phone', 'fax',
  'street', 'city', 'state', 'zip', 'lead_type', 'source', 'source_details', 'status',
  'timeframe', 'urgency', 'area', 'assigned_agent', 'assigned_lender', 'home_type',
  'important_notes', 'misc_notes', 'second_name', 'second_email', 'second_phone',
  'second_cell_phone', 'second_office_phone', 'second_fax', 'second_street',
  'second_city', 'second_state', 'second_zip', 'property_valuation_address',
  'lead_manager_url',
];
const NUM_FIELDS = ['min_beds', 'min_baths', 'min_price', 'max_price', 'square_footage', 'average_property_price'];
const INT_FIELDS = ['number_of_searches'];
const BOOL_FIELDS = ['wrong_number', 'bad_email', 'opted_out_email', 'opted_in_lender_tcpa'];
const STAMP_FIELDS = ['start_date', 'last_active_at', 'last_communication_at',
  'last_favorited_at', 'last_shared_property_at', 'last_valuation_at'];

// "TRUE"/"FALSE" is what the export writes, but a blank cell is not FALSE --
// it means Real Geeks was never told. The difference matters: "we were told
// not to email" and "nobody ever said" are not the same permission.
export function parseBool(v) {
  const s = (v == null ? '' : String(v)).trim().toLowerCase();
  if (!s) return null;
  if (['true', 't', 'yes', 'y', '1'].includes(s)) return true;
  if (['false', 'f', 'no', 'n', '0'].includes(s)) return false;
  return null;
}

// "2017-11-02 11:02:53 -1000" -- a space before the UTC offset, and the offset
// written without a colon. Date can't be trusted to read that the same way in
// every runtime, so it is rewritten to ISO 8601 first and only then parsed.
// The offset is kept, not discarded: dropping it would move every timestamp in
// this file by ten hours.
export function parseStamp(v) {
  const s = (v == null ? '' : String(v)).trim();
  if (!s) return null;
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*([+-]\d{2}):?(\d{2})?$/);
  if (m) {
    const [, y, mo, d, time, offH, offM] = m;
    const t = time.length === 5 ? time + ':00' : time;
    const iso = `${y}-${mo}-${d}T${t}${offH}:${offM || '00'}`;
    const dt = new Date(iso);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  }
  const dt = new Date(s);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
}

// "notvisited, only sez, pardee homes" -> three tags. Case and surrounding
// space are theirs to keep: "Only Sez" and "only sez" are the same tag to a
// person, so they are folded together, keeping the first spelling seen.
export function parseTags(v) {
  const s = (v == null ? '' : String(v)).trim();
  if (!s) return [];
  const out = [];
  const seen = new Set();
  for (const part of s.split(',')) {
    const t = part.trim();
    if (!t) continue;
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

// Digits only, so the same number typed as (858) 755-2305 and 8587552305
// counts once. Kept alongside the number as typed, never instead of it.
export const phoneDigits = (v) => {
  const d = (v == null ? '' : String(v)).replace(/\D/g, '');
  if (!d) return null;
  // 1-858-755-2305 and 858-755-2305 are one number.
  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
};

// A lead with no Unique Identifier still has to land somewhere stable, or
// every upload of the same file would add it again. FNV-1a over the fields
// that identify a person is enough here: it only has to be the same string
// for the same lead, not unguessable.
export function syntheticId(row) {
  const basis = [
    (row.first_name || '').toLowerCase().trim(),
    (row.last_name || '').toLowerCase().trim(),
    (row.email || '').toLowerCase().trim(),
    phoneDigits(row.phone) || '',
  ].join('|');
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < basis.length; i++) {
    h1 = Math.imul(h1 ^ basis.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 + basis.charCodeAt(i) + 1, 0x85ebca6b) >>> 0;
  }
  return 'rg:' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

export function parseRealGeeksCsv(text) {
  // delimiter unset: Papa sniffs it, so the same code reads the CSV download
  // and a sheet pasted as tab-separated text.
  const parsed = Papa.parse(text, { skipEmptyLines: true });
  const allRows = parsed.data || [];
  if (!allRows.length) {
    return { rows: [], mapped: {}, unmapped: [], totalDataRows: 0, problems: ['The file is empty.'] };
  }

  // The header row is the first of the first five holding a cell that maps to
  // something recognisable. Real Geeks puts it first, but a file that has been
  // through a spreadsheet often grows a title row.
  const problems = [];
  let headerIdx = -1;
  for (let i = 0; i < Math.min(allRows.length, 5); i++) {
    const hits = (allRows[i] || []).filter((c) => HEADER_MAP[normHeader(c)]).length;
    if (hits >= 3) { headerIdx = i; break; }
  }
  if (headerIdx === -1) {
    headerIdx = 0;
    problems.push('No Real Geeks columns were recognised in the first 5 rows — this may not be a lead export.');
  }

  const headerCells = allRows[headerIdx] || [];
  const fields = headerCells.map((h) => HEADER_MAP[normHeader(h)] || null);

  const mapped = {};
  const unmapped = [];
  headerCells.forEach((h, i) => {
    const text = (h || '').toString().trim();
    if (!text) return;
    if (fields[i]) mapped[text] = fields[i];
    else unmapped.push(text);
  });

  const rows = [];
  let totalDataRows = 0;
  let noId = 0;
  const seen = new Map();          // id -> index in rows, so a file that
                                   // repeats a lead keeps its last version

  for (let r = headerIdx + 1; r < allRows.length; r++) {
    const cells = allRows[r];
    if (!cells || cells.every((c) => !c || !c.toString().trim())) continue;
    totalDataRows++;

    const o = {};
    const raw = {};
    for (let c = 0; c < headerCells.length; c++) {
      const headerText = (headerCells[c] || '').toString().trim();
      const val = cells[c] != null ? cells[c].toString().trim() : '';
      if (headerText) raw[headerText] = val;
      if (fields[c] && val) o[fields[c]] = val;
    }

    const row = { raw, tags: parseTags(o.tags) };
    for (const f of TEXT_FIELDS) row[f] = o[f] || null;
    for (const f of NUM_FIELDS) row[f] = toNum(o[f]);
    for (const f of INT_FIELDS) {
      const n = toNum(o[f]);
      row[f] = n == null ? null : Math.round(n);
    }
    for (const f of BOOL_FIELDS) row[f] = parseBool(o[f]);
    for (const f of STAMP_FIELDS) row[f] = parseStamp(o[f]);

    if (o.id) {
      row.id = o.id;
      row.id_synthetic = false;
    } else {
      row.id = syntheticId(row);
      row.id_synthetic = true;
      noId++;
    }

    const at = seen.get(row.id);
    if (at == null) { seen.set(row.id, rows.length); rows.push(row); }
    else rows[at] = row;
  }

  if (noId) {
    problems.push(`${noId} row(s) had no Unique Identifier — they were keyed on name, email and phone instead, so re-uploading the same file still updates them rather than adding them again.`);
  }
  const dupes = totalDataRows - rows.length;
  if (dupes > 0) {
    problems.push(`${dupes} row(s) repeated a lead already in the file; the last one won.`);
  }

  return { rows, mapped, unmapped, totalDataRows, problems };
}

// What the upload did, in the words the screen uses.
export function summarize({ rows, totalDataRows, unmapped, problems, inserted, updated }) {
  const withEmail = rows.filter((r) => r.email).length;
  const withPhone = rows.filter((r) => r.phone).length;
  const tagged = rows.filter((r) => r.tags.length).length;
  return {
    read: totalDataRows,
    leads: rows.length,
    inserted,
    updated,
    with_email: withEmail,
    with_phone: withPhone,
    no_contact: rows.filter((r) => !r.email && !r.phone).length,
    tagged,
    wrong_number: rows.filter((r) => r.wrong_number === true).length,
    bad_email: rows.filter((r) => r.bad_email === true).length,
    opted_out_email: rows.filter((r) => r.opted_out_email === true).length,
    unmapped,
    notes: problems,
  };
}
