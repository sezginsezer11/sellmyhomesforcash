-- Index the two dates the Main Database filters by.
--
-- The off-market filter has been in the page a while and "last sold" was added
-- beside it. Neither date was indexed. Measured on the live view before this
-- ran: "sold since 2024-01-01" took 3,642 ms, "sold in 2026" 1,581 ms,
-- "off-market since 2024" 735 ms. They answered, so this is not a bug fix --
-- it is the difference between a filter that works and one that feels like it
-- works.
--
-- The columns live on mls_parcel_universe, the materialized view underneath
-- mls_parcels and mls_parcels_mapped; a view cannot carry an index of its own,
-- so indexing the matview is what reaches the queries the two views run.
--
-- Partial, because a null is excluded by any bound these filters can express:
-- a home with no sale date cannot answer "sold since 2024". Leaving the nulls
-- out holds the index to the 13,700 rows that can match rather than the 31,163
-- it would otherwise carry.
create index if not exists mls_parcel_universe_close_date
  on public.mls_parcel_universe (last_close_date)
  where last_close_date is not null;

create index if not exists mls_parcel_universe_off_market_date
  on public.mls_parcel_universe (last_off_market_date)
  where last_off_market_date is not null;

-- parcel_map_points answers the same two questions for the map's own filters.
create index if not exists parcel_map_points_close_date
  on public.parcel_map_points (last_close_date)
  where last_close_date is not null;

create index if not exists parcel_map_points_off_market_date
  on public.parcel_map_points (last_off_market_date)
  where last_off_market_date is not null;
