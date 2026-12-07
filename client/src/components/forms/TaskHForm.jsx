import { useState, useRef } from 'react'
import { createTaskRecord, scanLookupOrNull } from '../../lib/api.js'
import { useStore } from '../../App.jsx'
import ScannerInput from './ScannerInput.jsx'
import { LookupBanner, altFields } from './useTaskForm.jsx'

// Task H — Stock Count
// product_code, shop_floor_count, notes
const EMPTY = { product_code: '', shop_floor_count: '', notes: '' }

export default function TaskHForm({ onSaved, storeId }) {
  const { session } = useStore()
  const [form, setForm]     = useState(EMPTY)
  const [saving, setSaving] = useState(false)
  const [error, setError]   = useState('')
  const [lookupLoading, setLookupLoading] = useState(false)
  const [lookupInfo, setLookupInfo] = useState(null)
  const [priceInfo, setPriceInfo]   = useState(null)

  // One /scan/lookup request returns the product AND its selling price, instead
  // of the two strictly-sequential hops this used to make (the price lookup
  // needed the first call's ean_barcode, so it could not overlap).
  //
  // The generation counter is new here: this form rolls its own triggerLookup
  // rather than using the hook's, so it previously had no protection against an
  // out-of-order response. A slow lookup for one barcode could land after a
  // faster lookup for the NEXT one and show the wrong product against the count
  // being typed. Stale generations now bail out instead.
  const genRef = useRef(0)
  const triggerLookup = async (code) => {
    if (!code || code.length < 4) { setLookupInfo(null); setPriceInfo(null); return }
    // Clear the previous scan's product/price before the new lookup so a blank
    // or stale snapshot can't be saved against the next barcode.
    setLookupInfo(null); setPriceInfo(null); setLookupLoading(true)
    const gen = ++genRef.current
    try {
      const p = await scanLookupOrNull(code)
      if (gen !== genRef.current) return   // superseded by a newer scan
      setLookupInfo(p || null)
      setPriceInfo(p?.price || null)
    } catch {} finally {
      if (gen === genRef.current) setLookupLoading(false)
    }
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!form.product_code.trim()) return setError('Product code is required.')
    if (form.shop_floor_count === '' || isNaN(Number(form.shop_floor_count)))
                                   return setError('Count must be a number.')
    if (Number(form.shop_floor_count) < 0)
                                   return setError('Count cannot be negative.')

    setSaving(true); setError('')
    try {
      const res = await createTaskRecord({
        task_type:    'H',
        store_id:           storeId || session.storeId || null,
        product_code: form.product_code.trim(),
        notes:        form.notes.trim() || null,
        ...altFields(lookupInfo, form.product_code.trim()),
        details: { shop_floor_count: Number(form.shop_floor_count) },
        status:       'pending'
      })
      setForm(EMPTY); setLookupInfo(null); setPriceInfo(null)
      onSaved?.({ queued: !!res?.queued, record: res?.queued ? null : res })
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="card" style={{ marginBottom: 24 }}>
      <div className="card-body">
        <form onSubmit={handleSubmit}>
          <div className="form-grid">
            <ScannerInput
              label="Product Barcode *"
              value={form.product_code}
              onChange={v => { setForm(f => ({ ...f, product_code: v })); setError('') }}
              onConfirm={triggerLookup}
              lookupLoading={lookupLoading}
              readerId="reader-h"
            />

            <LookupBanner info={lookupInfo} price={priceInfo?.sale_rate} productStatus={priceInfo?.product_type} showPromo />

            <div className="form-group">
              <label>Count in the Shop Floor *</label>
              <input
                type="number" value={form.shop_floor_count}
                onChange={e => setForm(f => ({ ...f, shop_floor_count: e.target.value }))}
                placeholder="0" min="0" step="1"
                autoFocus
              />
            </div>

            <div className="form-group full">
              <label>Notes (optional)</label>
              <textarea
                rows={2} value={form.notes}
                onChange={e => setForm(f => ({ ...f, notes: e.target.value }))}
                placeholder="Anything worth flagging…"
              />
            </div>
          </div>

          {error && <div className="login-error mt-12">{error}</div>}

          <div className="flex-row mt-20" style={{ justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn-outline" onClick={() => { setForm(EMPTY); setLookupInfo(null); setPriceInfo(null); setError('') }}>
              Clear
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving || (lookupLoading && navigator.onLine)}>
              {saving ? <><span className="spinner" /> Saving…</> : 'Save Record'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
