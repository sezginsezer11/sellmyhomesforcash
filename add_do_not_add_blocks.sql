-- Do-not-add blocks: homes we must not put back in front of a lead
-- =================================================================
--
-- Two promises Sez made to people who already answered:
--
--   * A RealScout contact he ARCHIVED should not be added to RealScout again.
--   * A Mailchimp member who UNSUBSCRIBED should not be written to again.
--
-- Both are kept per HOME, not only per email address. Blocking the email alone
-- leaks: a second owner, a spouse's address or a work address at the same
-- house is a different email on the same doorstep, and uploading that is the
-- same intrusion from the person's point of view. So each archived contact's
-- matched parcel is blocked too, and any other email at that parcel with it.
--
-- Read LIVE, as views rather than as columns on parcel_flags. Archiving
-- someone in RealScout has to take effect on the next upload, not after the
-- next flag rebuild -- a block that needs a refresh to work is a block that is
-- silently off for however long the refresh is late. The two tables behind
-- them are small (374 archived contacts, 260 unsubscribed members), so the
-- joins cost far less than being wrong.
--
-- NOT blocked: Mailchimp "cleaned" (bounced) members. A bounce is a dead
-- address, not a person saying no, and 759 homes carry one. They are worth
-- a look as bad data, but suppressing them is Sez's call, not a promise he
-- has made.
--
-- Run this AFTER add_mls_parcels_mapped_view.sql has created the universe,
-- and then run that file's section 2 again so the view picks up the columns.

-- ===== RealScout: archived =====
create or replace view public.realscout_blocked_parcels
with (security_invoker = true) as
with archived as (
  select id, lower(trim(email)) as email
  from public.realscout_contacts
  where status = 'ARCHIVED'
    and email is not null and btrim(email) <> ''
),
-- The home the archived contact is already matched to.
by_match as (
  select distinct nullif(regexp_replace(m.apn, '[^0-9]', '', 'g'), '') as apn
  from public.lead_parcel_matches m
  join archived a on m.lead_id = a.id
  where m.source = 'realscout' and m.apn is not null
),
-- The home whose owner on file uses that same email, even where no lead match
-- was ever recorded.
by_email as (
  select distinct nullif(regexp_replace(oc.apn, '[^0-9]', '', 'g'), '') as apn
  from farm.owner_contacts oc
  join archived a on lower(btrim(oc.value)) = a.email
  where oc.kind = 'email' and oc.apn is not null
)
select apn, true as rs_archived from by_match where apn is not null
union
select apn, true from by_email where apn is not null;

comment on view public.realscout_blocked_parcels is
  'Homes not to add to RealScout again: an archived contact is matched to them, or an owner on file uses an archived contact''s email. Read live from realscout_contacts, so archiving someone takes effect on the next upload.';

-- ===== Mailchimp: unsubscribed =====
-- parcel_mailchimp_members is already one row per (parcel, member), so the
-- home block falls straight out of it; method='email' rows carry the address
-- they matched on, which is the email to block by name.
create or replace view public.mailchimp_blocked_parcels
with (security_invoker = true) as
select distinct
  nullif(regexp_replace(apn, '[^0-9]', '', 'g'), '') as apn,
  true as mc_unsubscribed
from public.parcel_mailchimp_members
where status = 'unsubscribed'
  and apn is not null
  and nullif(regexp_replace(apn, '[^0-9]', '', 'g'), '') is not null;

comment on view public.mailchimp_blocked_parcels is
  'Homes with someone who unsubscribed in Mailchimp. Bounced ("cleaned") members are deliberately NOT here: a bounce is a dead address, not a refusal.';

grant select on public.realscout_blocked_parcels to service_role;
grant select on public.mailchimp_blocked_parcels to service_role;

-- ===== checks =====
-- Expected when written, 22 December: 121 homes blocked on RealScout (121 by
-- lead match, 36 by owner email, every one of the 36 inside the 121), and 196
-- on Mailchimp from 260 unsubscribed member rows. These move with the data;
-- what must stay true is that neither view holds a null or punctuated APN,
-- because the whole page joins on the digits.
select
  (select count(*) from public.realscout_blocked_parcels)                       as rs_blocked,
  (select count(*) from public.mailchimp_blocked_parcels)                       as mc_blocked,
  (select count(*) from public.realscout_blocked_parcels where apn !~ '^[0-9]+$') as rs_bad_apn,
  (select count(*) from public.mailchimp_blocked_parcels where apn !~ '^[0-9]+$') as mc_bad_apn;
