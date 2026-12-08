-- 2026-12-08 — Stock Count Requests (Buying office → stores)
--
-- Buying office asks stores to count a product or a short list; the request
-- surfaces as a link at the top of the existing Stock Count HO task (type H).
-- The store counts SHOP FLOOR + WAREHOUSE per product; Buying pulls the totals
-- back on Admin → Stock counts (with CSV export).
--
-- Two tables, no RLS (consistent with the rest of this project — the Worker
-- reaches Supabase with the anon key and does all gating in code).
--
--   stock_count_requests — one row per request. The product list is stored as a
--     jsonb SNAPSHOT ([{code,name,dept}]) rather than FKs into products: the
--     product master is re-synced nightly and re-keyed oddly (see CLAUDE.md),
--     so a snapshot keeps a request stable and self-describing. Store targeting
--     mirrors store_task_templates: applies_to all | area | stores, with
--     area_ids[] / store_ids[].
--
--   stock_count_lines — one row per (request, store, product). floor_qty and
--     warehouse_qty are nullable until counted; the app computes the total.
--     UNIQUE(request_id, store_id, product_code) drives the upsert from the
--     store's count screen.

CREATE TABLE IF NOT EXISTS public.stock_count_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title            text,
  products         jsonb       NOT NULL DEFAULT '[]'::jsonb,   -- [{code,name,dept}]
  applies_to       text        NOT NULL DEFAULT 'all',         -- all | area | stores
  area_ids         uuid[]      NOT NULL DEFAULT '{}',
  store_ids        uuid[]      NOT NULL DEFAULT '{}',
  count_floor      boolean     NOT NULL DEFAULT true,
  count_warehouse  boolean     NOT NULL DEFAULT true,
  status           text        NOT NULL DEFAULT 'active',       -- active | closed
  created_by_name     text,
  created_by_user_id  uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  closed_at        timestamptz
);

CREATE TABLE IF NOT EXISTS public.stock_count_lines (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id       uuid        NOT NULL REFERENCES public.stock_count_requests(id) ON DELETE CASCADE,
  store_id         uuid        NOT NULL,
  product_code     text        NOT NULL,
  product_name     text,
  floor_qty        integer,
  warehouse_qty    integer,
  counted_by_name     text,
  counted_by_user_id  uuid,
  counted_at       timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (request_id, store_id, product_code)
);

CREATE INDEX IF NOT EXISTS idx_scl_request ON public.stock_count_lines(request_id);
CREATE INDEX IF NOT EXISTS idx_scl_store   ON public.stock_count_lines(store_id);
CREATE INDEX IF NOT EXISTS idx_scr_status  ON public.stock_count_requests(status);
