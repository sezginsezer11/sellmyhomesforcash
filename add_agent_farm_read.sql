-- Run this in Supabase > SQL Editor for the sellmyhomesforcash project.
-- Safe to re-run: the grants are idempotent and each policy is dropped before
-- it is recreated.
-- ===== Read-only farm access for the lead-followup agent =====
--
-- Asked for on 2026-12-08. The farm schema holds the homeowner database: who
-- owns each home, their mailing address, their phone numbers and their email
-- addresses. It is the most sensitive data in the project, so this file grants
-- reading and nothing else, on five tables and not the whole schema.
--
-- Left out on purpose, and easy to add later if the agent turns out to need
-- them:
--   farm.import_batches / farm.import_rows  the uploaded files verbatim, rows
--                                           and all -- nothing an agent needs
--   farm.campaigns / farm.mail_sends        what was sent to whom
--   farm.activities / farm.contacts         the CRM side, not owner facts
--   farm.mls_events                         listing history, already readable
--                                           through public.mls_listings
--
-- farm.suppressions IS included, deliberately. An agent that can read who to
-- contact must also be able to read who not to.
--
-- A WARNING THAT IS STILL TRUE AS THIS IS WRITTEN: the dnc and litigator flags
-- in farm.owner_contacts and farm.owners are wrong. The importer that loaded
-- the current rows read "Public DNC" and "Litigator" as false, so 44,381
-- numbers that are on the registry and 457 people who have sued over
-- unsolicited contact are all stored as clear to contact. The fix is deployed
-- but the file has not been re-uploaded since. Until it has, do not build a
-- calling list from this data -- mail is fine, the registry only governs calls.

-- ---------- the role has to exist first ----------

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'agent_lead_followup') then
    raise exception 'role agent_lead_followup does not exist -- run add_agent_foundation.sql first';
  end if;
end $$;

-- ---------- grants ----------

grant usage on schema farm to agent_lead_followup;

grant select on
  farm.properties,
  farm.owners,
  farm.property_owners,
  farm.owner_contacts,
  farm.suppressions
to agent_lead_followup;

-- No default privileges are set for this role on purpose: a table added to the
-- farm schema later should be invisible until someone decides otherwise,
-- rather than appearing in an agent's reach by itself.

-- ---------- row level security ----------
--
-- Every farm table has RLS on and no policies at all, which is what keeps anon
-- and authenticated out. service_role reads them anyway because it bypasses
-- RLS; agent_lead_followup does not, so without a policy the grants above
-- would return zero rows and look like an empty database.
--
-- One policy per table, all named the same, so the whole grant can be undone
-- by dropping that one name.

do $$
declare t text;
begin
  foreach t in array array['properties', 'owners', 'property_owners', 'owner_contacts', 'suppressions']
  loop
    execute format('drop policy if exists agent_lead_followup_read on farm.%I', t);
    execute format(
      'create policy agent_lead_followup_read on farm.%I for select to agent_lead_followup using (true)', t);
  end loop;
end $$;

-- ---------- check ----------
-- Counts only: this prints no name, no number and no address.

select
  (select count(*) from farm.properties)      as homes,
  (select count(*) from farm.owners)          as owners,
  (select count(*) from farm.owner_contacts
     where kind = 'phone')                    as phones,
  (select count(*) from farm.owner_contacts
     where kind = 'phone' and dnc)            as phones_marked_dnc,
  (select count(*) from farm.owners
     where litigator)                         as litigators;

-- phones_marked_dnc and litigators reading 0 is the bug described at the top,
-- not an empty registry.

-- ---------- how to undo all of this ----------
--
-- do $$
-- declare t text;
-- begin
--   foreach t in array array['properties','owners','property_owners','owner_contacts','suppressions']
--   loop
--     execute format('drop policy if exists agent_lead_followup_read on farm.%I', t);
--   end loop;
-- end $$;
-- revoke select on farm.properties, farm.owners, farm.property_owners,
--   farm.owner_contacts, farm.suppressions from agent_lead_followup;
-- revoke usage on schema farm from agent_lead_followup;
