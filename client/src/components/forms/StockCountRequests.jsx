import { useEffect, useState, useCallback } from 'react'
import { stockCountActive, saveStockCountLine } from '../../lib/api.js'
import { useToast } from '../Toast.jsx'

// Shown at the top of the Stock Count HO task (type H) when Buying office has an
// active request targeting this store. Pricer-gun layout: counts sit high so
// the on-screen keyboard (which covers the lower half) never hides them; the
// two count fields are side by side; ± steppers are primary so the keyboard is
// rarely needed. Mirrors the approved prototype.

const GREEN = '#059669', GREEN_D = '#047857'

function lineOf(req, code) {
  return (req.lines || []).find(l => String(l.product_code) === String(code)) || null
}
function isCounted(req, code) {
  const l = lineOf(req, code)
  return !!l && (l.floor_qty !== null || l.warehouse_qty !== null)
}

export default function StockCountRequests({ storeId }) {
  const toast = useToast()
  const [reqs, setReqs]   = useState(null)   // null = loading
  const [openId, setOpenId] = useState(null) // request being counted
  const [view, setView]   = useState('list') // 'list' | 'count'
  const [idx, setIdx]     = useState(0)      // product index within open request
  const [floor, setFloor] = useState(0)
  const [ware, setWare]   = useState(0)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    if (!storeId) { setReqs([]); return }
    try { setReqs(await stockCountActive(storeId)) }
    catch { setReqs([]) }   // silent: this is an add-on above the normal form
  }, [storeId])

  useEffect(() => { load() }, [load])

  if (!reqs || reqs.length === 0) return null

  const openReq = reqs.find(r => r.id === openId) || null

  const startReq = (req) => {
    setOpenId(req.id)
    if ((req.products || []).length <= 1) { openProduct(req, 0) }
    else { setView('list') }
  }
  const openProduct = (req, i) => {
    const p = req.products[i]
    const l = lineOf(req, p.code)
    setIdx(i)
    setFloor(l && l.floor_qty !== null ? l.floor_qty : 0)
    setWare(l && l.warehouse_qty !== null ? l.warehouse_qty : 0)
    setView('count')
  }
  const backToList = (req) => {
    if ((req.products || []).length <= 1) { setOpenId(null) }
    else { setView('list') }
  }

  const save = async () => {
    const req = openReq, p = req.products[idx]
    setSaving(true)
    try {
      const line = await saveStockCountLine({
        request_id: req.id, store_id: storeId, product_code: p.code,
        floor_qty: req.count_floor ? floor : null,
        warehouse_qty: req.count_warehouse ? ware : null
      })
      // merge the saved line back into local state
      setReqs(prev => prev.map(r => r.id !== req.id ? r : {
        ...r, lines: [...(r.lines || []).filter(l => String(l.product_code) !== String(p.code)), line]
      }))
      const merged = { ...req, lines: [...(req.lines || []).filter(l => String(l.product_code) !== String(p.code)), line] }
      // advance to the next uncounted product, else back to list / done
      let next = -1
      for (let k = 0; k < merged.products.length; k++) {
        if (k !== idx && !isCounted(merged, merged.products[k].code)) { next = k; break }
      }
      if (next >= 0) { openProduct(merged, next) }
      else { toast.success('Count saved.'); backToList(merged) }
    } catch (e) {
      toast.error(e.message || 'Could not save count.')
    } finally { setSaving(false) }
  }

  // ---------- render ----------
  const card = (req) => {
    const n = (req.products || []).length
    const done = (req.products || []).filter(p => isCounted(req, p.code)).length
    const single = n <= 1
    return (
      <div key={req.id} style={{
        border: `1.5px solid ${GREEN}`, borderRadius: 13, padding: 13, marginBottom: 12,
        background: 'var(--bg-soft, #f0faf5)', display: 'flex', flexDirection: 'column', gap: 7
      }}>
        <span style={{ fontSize: 12, fontWeight: 800, color: GREEN_D, textTransform: 'uppercase', letterSpacing: '.04em' }}>
          📋 Requested by Buying office
        </span>
        <div style={{ fontWeight: 700, fontSize: 17 }}>
          {req.title || (single ? req.products[0]?.name : `Count ${n} products`)}
        </div>
        <div className="note" style={{ fontSize: 13 }}>
          {[req.count_floor && 'Shop floor', req.count_warehouse && 'Warehouse'].filter(Boolean).join(' + ')}
          {single ? ` · ${req.products[0]?.dept || ''}` : ''}
        </div>
        {done > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div className="note" style={{ fontSize: 12, display: 'flex', justifyContent: 'space-between' }}>
              <span>Your progress</span><strong>{done} of {n}</strong>
            </div>
            <div style={{ height: 8, background: 'var(--bg-soft,#e6e8ea)', borderRadius: 99, overflow: 'hidden' }}>
              <div style={{ height: '100%', width: `${(done / n) * 100}%`, background: GREEN, borderRadius: 99 }} />
            </div>
          </div>
        )}
        <button className="btn" style={{ alignSelf: 'flex-start', background: GREEN, color: '#fff', fontWeight: 700 }}
          onClick={() => startReq(req)}>
          {done > 0 ? 'Continue' : 'Start counting'} →
        </button>
      </div>
    )
  }

  if (!openReq) return <div style={{ marginBottom: 8 }}>{reqs.map(card)}</div>

  // list view (multi-product)
  if (view === 'list') {
    const n = openReq.products.length
    const done = openReq.products.filter(p => isCounted(openReq, p.code)).length
    return (
      <div style={{ border: `1.5px solid ${GREEN}`, borderRadius: 13, padding: 13, marginBottom: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div className="flex-row" style={{ alignItems: 'center', gap: 8 }}>
          <button className="btn btn-sm btn-outline" onClick={() => setOpenId(null)}>← Close</button>
          <strong style={{ fontSize: 15 }}>Count request</strong>
          <span className="note" style={{ marginLeft: 'auto', fontSize: 12 }}>{done} of {n}</span>
        </div>
        <div style={{ height: 8, background: 'var(--bg-soft,#e6e8ea)', borderRadius: 99, overflow: 'hidden' }}>
          <div style={{ height: '100%', width: `${(done / n) * 100}%`, background: GREEN, borderRadius: 99 }} />
        </div>
        {openReq.products.map((p, i) => {
          const counted = isCounted(openReq, p.code)
          const l = lineOf(openReq, p.code)
          const tot = (l?.floor_qty || 0) + (l?.warehouse_qty || 0)
          return (
            <button key={p.code} onClick={() => openProduct(openReq, i)}
              style={{ display: 'flex', alignItems: 'center', gap: 11, textAlign: 'left', cursor: 'pointer',
                background: 'var(--card,#fff)', border: `1px solid ${counted ? GREEN : 'var(--border,#e2e8f0)'}`,
                borderRadius: 12, padding: 11 }}>
              <span style={{ width: 34, height: 34, borderRadius: 8, flex: '0 0 auto', display: 'grid', placeItems: 'center',
                fontWeight: 700, color: counted ? '#fff' : 'var(--text-muted,#475569)', background: counted ? GREEN : 'var(--bg-soft,#f1f4f8)' }}>
                {counted ? '✓' : i + 1}
              </span>
              <span style={{ flex: 1, minWidth: 0 }}>
                <span style={{ display: 'block', fontWeight: 700, fontSize: 14, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.name || p.code}</span>
                <span className="note" style={{ fontSize: 12 }}>{p.code}{p.dept ? ` · ${p.dept}` : ''}</span>
              </span>
              <span style={{ fontSize: 12, fontWeight: 800, padding: '4px 9px', borderRadius: 99,
                background: counted ? '#e7f6ef' : '#fef3e2', color: counted ? GREEN_D : '#b45309' }}>
                {counted ? `${tot} counted` : 'To count'}
              </span>
            </button>
          )
        })}
      </div>
    )
  }

  // count view
  const p = openReq.products[idx]
  const total = (openReq.count_floor ? Number(floor || 0) : 0) + (openReq.count_warehouse ? Number(ware || 0) : 0)
  const stepper = (label, sub, val, setVal) => (
    <div style={{ flex: 1, minWidth: 0, background: 'var(--card,#fff)', border: '1px solid var(--border,#e2e8f0)', borderRadius: 11, padding: '8px 8px 9px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 5 }}>
      <div style={{ textAlign: 'center' }}>
        <strong style={{ fontSize: 14 }}>{label}</strong>
        <span className="note" style={{ display: 'block', fontSize: 11 }}>{sub}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', border: '1px solid var(--border,#e2e8f0)', borderRadius: 10, overflow: 'hidden', width: '100%' }}>
        <button type="button" aria-label={`minus ${label}`} onClick={() => setVal(v => Math.max(0, Number(v || 0) - 1))}
          style={{ width: 42, height: 44, border: 'none', background: 'var(--bg-soft,#f1f4f8)', fontSize: 22, fontWeight: 700, cursor: 'pointer', color: '#334155' }}>−</button>
        <input type="number" inputMode="numeric" min="0" step="1" value={val}
          onChange={e => { const n = e.target.value === '' ? 0 : Math.max(0, Math.round(Number(e.target.value))); setVal(Number.isFinite(n) ? n : 0) }}
          style={{ flex: 1, minWidth: 0, width: '100%', height: 44, border: 'none', textAlign: 'center', fontSize: 20, fontWeight: 800, background: 'transparent' }} />
        <button type="button" aria-label={`plus ${label}`} onClick={() => setVal(v => Number(v || 0) + 1)}
          style={{ width: 42, height: 44, border: 'none', background: 'var(--bg-soft,#f1f4f8)', fontSize: 22, fontWeight: 700, cursor: 'pointer', color: '#334155' }}>+</button>
      </div>
    </div>
  )

  return (
    <div style={{ border: `1.5px solid ${GREEN}`, borderRadius: 13, padding: 13, marginBottom: 12, display: 'flex', flexDirection: 'column', gap: 11 }}>
      <div className="flex-row" style={{ alignItems: 'center', gap: 8 }}>
        <button className="btn btn-sm btn-outline" onClick={() => backToList(openReq)}>← Back</button>
        <strong style={{ fontSize: 15 }}>Enter count</strong>
        {openReq.products.length > 1 && <span className="note" style={{ marginLeft: 'auto', fontSize: 12 }}>{idx + 1} of {openReq.products.length}</span>}
      </div>

      <div style={{ background: 'var(--card,#fff)', border: '1px solid var(--border,#e2e8f0)', borderRadius: 11, padding: '9px 11px' }}>
        {p.dept && <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: '.04em', textTransform: 'uppercase', color: '#475569' }}>{p.dept}</div>}
        <div style={{ fontWeight: 700, fontSize: 16, lineHeight: 1.2 }}>{p.name || p.code}</div>
        <div className="note" style={{ fontSize: 12 }}>{p.code}</div>
      </div>

      <div style={{ display: 'flex', gap: 9 }}>
        {openReq.count_floor     && stepper('Shop floor', 'shelves & displays', floor, setFloor)}
        {openReq.count_warehouse && stepper('Warehouse', 'back stockroom', ware, setWare)}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', background: '#e7f6ef', borderRadius: 10, padding: '7px 13px' }}>
        <span style={{ fontSize: 13, fontWeight: 800, color: '#475569', textTransform: 'uppercase', letterSpacing: '.03em' }}>Total in store</span>
        <span style={{ fontWeight: 800, fontSize: 24, color: GREEN_D }}>{total}</span>
      </div>

      <button className="btn" style={{ background: GREEN, color: '#fff', fontWeight: 700, padding: 14, fontSize: 16 }} disabled={saving} onClick={save}>
        {saving ? <><span className="spinner" /> Saving…</> : '✓ Save count'}
      </button>
    </div>
  )
}
