import Papa from 'papaparse';
import { normalizeApn, normalizeAddressKey, parseDate, toNum } from '../mls';

// ===== Farm report import: title / county homeowner exports =====
// Same approach as lib/mls.js — map by header NAME, not column position, since
// every title company lays its export out differently and some put a title or
// criteria row above the real header.
//
// Two things make this safe to run against a file whose columns I haven't seen:
//  1. Every row is kept verbatim in farm.import_rows.data as jsonb, whether or
//     not a column was recognised. Nothing is lost, so a mapping can be widened
//     later and the batch re-processed from what was stored.
//  2. `unmapped` reports the headers that matched nothing, so the first real
//     file tells us what to add rather than failing quietly.

function normHeader(h) {
  return (h || '').toString().toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Synonyms span the common vendors (First American, Fidelity, Chicago Title,
// DataTree, CoreLogic, TitlePro). Add to this as real exports arrive.
const HEADER_MAP = {
  // identity
  apn: 'apn_raw', parcelnumber: 'apn_raw', parcelid: 'apn_raw', apnnumber: 'apn_raw',
  assessorparcelnumber: 'apn_raw', assessorsparcelnumber: 'apn_raw', ain: 'apn_raw',
  parcel: 'apn_raw', apnformatted: 'apn_raw', apnunformatted: 'apn_raw',

  // the property itself
  address: 'address_line', siteaddress: 'address_line', propertyaddress: 'address_line',
  situsaddress: 'address_line', streetaddress: 'address_line', fulladdress: 'address_line',
  situsstreetaddress: 'address_line', propertystreetaddress: 'address_line',
  unit: 'unit', unitnumber: 'unit', aptunit: 'unit', situsunit: 'unit',
  city: 'city', situscity: 'city', propertycity: 'city',
  state: 'state', situsstate: 'state', propertystate: 'state',
  zip: 'zip', zipcode: 'zip', postalcode: 'zip', situszip: 'zip', propertyzip: 'zip',
  situszipcode: 'zip', propertyzipcode: 'zip',

  // owner
  owner: 'owner_name', ownername: 'owner_name', owner1: 'owner_name',
  primaryowner: 'owner_name', ownername1: 'owner_name', currentowner: 'owner_name',
  assessedowner: 'owner_name', ownerfullname: 'owner_name', name: 'owner_name',
  owner2: 'owner_name_2', ownername2: 'owner_name_2', secondaryowner: 'owner_name_2',
  ownerfirstname: 'owner_first', firstname: 'owner_first',
  ownerlastname: 'owner_last', lastname: 'owner_last',
  // Skip-trace columns. A litigator flag marks someone who has sued over
  // unsolicited contact — it is the single most important field in the file to
  // carry through, so it is mapped rather than left in the raw blob.
  companyname: 'company_name', litigator: 'litigator',

  // where to send mail. Skip-trace exports spell these "Mail Street Address",
  // "Mail City", "Mail State", "Mail Zip" — different words for the same thing.
  mailstreetaddress: 'mailing_address_line',
  mailingaddress: 'mailing_address_line', mailaddress: 'mailing_address_line',
  ownermailingaddress: 'mailing_address_line', mailingstreetaddress: 'mailing_address_line',
  owneraddress: 'mailing_address_line', mailingaddress1: 'mailing_address_line',
  mailingcity: 'mailing_city', mailcity: 'mailing_city', ownermailingcity: 'mailing_city',
  mailingstate: 'mailing_state', mailstate: 'mailing_state', ownermailingstate: 'mailing_state',
  mailingzip: 'mailing_zip', mailzip: 'mailing_zip', ownermailingzip: 'mailing_zip',
  mailingzipcode: 'mailing_zip', ownermailingzipcode: 'mailing_zip',

  // characteristics
  beds: 'beds', bedrooms: 'beds', bedroom: 'beds', totalbedrooms: 'beds', br: 'beds',
  baths: 'baths', bathrooms: 'baths', totalbathrooms: 'baths', ba: 'baths',
  sqft: 'living_sqft', squarefeet: 'living_sqft', livingarea: 'living_sqft',
  buildingarea: 'living_sqft', livingsqft: 'living_sqft', totalsqft: 'living_sqft',
  lotsize: 'lot_sqft', lotsqft: 'lot_sqft', lotsizesqft: 'lot_sqft', lotarea: 'lot_sqft',
  yearbuilt: 'year_built', effectiveyearbuilt: 'year_built', yrbuilt: 'year_built',

  // last transfer
  lastsaledate: 'last_sale_date', saledate: 'last_sale_date', transferdate: 'last_sale_date',
  lastsale: 'last_sale_date', recordingdate: 'last_sale_date', lasttransferdate: 'last_sale_date',
  lastsaleprice: 'last_sale_price', saleprice: 'last_sale_price',
  transferamount: 'last_sale_price', lastsaleamount: 'last_sale_price',

  // classification
  usecode: 'use_code', landuse: 'use_code', propertytype: 'use_code',
  propertyusecode: 'use_code', subdivision: 'community', subdivisionname: 'community',
  tract: 'community', tractname: 'community', community: 'community',
};

// Headers that exist in these exports but we deliberately don't store as
// columns — they stay in the raw jsonb. Listing them keeps `unmapped` short
// enough to be worth reading.
const IGNORED = new Set([
  'censustract', 'latitude', 'longitude', 'legaldescription', 'taxamount',
  'assessedvalue', 'landvalue', 'improvementvalue', 'taxyear', 'zoning',
  'stories', 'garage', 'pool', 'county', 'fips', 'documentnumber',
]);

// Phones and emails arrive as numbered families — "Phone 1", "Phone 1 Type",
// "Phone 1 DNC", "Email 1" … up to five phones and four emails in the exports
// seen so far. A static header map can't express that, and hard-coding twenty
// names would miss "Phone 6" the day a file has one, so they are read by shape.
const PHONE_RE = /^phone(\d+)(type|dnc)?$/;
const EMAIL_RE = /^email(\d+)?$/;

function contactColumns(headerCells) {
  const phones = new Map();   // n -> { value, type, dnc }  (column indexes)
  const emails = new Map();   // n -> column index
  headerCells.forEach((h, i) => {
    const key = normHeader(h);
    const pm = PHONE_RE.exec(key);
    if (pm) {
      const n = Number(pm[1]);
      const slot = phones.get(n) || {};
      slot[pm[2] || 'value'] = i;
      phones.set(n, slot);
      return;
    }
    const em = EMAIL_RE.exec(key);
    if (em) emails.set(Number(em[1] || 1), i);
  });
  return { phones, emails };
}

// A blank cell means the flag is not set. Never guess a DNC flag as set from
// a blank.
//
// Everything else does mean set -- including the word the column is named
// after, which is how these exports actually write it. The first real owner
// file put "Public DNC" in the DNC columns and "Litigator" in the litigator
// column: 44,381 phone numbers and 457 people. Reading only y/yes/true/1
// recorded every one of them as clear to contact, which is the opposite of
// what the file said, about the two fields where being wrong is worst.
//
// So the test is inverted: not set is blank, or a word that plainly says no.
const NOT_SET = /^(n|no|false|f|0|none|null|-|n\/a|na)$/i;
const isFlagSet = (v) => {
  const s = (v == null ? '' : v).toString().trim();
  return s !== '' && !NOT_SET.test(s);
};

const TRUST = /\b(TR|TRUST|TTEE|TRUSTEE|TRUSTEES|LIVING TRUST|FAMILY TRUST|REVOCABLE)\b/i;
const ENTITY = /\b(LLC|L L C|INC|CORP|CORPORATION|LP|L P|LTD|COMPANY|CO|PARTNERS|PARTNERSHIP|HOLDINGS|PROPERTIES)\b/i;

export function classifyOwner(name) {
  const n = (name || '').toString();
  return { is_trust: TRUST.test(n), is_entity: ENTITY.test(n) };
}

// The header row is the first of the first ten holding a cell that maps to an
// APN or an address -- title exports often carry a criteria row above it.
// -1 when none of them does.
export function findHeaderRow(allRows) {
  for (let i = 0; i < Math.min(allRows.length, 10); i++) {
    const cells = allRows[i] || [];
    if (cells.some((c) => {
      const f = HEADER_MAP[normHeader(c)];
      return f === 'apn_raw' || f === 'address_line';
    })) return i;
  }
  return -1;
}

// ===== one file, sent as several requests =====
//
// A 4.9 MB owner export came back as a bare "Upload error.". The request never
// reached the code: Vercel refuses a request body over 4.5 MB with
// FUNCTION_PAYLOAD_TOO_LARGE, which is plain text, so reading it as JSON threw
// and the page showed its catch-all message. Nineteen thousand rows would have
// outrun the function's time limit as well.
//
// So the browser cuts the file into pieces and sends them one after another,
// all into one import batch. Cut after parsing rather than on newlines,
// because a quoted address can hold one; each piece carries the file's own
// header (and anything above it) so the server reads it exactly as it reads a
// whole file.
export function splitFarmCsv(csvText, rowsPerChunk = 1000) {
  const parsed = Papa.parse(csvText, { skipEmptyLines: true });
  const allRows = parsed.data || [];
  const headerIdx = Math.max(findHeaderRow(allRows), 0);
  const head = allRows.slice(0, headerIdx + 1);
  const body = allRows.slice(headerIdx + 1);
  const chunks = [];
  for (let i = 0; i < body.length; i += rowsPerChunk) {
    const part = body.slice(i, i + rowsPerChunk);
    chunks.push({
      text: Papa.unparse(head.concat(part)),
      // What to add to each row's number so it still points at the line of the
      // original file, which is the only line number worth reporting.
      row_offset: i,
      rows: part.length,
    });
  }
  // An empty file still goes as one request, so the server answers with its
  // own "the file is empty" rather than the page inventing one.
  if (!chunks.length) chunks.push({ text: csvText, row_offset: 0, rows: 0 });
  return { chunks, totalRows: body.length, headerRow: headerIdx + 1 };
}

export function parseFarmCsv(csvText) {
  const parsed = Papa.parse(csvText, { skipEmptyLines: true });
  const allRows = parsed.data || [];
  if (!allRows.length) {
    return { rows: [], headerRow: -1, totalDataRows: 0, mapped: {}, unmapped: [], problems: ['The file is empty.'] };
  }

  let headerIdx = findHeaderRow(allRows);
  const problems = [];
  if (headerIdx === -1) {
    headerIdx = 0;
    problems.push('No APN or address column was recognised in the first 10 rows — the headers below may be wrong.');
  }

  const headerCells = allRows[headerIdx] || [];
  const fields = headerCells.map((h) => HEADER_MAP[normHeader(h)] || null);
  const { phones: phoneCols, emails: emailCols } = contactColumns(headerCells);

  const mapped = {};
  const unmapped = [];
  headerCells.forEach((h, i) => {
    const text = (h || '').toString().trim();
    if (!text) return;
    const key = normHeader(text);
    if (fields[i]) mapped[text] = fields[i];
    else if (PHONE_RE.test(key)) mapped[text] = 'phone';
    else if (EMAIL_RE.test(key)) mapped[text] = 'email';
    else if (!IGNORED.has(key)) unmapped.push(text);
  });

  const rows = [];
  let totalDataRows = 0;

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

    // farm.properties.apn is the primary key and its check constraint accepts
    // digits only, so a row without a usable one cannot become a property. It
    // is still stored raw and reported, never dropped in silence.
    const apn = normalizeApn(o.apn_raw);
    const apnDigits = apn && /^\d+$/.test(apn) ? apn : null;

    const ownerName = o.owner_name
      || [o.owner_first, o.owner_last].filter(Boolean).join(' ').trim()
      || o.company_name
      || null;

    // Collected in the order the columns appear, blanks dropped. A phone with
    // no number but a type is nothing at all.
    const phones = [...phoneCols.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([n, slot]) => ({
        rank: n,
        value: slot.value != null ? (cells[slot.value] || '').toString().trim() : '',
        type: slot.type != null ? (cells[slot.type] || '').toString().trim() || null : null,
        dnc: slot.dnc != null ? isFlagSet(cells[slot.dnc]) : false,
      }))
      .filter((p) => p.value);
    const emails = [...emailCols.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([n, idx]) => ({ rank: n, value: (cells[idx] || '').toString().trim() }))
      .filter((e) => e.value);

    const addressLine = o.address_line || null;
    const mailLine = o.mailing_address_line || null;

    rows.push({
      raw,
      row_number: r + 1,                 // 1-based, as the spreadsheet shows it
      apn: apnDigits,
      apn_raw: o.apn_raw || null,
      address_line: addressLine,
      unit: o.unit || null,
      city: o.city || null,
      state: o.state || 'CA',
      zip: o.zip ? o.zip.toString().slice(0, 10) : null,
      community: o.community || null,
      beds: toNum(o.beds),
      baths: toNum(o.baths),
      living_sqft: toNum(o.living_sqft),
      lot_sqft: toNum(o.lot_sqft),
      year_built: toNum(o.year_built),
      last_sale_date: parseDate(o.last_sale_date),
      last_sale_price: toNum(o.last_sale_price),
      owner_name: ownerName,
      owner_name_2: o.owner_name_2 || null,
      company_name: o.company_name || null,
      // Someone who has sued over unsolicited contact. Carried as a flag so a
      // mail or call list can exclude them without re-reading the raw file.
      litigator: isFlagSet(o.litigator),
      phones,
      emails,
      mailing_address_line: mailLine,
      mailing_city: o.mailing_city || null,
      mailing_state: o.mailing_state || null,
      mailing_zip: o.mailing_zip || null,
      // Compared through the same normalizer that builds address_key, not by
      // squashing the raw text: "10424 Abalone Landing Ter" and "10424 Abalone
      // Landing Terrace" are one address, and a squash-compare calls that an
      // absentee owner — which would aim an absentee-owner mailing at someone
      // sitting in the house.
      owner_lives_elsewhere: !!(mailLine && addressLine
        && normalizeAddressKey(mailLine, o.mailing_zip || o.zip) !== normalizeAddressKey(addressLine + (o.unit ? ' ' + o.unit : ''), o.zip)),
      address_key: normalizeAddressKey(addressLine, o.zip),
      mailing_address_key: normalizeAddressKey(mailLine, o.mailing_zip || o.zip),
      // Why this row can't become a property, if it can't. A missing APN is NOT
      // one of those reasons: skip-trace and owner lists are keyed by street
      // address, and the APN is looked up from it on the way in.
      needs_apn_lookup: !apnDigits && !!addressLine,
      reject: !apnDigits && !addressLine ? 'no APN and no address'
        : !addressLine ? 'no address'
        : null,
    });
  }

  return { rows, headerRow: headerIdx + 1, totalDataRows, mapped, unmapped, problems };
}

// What the preview shows before anything is written.
export function summarize(parsed) {
  const { rows } = parsed;
  const usable = rows.filter((r) => !r.reject);
  const reasons = {};
  for (const r of rows) if (r.reject) reasons[r.reject] = (reasons[r.reject] || 0) + 1;
  return {
    read: rows.length,
    usable: usable.length,
    rejected: rows.length - usable.length,
    reasons,
    with_owner: usable.filter((r) => r.owner_name).length,
    with_mailing: usable.filter((r) => r.mailing_address_line).length,
    owner_elsewhere: usable.filter((r) => r.owner_lives_elsewhere).length,
    trusts: usable.filter((r) => r.owner_name && classifyOwner(r.owner_name).is_trust).length,
    entities: usable.filter((r) => r.owner_name && classifyOwner(r.owner_name).is_entity).length,
    with_sale_date: usable.filter((r) => r.last_sale_date).length,
    with_apn: usable.filter((r) => r.apn).length,
    needs_apn_lookup: usable.filter((r) => r.needs_apn_lookup).length,
    with_phone: usable.filter((r) => r.phones.length).length,
    with_email: usable.filter((r) => r.emails.length).length,
    litigators: usable.filter((r) => r.litigator).length,
    dnc_phones: usable.reduce((n, r) => n + r.phones.filter((p) => p.dnc).length, 0),
    header_row: parsed.headerRow,
    mapped: parsed.mapped,
    unmapped: parsed.unmapped,
    problems: parsed.problems,
    sample: usable.slice(0, 3).map((r) => ({
      apn: r.apn, address: [r.address_line, r.unit].filter(Boolean).join(' '),
      owner: r.owner_name, mailing: r.mailing_address_line,
      last_sale_date: r.last_sale_date, last_sale_price: r.last_sale_price,
    })),
  };
}
