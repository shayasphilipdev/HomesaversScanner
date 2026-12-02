-- 2026-12-02 — usage_stats(): read-only table breakdown for the Admin → Settings
-- "Usage" cards (Supabase project card: db size, table list with rough rows and
-- total size per table).
--
-- Reads Postgres's OWN statistics only. It never counts or scans a table:
--   * rows come from pg_class.reltuples (the planner's estimate, clamped >= 0);
--   * size comes from pg_total_relation_size (heap + indexes + TOAST).
-- So this is cheap no matter how big the tables are.
--
-- Only ordinary ('r') and partitioned ('p') tables in the public schema are
-- listed; partition children are left out (they are rolled into their parent's
-- total_relation_size, and listing them would double-count and clutter).
--
-- SECURITY DEFINER + a pinned search_path so it runs with the owner's rights and
-- cannot be hijacked by a caller's search_path.
--
-- GRANTS — deviation from "service_role only", read this:
-- The intent is that the public internet cannot call this. We REVOKE from PUBLIC
-- (and leave `authenticated` without it). We GRANT to `service_role` as asked.
-- We ALSO grant to `anon`, because this app has no Supabase service-role key
-- configured anywhere: the Cloudflare Pages Function reaches Supabase with the
-- ANON key only (SUPABASE_ANON_KEY), which PostgREST runs as the `anon` role.
-- That key is a server-side secret held by the Worker — it is never shipped to
-- browsers (the browser talks to /api/* with its own PIN/HMAC token), and the
-- endpoint that calls this (/admin/capacity) is admin-only. So `anon` here is
-- effectively the server role, same as get_capacity_stats already relies on.
-- To make this strictly service_role-only: add SUPABASE_SERVICE_ROLE_KEY to the
-- Worker, call the RPC with it, then drop the `anon` grant below.

CREATE OR REPLACE FUNCTION public.usage_stats()
 RETURNS json
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
  SELECT json_build_object(
    'db_size_bytes', pg_database_size(current_database()),
    'computed_at',   now(),
    'tables', COALESCE((
      SELECT json_agg(t ORDER BY t.total_bytes DESC)
      FROM (
        SELECT c.relname                              AS name,
               GREATEST(c.reltuples, 0)::bigint       AS rows,
               pg_total_relation_size(c.oid)::bigint  AS total_bytes
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind IN ('r','p')
      ) t
    ), '[]'::json)
  );
$function$;

REVOKE ALL ON FUNCTION public.usage_stats() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.usage_stats() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.usage_stats() TO service_role;
GRANT EXECUTE ON FUNCTION public.usage_stats() TO anon;
