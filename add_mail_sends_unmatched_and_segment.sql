-- Applied to the database directly as migration mail_sends_unmatched_and_segment
-- before this file existed; it is here so the repo holds the schema the code
-- expects.
--
-- apn became nullable so an address on a mailing list that matches no home in
-- the farm is still recorded. A row with a null apn is a mailer that went out
-- to a real address we cannot tie to a parcel -- 82 of the 2,023 rows today.
-- Dropping those rows would quietly understate what was sent.
alter table farm.mail_sends alter column apn drop not null;

-- Which slice of the list this row was on, as the mailing list itself named it.
alter table farm.mail_sends add column if not exists segment text;
