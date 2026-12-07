import { useState } from 'react'
import { createTaskRecord } from '../../lib/api.js'
import { useStore } from '../../App.jsx'
import ScannerInput from './ScannerInput.jsx'
import { useTaskForm, LookupBanner, altFields } from './useTaskForm.jsx'

// Task K — Price Check
// Scan a barcode → auto-fills Product Description (from alt_barcodes) and
// Selling Price (from the prices / ItemMaster table via EAN barcode).
const EMPTY = { product_code: '', description: '', sale_rate: '', item_group: '' }

export default function TaskKForm({ onSaved, storeId }) {
  const { session } = useStore()
  const [priceInfo, setPriceInfo] = useState(null)

  // onLookup fires after the alt-barcode row resolves. The ItemMaster selling
  // price now comes back in the SAME /scan/lookup response, so there is no
  // second request to /api/prices/lookup and no await here at all.
  const handleLookup = ({ product, setForm }) => {
    // Auto-fill description from the Alternate Barcode master.
    if (product.item_name) {
      setForm(f => ({ ...f, description: product.item_name }))
    }
    const price = product.price || null
    setPriceInfo(price)
    if (price) {
      setForm(f => ({
        ...f,
        sale_rate:  price.sale_rate != null ? String(price.sale_rate) : '',
        item_group: price.item_group || ''
      }))
    }
  }

  const t = useTaskForm({ initial: EMPTY, onLookup: handleLookup })

  const handleReset = () => {
    t.reset()
    setPriceInfo(null)
  }

  // Wipe the previous scan's price/description the instant a new scan starts, so
  // a fast sweep can never save a stale price — or a blank name — against the
  // next barcode. (triggerLookup clears lookupInfo; these form fields aren't.)
  const handleConfirm = (code) => {
    setPriceInfo(null)
    t.setForm(f => ({ ...f, description: '', sale_rate: '', item_group: '' }))
    t.triggerLookup(code)
  }

  const handleSubmit = async (e) => {
    e.preventDefault()
    if (!t.form.product_code.trim()) return t.setError('Scan or type a barcode first.')

    t.setSaving(true); t.setError('')
    try {
      const res = await createTaskRecord({
        task_type:    'K',
        store_id:     storeId || session.storeId || null,
        product_code: t.form.product_code.trim(),
        ...altFields(t.lookupInfo, t.form.product_code.trim()),
        details: {
          sale_rate:  t.form.sale_rate !== '' ? Number(t.form.sale_rate) : null,
          item_group: t.form.item_group || null
        },
        status: 'pending'
      })
      handleReset()
      onSaved?.({ queued: !!res?.queued, record: res?.queued ? null : res })
    } catch (err) {
      t.setError(err.message)
    } finally {
      t.setSaving(false)
    }
  }

  const priceMiss = t.lookupInfo && !priceInfo

  return (
    <div className="card" style={{ marginBottom: 24 }}>
      <div className="card-body">
        <form onSubmit={handleSubmit}>
          <ScannerInput
            label="Product Barcode *"
            value={t.form.product_code}
            onChange={t.update('product_code')}
            onConfirm={handleConfirm}
            lookupLoading={t.lookupLoading}
            readerId="reader-k"
            placeholder="Scan or type the barcode"
            inlineAction={
              <button
                type="submit"
                className="btn btn-primary"
                disabled={t.saving || (t.lookupLoading && navigator.onLine)}
                style={{ whiteSpace: 'nowrap' }}
              >
                {t.saving ? <span className="spinner" /> : 'Save'}
              </button>
            }
          />

          {/* Product info + Selling Price (red for Price Check) all in one box. */}
          <LookupBanner info={t.lookupInfo} price={t.form.sale_rate} priceRed wasPrice={priceInfo?.was_sale_rate} productStatus={priceInfo?.product_type} showPromo />

          {priceMiss && (
            <div className="note" style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 2 }}>
              This barcode was not found in the ItemMaster price list.
            </div>
          )}

          <div style={{ marginTop: 8 }}>
            <button type="button" className="btn btn-sm btn-outline" onClick={handleReset}>
              ✕ Clear
            </button>
          </div>

          {t.error && <div className="login-error mt-12">{t.error}</div>}
        </form>
      </div>
    </div>
  )
}
