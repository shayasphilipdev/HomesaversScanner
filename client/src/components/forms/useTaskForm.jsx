import { useState, useRef } from 'react'
import { scanLookupOrNull } from '../../lib/api.js'

// Shared state + behaviour for the HO Task forms (A–J).
// Each form still owns its own EMPTY shape, validation, JSX, and payload
// builder -- this hook just removes the boilerplate that's identical across
// all of them: state slots, alt-barcode auto-fill from /alt-barcodes/lookup,
// and the saving/error/lookup-loading flags.
//
// Phase 3: Barcode_No is the primary key. A scan resolves the Alternate
// Barcode row and exposes it via t.lookupInfo (item_name, supl_id,
// supplier_code, item_status, barcode_status). Inactive items still save.
//
// Usage:
//   const t = useTaskForm({ initial: EMPTY })
//   <ScannerInput value={t.form.product_code} onChange={t.update('product_code')}
//                 onConfirm={t.triggerLookup} lookupLoading={t.lookupLoading} />
//   <LookupBanner info={t.lookupInfo} />
//
// altFields(t) returns the alt-barcode columns to merge into the saved record.
export function useTaskForm({ initial, onLookup } = {}) {
  const [form, setForm]           = useState(initial || {})
  const [saving, setSaving]       = useState(false)
  const [error, setError]         = useState('')
  const [lookupLoading, setLookupLoading] = useState(false)
  const [lookupInfo, setLookupInfo]       = useState(null)
  // Generation counter — incremented on every new lookup and on reset.
  // Stale async completions check their captured gen against the current value
  // and bail out silently, preventing old results from overwriting new state.
  const genRef = useRef(0)

  // Quick curried setter for any field: <input onChange={t.update('uom')} />
  const update = (key) => (v) => {
    setForm(f => ({ ...f, [key]: v?.target ? v.target.value : v }))
    if (error) setError('')
  }

  // Patch the form with an object; useful when several fields change at once.
  const patch = (next) => setForm(f => ({ ...f, ...next }))

  // Reset to the initial shape and wipe transient state.
  // Incrementing genRef invalidates any in-flight lookup so its result can
  // never land on the clean form that belongs to the next record.
  const reset = () => {
    genRef.current++
    setForm(initial || {})
    setLookupInfo(null)
    // Bumping genRef orphans any in-flight lookup: its finally block checks the
    // generation and will NOT clear this flag. Without clearing it here the
    // spinner — and every Save button gated on it — stays stuck on for the life
    // of the component. Tapping Clear during a lookup was enough to do it.
    // Nothing is being waited on after a reset, so false is always right.
    setLookupLoading(false)
    setError('')
  }

  // Scan -> resolve the Alternate Barcode row by Barcode_No -> stash the
  // result for the banner and the form-specific onLookup hook.
  //
  // Uses /scan/lookup, which returns the alt row AND the price row (nested
  // under `price`) in ONE request. Forms that need the department or selling
  // price read `product.price` in their onLookup instead of firing a second,
  // strictly-sequential /prices/lookup — that second hop was the same
  // multi-round-trip cost Dept Scan was rebuilt to remove, and it was being
  // paid on every scan of the highest-volume tasks.
  const triggerLookup = async (code) => {
    if (!code || code.length < 4) { setLookupInfo(null); return }
    // Clear immediately so the UI never shows stale data from a previous scan
    // while the new lookup is in flight.
    setLookupInfo(null)
    setLookupLoading(true)
    const gen = ++genRef.current
    try {
      const p = await scanLookupOrNull(code)
      if (gen !== genRef.current) return   // superseded by reset or newer scan
      if (p) {
        setLookupInfo(p)
        if (typeof onLookup === 'function') onLookup({ product: p, setForm, gen, genRef })
      } else {
        setLookupInfo(null)
      }
    } catch {
      // Silent on lookup miss -- the user can still save the raw barcode.
    } finally {
      if (gen === genRef.current) setLookupLoading(false)
    }
  }

  return {
    form, setForm, patch, update, reset,
    saving, setSaving,
    error,  setError,
    lookupLoading,
    lookupInfo, setLookupInfo,
    triggerLookup,
    genRef
  }
}

// The alt-barcode columns to persist on a task_records row. Spread into the
// createTaskRecord payload so reports can show item/supplier/status without a
// second lookup. barcode_no = scanned Barcode_No; product_barcode = EAN from lookup.
export function altFields(info, barcode) {
  // Trimmed UPC-A: some handhelds drop the 12th check digit, so a 12-digit US
  // barcode arrives as 11 and the Worker recovers it. When that happens,
  // info.barcode_no is the CORRECTED 12-digit code and info.recovered_from is
  // what the gun actually sent. Persist the corrected one — an 11-digit value
  // is never a valid retail barcode, and storing it is what left 177 historical
  // records unmatched until they had to be backfilled by hand. Dept Scan
  // already did this (DeptScan.jsx); doing it here gives every task form the
  // same behaviour. The raw scan is still kept in product_code by the caller.
  // Both halves are required before preferring the recovered code: a
  // recovered_from with an empty barcode_no would otherwise resolve to null and
  // drop the barcode from the record altogether, which is worse than storing
  // the short scan. The Worker always sets them together, so this is a guard
  // rather than a live path.
  const scanned   = (barcode || info?.barcode_no || '') || null
  const recovered = info?.recovered_from && info.barcode_no ? info.barcode_no : null
  return {
    barcode_no:      recovered || scanned || null,
    product_barcode: info?.ean_barcode   || null,   // EAN → "Product Code" in reports
    item_name:       info?.item_name     || null,
    supl_id:         info?.supl_id       || null,
    supplier_code:   info?.supplier_code || null,
    item_status:     info?.item_status   || null,
    barcode_status:  info?.barcode_status|| null
  }
}

// Small Active / Inactive pill. Active = green, Inactive = amber. Anything
// else (unknown source value) renders neutral grey.
function StatusPill({ label, value }) {
  const v = (value || '').toLowerCase()
  const tone = v === 'active'
    ? { bg: '#E6F4EA', fg: '#1E7B34', dot: '#3E9F4B' }
    : v === 'inactive'
      ? { bg: '#FCF3E2', fg: '#9A6B12', dot: '#E0A03A' }
      : { bg: 'var(--bg-soft)', fg: 'var(--text-muted)', dot: 'var(--text-muted)' }
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 6,
      background: tone.bg, color: tone.fg, borderRadius: 999,
      padding: '2px 10px', fontSize: 12, fontWeight: 600
    }}>
      <span style={{ width: 7, height: 7, borderRadius: '50%', background: tone.dot }} />
      {label}: {value || '—'}
    </span>
  )
}

// Shown under the scanner input once a barcode resolves against the
// Alternate Barcode table. Shows Product Code (EAN), Product Description,
// Supplier, and Product / Barcode status pills. Optionally shows the selling
// price (`price` = sale_rate from the prices table) when the caller passes it,
// plus the Department (`department` = item_group) and Product Status
// (`productStatus` = product_type from the prices/ItemMaster table) when the
// caller passes them — Department Check folds both into this box to save space.
// One short line for the product's live promotion (Promotion Master, via
// /scan/lookup `promo`). Kept to a single non-wrapping line because on the
// pricing gun the keyboard takes half the screen. Offer Price is blank for a
// 'Percentage' offer (the sync stores null for those).
export function PromoLine({ promo }) {
  if (!promo || !promo.promo_name) return null
  const price = promo.offer_price != null && promo.offer_price !== '' ? Number(promo.offer_price) : null
  return (
    <div style={{
      marginTop: 4, background: '#fff4d6', color: '#3b2a00', border: '1px solid #f0c14b', borderRadius: 6,
      padding: '2px 6px', fontSize: 12, display: 'flex', gap: 6, alignItems: 'baseline',
      whiteSpace: 'nowrap', overflow: 'hidden',
    }}>
      <span style={{ flex: 'none', background: '#f0c14b', fontWeight: 800, fontSize: 10, borderRadius: 3, padding: '0 4px' }}>PROMO</span>
      <span style={{ fontWeight: 700, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}
            title={promo.promo_name}>{promo.promo_name}</span>
      {promo.offer_qty != null && <span style={{ flex: 'none' }}>Qty {Number(promo.offer_qty)}</span>}
      {price != null && !isNaN(price) && <strong style={{ flex: 'none' }}>€{price.toFixed(2)}</strong>}
    </div>
  )
}

export function LookupBanner({ info, price, priceRed, wasPrice, department, departmentEmpty, productStatus, showPromo }) {
  if (!info) return null
  const supplier = [info.supl_id, info.supplier_code].filter(Boolean).join(' · ')
  const hasPrice    = price    != null && price    !== '' && !isNaN(Number(price))
  const hasWasPrice = wasPrice != null && wasPrice !== '' && !isNaN(Number(wasPrice))
  // Show the Department row whenever the caller opts in (passes either a value
  // or a placeholder) — that keeps it out of every other form's banner.
  const showDept = department != null || departmentEmpty != null
  return (
    <div className="form-group full" style={{
      marginTop: -2, marginBottom: 6,
      background: 'var(--surface-warm)', border: '1px solid var(--border)',
      borderRadius: 10, padding: '10px 12px', gap: 6
    }}>
      {info.item_name && (
        <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 2 }}>
          <span className="note" style={{ fontSize: 12, fontWeight: 400 }}>Product Description: </span>
          {info.item_name}
        </div>
      )}
      {info.ean_barcode && (
        <div className="note" style={{ fontSize: 13 }}>Product Code: <strong>{info.ean_barcode}</strong></div>
      )}
      {showDept && (
        <div className="note" style={{ fontSize: 13 }}>
          Department:{' '}
          {department
            ? <strong>{department}</strong>
            : <span style={{ color: 'var(--text-muted)' }}>{departmentEmpty || '—'}</span>}
        </div>
      )}
      {(hasPrice || hasWasPrice) && (
        <div className="note" style={{ fontSize: priceRed ? 14 : 13, display: 'flex', gap: 16, flexWrap: 'wrap' }}>
          {hasPrice && (
            <span>
              Selling Price:{' '}
              <strong style={priceRed ? { color: 'var(--red)', fontSize: 17, fontWeight: 800 } : undefined}>
                €{Number(price).toFixed(2)}
              </strong>
            </span>
          )}
          {hasWasPrice && (
            <span>
              Was Price: <strong>€{Number(wasPrice).toFixed(2)}</strong>
            </span>
          )}
        </div>
      )}
      {showPromo && <PromoLine promo={info.promo} />}
      {productStatus && (
        <div className="note" style={{ fontSize: 13 }}>Product Status: <strong>{productStatus}</strong></div>
      )}
      {supplier && (
        <div className="note" style={{ fontSize: 13 }}>Supplier: <strong>{supplier}</strong></div>
      )}
      <div className="flex-row" style={{ gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
        <StatusPill label="Product" value={info.item_status} />
        <StatusPill label="Barcode" value={info.barcode_status} />
      </div>
    </div>
  )
}
