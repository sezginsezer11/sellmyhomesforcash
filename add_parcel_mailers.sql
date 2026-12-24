-- How many times each home has been mailed, and when it was last touched.
--
-- A touch is a row with status 'sent'. Three of the 2,023 rows are not 'sent'
-- and are not counted: they went nowhere, so they are not a touch.
--
-- The date comes from the campaign, not the row: mail_sends.sent_at is not
-- filled for these four mailers, and the campaign's send_date is what Sez has.
-- Those dates are approximate -- taken from print-shop emails and invoices --
-- and the admin can edit them, which is why nothing here hard-codes one.
--
-- Rows with a null apn are left out of this view on purpose: they went to a
-- real address that matches no parcel, so they belong to no home's count. They
-- are still in mail_sends and the mailer screen shows them.
create or replace view public.parcel_mailers as
select nullif(regexp_replace(s.apn, '[^0-9]', '', 'g'), '') as apn,
       count(*)                                  as mailer_count,
       max(coalesce(s.sent_at::date, c.send_date)) as last_mailed,
       min(coalesce(s.sent_at::date, c.send_date)) as first_mailed
  from farm.mail_sends s
  join farm.campaigns c on c.id = s.campaign_id
 where s.status = 'sent'
   and s.apn is not null
 group by 1
having nullif(regexp_replace(s.apn, '[^0-9]', '', 'g'), '') is not null;

-- One row per home per mailer, for the home profile's Mailers section and for
-- filtering by a single mailer.
create or replace view public.parcel_mailer_rows as
select nullif(regexp_replace(s.apn, '[^0-9]', '', 'g'), '') as apn,
       s.campaign_id,
       c.name        as campaign_name,
       c.channel,
       coalesce(s.sent_at::date, c.send_date) as sent_on,
       s.segment,
       s.status
  from farm.mail_sends s
  join farm.campaigns c on c.id = s.campaign_id
 where s.apn is not null
   and nullif(regexp_replace(s.apn, '[^0-9]', '', 'g'), '') is not null;

-- The admin API only, matching the other parcel views. anon and authenticated
-- get nothing: these say who has been mailed, keyed by APN.
grant select on public.parcel_mailers to service_role;
grant select on public.parcel_mailer_rows to service_role;
