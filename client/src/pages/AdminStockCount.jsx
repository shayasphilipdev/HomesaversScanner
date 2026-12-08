import { useEffect, useState } from 'react'
import { useStore } from '../App.jsx'
import {
  getStores, getAreas, scanLookup,
  stockCountRequests, createStockCountRequest, setStockCountRequestStatus, stockCountReport
} from '../lib/api.js'
import { downloadExcel } from '../lib/excel.js'
import { useToast } from '../components/Toast.jsx'
import { canAccessTemplates } from '../lib/roles.js'
import AdminNav from '../components/AdminNav.jsx'
import ScopePicker from '../components/forms/ScopePicker.jsx'

// Buying office — Stock Count Requests.
// Create a request (one product or a short list, targeted at stores) and pull
// the per-store shop-floor / warehouse counts back (with Excel export).
// Task-creator roles only (same gate as task templates).
export default function AdminStockCount() {
  const { session } = useStore()
  const toast = useToast()
  const allowed = canAccessTemplates(session)

  const [tab, setTab] = useState('create')
  const [stores, setStores] = useState([])
  const [areas, setAreas]   = useState([])

  useEffect(() => {
    if (!allowed) return
    getStores().then(setStores).catch(() => {})
    getAreas().then(setAreas).catch(() => {})
  }, [allowed])

  if (!allowed) {
    return <div className="card"><div className="empty-state"><p>Only task-creator roles can manage stock count requests.</p></div></div>
  }

  return (
    <div>
      <div className="page-header">
        <div>
          <div className="page-title">Stock counts</div>
          <div className="page-subtitle">Ask stores to count a product or a short list — shop floor + warehouse</div>
        </div>
      </div>
      <AdminNav />

      <div className="flex-row" style={{ gap: 6, marginBottom: 16 }}>
        <button className={`btn btn-sm ${tab === 'create' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('create')}>Create request</button>
        <button className={`btn btn-sm ${tab === 'requests' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('requests')}>Requests &amp; reports</button>
      </div>

      {tab === 'create'
        ? <CreateTab stores={stores} areas={areas} toast={toast} onCreated={() => setTab('requests')} />
        : <RequestsTab toast={toast} />}
    </div>
  )
}

// ── Create ──────────────────────────────────────────────────────────────────
function CreateTab({ stores, areas, toast, onCreated }) {
  const [title, setTitle]       = useState('')
  const [products, setProducts] = useState([])   // [{code,name,dept}]
  const [code, setCode]         = useState('')
  const [looking, setLooking]   = useState(false)
  const [floor, setFloor]       = useState(true)
  const [ware, setWare]         = useState(true)
  const [scope, setScope]       = useState({ all_stores: true, store_ids: [], area_ids: [] })
  const [saving, setSaving]     = useState(false)

  const addProduct = async () => {
    const c = code.trim()
    if (!c) return
    if (products.some(p => p.code === c)) { setCode(''); return }
    setLooking(true)
    let name = '', dept = ''
    try {
      const r = await scanLookup(c)
      if (r) { name = r.item_name || ''; dept = r.price?.item_group || '' }
    } catch {}
    setProducts(prev => [...prev, { code: c, name: name || '(unknown product)', dept }])
    setCode(''); setLooking(false)
  }
  const removeProduct = (c) => setProducts(prev => prev.filter(p => p.code !== c))

  const submit = async () => {
    if (!products.length) return toast.error('Add at least one product.')
    if (!floor && !ware)  return toast.error('Pick at least one count location.')
    if (!scope.all_stores && !scope.area_ids.length && !scope.store_ids.length)
      return toast.error('Choose which stores to send to.')
    setSaving(true)
    try {
      await createStockCountRequest({ title: title.trim() || null, products, count_floor: floor, count_warehouse: ware, scope })
      toast.success('Request sent to stores.')
      setTitle(''); setProducts([]); setFloor(true); setWare(true); setScope({ all_stores: true, store_ids: [], area_ids: [] })
      onCreated?.()
    } catch (e) { toast.error(e.message || 'Could not create request.') }
    finally { setSaving(false) }
  }

  return (
    <div className="card"><div className="card-body">
      <div className="form-group">
        <label>Request name (optional)</label>
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="e.g. Fairy pods stock check" />
      </div>

      <div className="form-group">
        <label>Products to count *</label>
        <div className="flex-row" style={{ gap: 8 }}>
          <input value={code} onChange={e => setCode(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addProduct() } }}
            placeholder="Scan or type a barcode, then Add" style={{ flex: 1 }} />
          <button type="button" className="btn btn-outline" onClick={addProduct} disabled={looking || !code.trim()}>
            {looking ? <><span className="spinner" /> …</> : 'Add'}
          </button>
        </div>
        {products.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 10 }}>
            {products.map(p => (
              <div key={p.code} className="flex-row" style={{ alignItems: 'center', gap: 10, border: '1px solid var(--border,#e2e8f0)', borderRadius: 8, padding: '8px 10px' }}>
                <span style={{ flex: 1, minWidth: 0 }}>
                  <strong style={{ display: 'block', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{p.name}</strong>
                  <span className="note" style={{ fontSize: 12 }}>{p.code}{p.dept ? ` · ${p.dept}` : ''}</span>
                </span>
                <button type="button" className="btn btn-sm btn-outline" onClick={() => removeProduct(p.code)}>Remove</button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="form-group">
        <label>Count locations *</label>
        <div className="flex-row" style={{ gap: 16 }}>
          <label className="flex-row" style={{ gap: 6 }}><input type="checkbox" checked={floor} onChange={e => setFloor(e.target.checked)} /> Shop floor</label>
          <label className="flex-row" style={{ gap: 6 }}><input type="checkbox" checked={ware} onChange={e => setWare(e.target.checked)} /> Warehouse</label>
        </div>
      </div>

      <div className="form-group">
        <label>Which stores *</label>
        <ScopePicker value={scope} onChange={setScope} stores={stores} areas={areas} />
      </div>

      <div className="flex-row mt-20" style={{ justifyContent: 'flex-end' }}>
        <button className="btn btn-primary" disabled={saving} onClick={submit}>
          {saving ? <><span className="spinner" /> Sending…</> : 'Send request to stores'}
        </button>
      </div>
    </div></div>
  )
}

// ── Requests & reports ────────────────────────────────────────────────────
function RequestsTab({ toast }) {
  const [reqs, setReqs]       = useState(null)
  const [showClosed, setShowClosed] = useState(false)
  const [openId, setOpenId]  = useState(null)
  const [report, setReport]  = useState(null)   // { request, cols, headers, rows }
  const [loadingReport, setLoadingReport] = useState(false)

  const load = async () => {
    try { setReqs(await stockCountRequests(showClosed)) } catch { setReqs([]) }
  }
  useEffect(() => { load() }, [showClosed])   // eslint-disable-line react-hooks/exhaustive-deps

  const viewReport = async (id) => {
    setOpenId(id); setReport(null); setLoadingReport(true)
    try { setReport(await stockCountReport(id)) } catch (e) { toast.error(e.message) }
    finally { setLoadingReport(false) }
  }
  const close = async (id, status) => {
    try { await setStockCountRequestStatus(id, status); toast.success(status === 'closed' ? 'Request closed.' : 'Request reopened.'); load() }
    catch (e) { toast.error(e.message) }
  }
  const exportXlsx = () => {
    if (!report) return
    const name = (report.request.title || 'stock-count') + '.xlsx'
    downloadExcel(name.replace(/[^\w.-]+/g, '_'), report.rows, report.cols, report.headers)
  }

  if (reqs === null) return <div className="card"><div className="card-body"><span className="spinner" /> Loading…</div></div>

  return (
    <>
      <label className="flex-row" style={{ gap: 6, marginBottom: 12 }}>
        <input type="checkbox" checked={showClosed} onChange={e => setShowClosed(e.target.checked)} /> Show closed requests
      </label>

      {reqs.length === 0 && <div className="card"><div className="empty-state"><p>No stock count requests yet.</p></div></div>}

      {reqs.map(r => {
        const n = (r.products || []).length
        const title = r.title || (n === 1 ? r.products[0]?.name : `${n} products`)
        return (
          <div key={r.id} className="card" style={{ marginBottom: 12 }}><div className="card-body">
            <div className="flex-row" style={{ alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 16 }}>{title}</strong>
              <span className="note" style={{ fontSize: 12 }}>{n} product{n !== 1 ? 's' : ''}</span>
              <span style={{ fontSize: 12, fontWeight: 700, padding: '2px 8px', borderRadius: 99,
                background: r.status === 'active' ? '#e7f6ef' : 'var(--bg-soft,#eef1f5)', color: r.status === 'active' ? '#047857' : 'var(--text-muted,#64748b)' }}>
                {r.status === 'active' ? 'Active' : 'Closed'}
              </span>
              <span className="note" style={{ marginLeft: 'auto', fontSize: 12 }}>
                {r.stores_counted} of {r.stores_targeted} stores · {r.lines_counted} line{r.lines_counted !== 1 ? 's' : ''}
              </span>
            </div>
            <div className="note" style={{ fontSize: 12, marginTop: 4 }}>
              {[r.count_floor && 'Shop floor', r.count_warehouse && 'Warehouse'].filter(Boolean).join(' + ')}
              {r.created_by_name ? ` · by ${r.created_by_name}` : ''}
            </div>
            <div className="flex-row" style={{ gap: 8, marginTop: 10 }}>
              <button className="btn btn-sm btn-outline" onClick={() => viewReport(r.id)}>View report</button>
              {r.status === 'active'
                ? <button className="btn btn-sm btn-outline" onClick={() => close(r.id, 'closed')}>Close</button>
                : <button className="btn btn-sm btn-outline" onClick={() => close(r.id, 'active')}>Reopen</button>}
            </div>

            {openId === r.id && (
              <div style={{ marginTop: 14, borderTop: '1px solid var(--border,#e2e8f0)', paddingTop: 12 }}>
                {loadingReport && <span className="spinner" />}
                {report && !loadingReport && (
                  report.rows.length === 0
                    ? <span className="note">No stores have counted this yet.</span>
                    : <>
                        <div className="flex-row" style={{ justifyContent: 'flex-end', marginBottom: 8 }}>
                          <button className="btn btn-sm btn-primary" onClick={exportXlsx}>Download Excel</button>
                        </div>
                        <div style={{ overflowX: 'auto' }}>
                          <table className="data-table" style={{ width: '100%', fontSize: 13 }}>
                            <thead><tr>{report.headers.map(h => <th key={h} style={{ textAlign: 'left', padding: '6px 8px' }}>{h}</th>)}</tr></thead>
                            <tbody>
                              {report.rows.map((row, i) => (
                                <tr key={i}>{report.cols.map(c => <td key={c} style={{ padding: '6px 8px', whiteSpace: 'nowrap' }}>{String(row[c] ?? '')}</td>)}</tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </>
                )}
              </div>
            )}
          </div></div>
        )
      })}
    </>
  )
}
