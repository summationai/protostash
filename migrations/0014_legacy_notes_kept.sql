-- AGENTS.md, "Tables that only grow": agc:kept declares retention (see also 0005_users_kept.sql).
-- This metadata-only migration leaves the table and its rows intact.
COMMENT ON TABLE public.notes IS 'agc:kept: retain legacy starter notes in place without scheduled cleanup; removal requires owner approval';
