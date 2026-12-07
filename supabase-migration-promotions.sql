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
