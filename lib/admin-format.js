// Formatting the admin screens share.
//
// These lived in app/admin/farm/page.js while the Main Database was the only
// place a home profile opened. The profile opens on the Map view too now, so
// the profile moved to components/admin/ParcelProfile.js and these came out
// here rather than being written twice -- a date or an APN should not be able
// to read one way on one screen and another way on the next.
export const fmtDate = (v) => (v ? new Date(v + 'T00:00:00').toLocaleDateString() : '—');
export const fmtMoney = (v) => (v == null ? '—' : '$' + Number(v).toLocaleString());
export const fmtNum = (v) => (v == null ? '—' : Number(v).toLocaleString());

// Written with the dashes San Diego County uses, from the digits we store.
// Some MLS exports carry no APN at all; those rows say so rather than showing
// a number assembled out of the address.
export const fmtApn = (a) =>
  !a ? 'no APN' : a.length === 10 ? `${a.slice(0, 3)}-${a.slice(3, 6)}-${a.slice(6, 8)}-${a.slice(8)}` : a;

export const STATUS_LABEL = {
  active: 'Active', pending: 'Pending', sold: 'Sold',
  expired: 'Expired', canceled: 'Canceled', withdrawn: 'Withdrawn',
  unknown: 'Unknown', none: 'Never listed',
};

export const EMAIL_OPTIONS = [
  { value: 'gmail', label: 'Gmail' },
  { value: 'yahoo', label: 'Yahoo' },
  { value: 'hotmail', label: 'Hotmail' },
  { value: 'aol', label: 'AOL' },
  { value: 'att', label: 'AT&T / SBC / Pacbell' },
  { value: 'spectrum', label: 'Road Runner / Spectrum' },
  { value: 'microsoft', label: 'Outlook / MSN / Live' },
  { value: 'comcast', label: 'Comcast' },
  { value: 'apple', label: 'iCloud / me.com' },
  { value: 'verizon', label: 'Verizon / Frontier' },
  { value: 'cox', label: 'Cox' },
  { value: 'other_personal', label: 'Another personal provider' },
  { value: 'personal', label: 'Any personal provider' },
  { value: 'company', label: 'Company domain' },
  { value: 'edu', label: '.edu address' },
];

export const EMAIL_TITLES = {
  aol: 'aol.com, and the rest of what AOL ran: CompuServe, Netscape, AIM.',
  att: 'att.net, sbcglobal.net, pacbell.net, bellsouth.net, prodigy.net and the other Bell names.',
  spectrum: 'san.rr.com and every other rr.com, plus roadrunner.com and charter.net.',
  apple: 'icloud.com, me.com, mac.com.',
  verizon: 'verizon.net, frontier, GTE, CenturyTel and the old US West names.',
  other_personal: 'A consumer provider outside the big names — EarthLink, Juno, NetZero, Excite, a regional cable or DSL account, Proton, or a provider from outside the US.',
  personal: 'Any of the consumer providers above, in one pick.',
  company: 'A domain that is none of the consumer providers and not a .edu — in practice an employer or the owner\u2019s own business. Qualcomm, Scripps Health and a long tail of law and finance firms lead it here. A small provider nobody has listed yet would land here too: add it to public.email_domain_styles and it moves.',
  edu: 'Any address ending .edu — UCSD leads it by a distance.',
  gmail: 'gmail.com and googlemail.com.',
};

// The full label for a style, for tooltips: built from the options above so
// there is one place to rename a provider.
export const EMAIL_LABELS = Object.fromEntries(EMAIL_OPTIONS.map((o) => [o.value, o.label]));

// A parcel's styles, for the row drawer. Short labels: the drawer has no room
// for "AT&T / SBC / Pacbell".
export const EMAIL_SHORT = {
  gmail: 'Gmail', yahoo: 'Yahoo', hotmail: 'Hotmail', aol: 'AOL',
  att: 'AT&T', spectrum: 'Spectrum', microsoft: 'Outlook', comcast: 'Comcast',
  apple: 'iCloud', verizon: 'Verizon', cox: 'Cox',
  other_personal: 'Other personal', company: 'Company', edu: '.edu',
};
