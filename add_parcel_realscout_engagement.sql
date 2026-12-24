-- What RealScout has seen each home's contacts do.
--
-- Two views, because the two kinds of number are shaped differently.
--
-- OPENS AND CLICKS come as totals over a fixed window with no dates behind
-- them: realscout_contacts.metrics carries alert_opens_30d/60d/90d and
-- alert_clicks_30d/60d/90d and nothing else. RealScout's own API caps
-- window_days at 90 (lib/realscout/activity.js, clampWindow), so there is no
-- longer window to ask for and no way to work one out from what is stored.
-- Three windows is what the data supports, so three is what the filters offer.
--
-- VISITS are dated, one row per visit in realscout_activity, back to
-- 2025-12-16. So those can answer any number of days, and the filter takes a
-- typed box.
--
-- Both join contacts to homes the same way the RealScout score does -- through
-- lead_parcel_matches where source = 'realscout' -- so the whole RealScout
-- picture for a home rests on one match rather than three that could disagree.
--
-- A home with no RealScout contact is absent from both views and shows no
-- count, which is not a count of zero. A contact that exists and has done
-- nothing is a real zero and is kept.
create or replace view public.parcel_realscout_engagement as
select nullif(regexp_replace(lpm.apn, '[^0-9]', '', 'g'), '') as apn,
       max(coalesce((rc.metrics->>'alert_opens_30d')::int, 0))  as opens_30d,
       max(coalesce((rc.metrics->>'alert_opens_60d')::int, 0))  as opens_60d,
       max(coalesce((rc.metrics->>'alert_opens_90d')::int, 0))  as opens_90d,
       max(coalesce((rc.metrics->>'alert_clicks_30d')::int, 0)) as clicks_30d,
       max(coalesce((rc.metrics->>'alert_clicks_60d')::int, 0)) as clicks_60d,
       max(coalesce((rc.metrics->>'alert_clicks_90d')::int, 0)) as clicks_90d
  from public.lead_parcel_matches lpm
  join public.realscout_contacts rc on rc.id::text = lpm.lead_id::text
 where lpm.source = 'realscout'
 group by 1
having nullif(regexp_replace(lpm.apn, '[^0-9]', '', 'g'), '') is not null;

-- One row per visit, so any window can be counted from it. Listing views and
-- home value report views only: the other actions in realscout_activity are
-- saves, hides and market-alert views, which are not visits to a home.
create or replace view public.parcel_realscout_visits as
select nullif(regexp_replace(lpm.apn, '[^0-9]', '', 'g'), '') as apn,
       ra.created_at::date as visit_day
  from public.realscout_activity ra
  join public.lead_parcel_matches lpm on lpm.lead_id::text = ra.contact_id::text
 where lpm.source = 'realscout'
   and ra.action in ('view', 'home_report_view')
   and ra.created_at is not null
   and nullif(regexp_replace(lpm.apn, '[^0-9]', '', 'g'), '') is not null;

-- The admin API only, as realscout_covered_parcels and
-- parcel_realscout_score are granted. anon and authenticated get nothing:
-- these say which homes are paying attention, keyed by APN.
grant select on public.parcel_realscout_engagement to service_role;
grant select on public.parcel_realscout_visits to service_role;
