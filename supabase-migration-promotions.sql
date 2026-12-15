-- Promotions (2026-12-07): our live offers from the daily
-- PromotionMaster_YYYY_MM_DD VRS.xlsx, first tab only, in-date rows only.
-- Loaded by scripts/sync-promotions.py; shown on Price Check, Promotion Error,
-- Miscellaneous (name, qty, price) and PO to Order (name only).
--
-- Key: one row per promotion per product. product_id = alt_barcodes.ean_barcode
-- (the item code, e.g. 11-24-019-00). The sync upserts the whole file, then
-- flush_stale_promotions() removes rows not touched by that run -- called only
-- after every chunk has landed, so a failed run keeps yesterday's offers.

CREATE TABLE IF NOT EXISTS promotions (
  promo_id     text        NOT NULL,
  product_id   text        NOT NULL,
  promo_name   text,
  offer_qty    numeric,
  offer_price  numeric,               -- null for 'Percentage' offers
  offer_type   text,                  -- the file's "Offer Type 1"
  start_date   date,
  end_date     date,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (promo_id, product_id)
);

CREATE INDEX IF NOT EXISTS promotions_product_idx ON promotions (product_id, start_date DESC);

CREATE OR REPLACE FUNCTION public.flush_stale_promotions(p_before timestamptz)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_catalog'
AS $function$
DECLARE n integer;
BEGIN
  DELETE FROM promotions WHERE updated_at < p_before;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $function$;

-- 2026-12-11: Reports -> Promotions. In-date promotions joined to the product master.
CREATE OR REPLACE FUNCTION report_promotions()
RETURNS TABLE (promo_id text, promo_name text, offer_type text, offer_qty numeric, offer_price numeric,
  start_date date, end_date date, product_id text, description text, selling_price numeric,
  category text, subcategory text, supplier text)
LANGUAGE sql STABLE AS $$
  SELECT p.promo_id, p.promo_name, p.offer_type, p.offer_qty::numeric, p.offer_price::numeric,
         p.start_date, p.end_date, p.product_id, pm.product_description, pm.selling_price::numeric,
         pm.category::text, pm.subcategory::text, pm.supplier::text
  FROM promotions p
  LEFT JOIN LATERAL (SELECT * FROM product_master m WHERE m.product_code = p.product_id LIMIT 1) pm ON true
  WHERE (now() AT TIME ZONE 'Europe/Dublin')::date BETWEEN p.start_date AND p.end_date
  ORDER BY p.promo_name, pm.product_description
$$;

-- 2026-12-15: look up each product directly instead of through product_master
-- (which needs a primary alt_barcodes row and an active supplier). Name and
-- supplier from alt_barcodes (primary first), price and category from prices.
CREATE OR REPLACE FUNCTION report_promotions()
RETURNS TABLE (promo_id text, promo_name text, offer_type text, offer_qty numeric, offer_price numeric,
  start_date date, end_date date, product_id text, description text, selling_price numeric,
  category text, subcategory text, supplier text)
LANGUAGE sql STABLE AS $$
  SELECT p.promo_id, p.promo_name, p.offer_type, p.offer_qty::numeric, p.offer_price::numeric,
         p.start_date, p.end_date, p.product_id, ab.item_name, pr.sale_rate::numeric,
         pr.item_group::text, pr.item_subgrp_id::text, ab.supl_id::text
  FROM promotions p
  LEFT JOIN LATERAL (SELECT a.item_name, a.supl_id FROM alt_barcodes a
                     WHERE a.ean_barcode = p.product_id
                     ORDER BY a.is_primary DESC NULLS LAST, a.barcode_status ASC NULLS LAST
                     LIMIT 1) ab ON true
  LEFT JOIN LATERAL (SELECT x.sale_rate, x.item_group, x.item_subgrp_id FROM prices x
                     WHERE x.ean_barcode = p.product_id LIMIT 1) pr ON true
  WHERE (now() AT TIME ZONE 'Europe/Dublin')::date BETWEEN p.start_date AND p.end_date
  ORDER BY p.promo_name, ab.item_name
$$;

-- 2026-12-15: product name and supplier now come from the Item Master.
-- sync-prices.py loads Item_Name and Supl_Id into prices; the report uses them
-- first and falls back to alt_barcodes.
ALTER TABLE prices ADD COLUMN IF NOT EXISTS item_name text;
ALTER TABLE prices ADD COLUMN IF NOT EXISTS supl_id text;
CREATE OR REPLACE FUNCTION report_promotions()
RETURNS TABLE (promo_id text, promo_name text, offer_type text, offer_qty numeric, offer_price numeric,
  start_date date, end_date date, product_id text, description text, selling_price numeric,
  category text, subcategory text, supplier text)
LANGUAGE sql STABLE AS $$
  SELECT p.promo_id, p.promo_name, p.offer_type, p.offer_qty::numeric, p.offer_price::numeric,
         p.start_date, p.end_date, p.product_id,
         COALESCE(pr.item_name, ab.item_name), pr.sale_rate::numeric,
         pr.item_group::text, pr.item_subgrp_id::text, COALESCE(pr.supl_id, ab.supl_id::text)
  FROM promotions p
  LEFT JOIN LATERAL (SELECT x.item_name, x.supl_id, x.sale_rate, x.item_group, x.item_subgrp_id FROM prices x
                     WHERE x.ean_barcode = p.product_id LIMIT 1) pr ON true
  LEFT JOIN LATERAL (SELECT a.item_name, a.supl_id FROM alt_barcodes a
                     WHERE a.ean_barcode = p.product_id
                     ORDER BY a.is_primary DESC NULLS LAST, a.barcode_status ASC NULLS LAST
                     LIMIT 1) ab ON true
  WHERE (now() AT TIME ZONE 'Europe/Dublin')::date BETWEEN p.start_date AND p.end_date
  ORDER BY p.promo_name, 9
$$;
