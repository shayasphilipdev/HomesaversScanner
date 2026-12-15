import { Fragment, useState, useEffect, useMemo } from 'react'
import { useStore } from '../App.jsx'
import {
  getStores, getTaskTypes, getToken, getTaskRecords,
  updateTaskRecord, bulkReviewTaskRecords, bulkClearTaskRecords,
  bulkDeleteTaskRecords, deleteJkMatching,
  adminListTemplates, getStoreTaskReportRows,
  clearToken, getProductMaster, getProductMasterFilters,
  getSpacePlanReport, getCompetitorReport, sendToPricing, sendToPriceIntelligence, getBmReductions, getPromotionsReport,
  reverseTaskRecordStatus, getDuplicateKeys,
  getMessageRecipients, assignTaskRecord, unassignTaskRecord
} from '../lib/api.js'
import { useLocation } from 'react-router-dom'
import { COMPETITION_REPORT_COLS, COMPETITION_REPORT_HEADERS, COMPETITION_REPORT_MIN_WIDTHS } from '../lib/competitionOptions.js'
import { TASK_FORMS, STORE_ARCHIVABLE } from '../lib/taskTypes.js'
import { isAdminRole } from '../lib/roles.js'
import { pricingState, dupKey } from '../lib/pricingState.js'
import ConfirmArchiveModal from '../components/ConfirmArchiveModal.jsx'
import { downloadExcel } from '../lib/excel.js'
import { useToast } from '../components/Toast.jsx'
import MultiSelectDropdown from '../components/forms/MultiSelectDropdown.jsx'
import ConfirmDeleteModal from '../components/ConfirmDeleteModal.jsx'
import AdminReports from './AdminReports.jsx'
import ExpiryReport from './ExpiryReport.jsx'
import { canAccessMasterReports } from '../lib/roles.js'
import RecordMessages from '../components/RecordMessages.jsx'
import RecordDetailModal from '../components/RecordDetailModal.jsx'
import AgeClock from '../components/AgeClock.jsx'
import { safeHref } from '../lib/safeUrl.js'

function toLocalInput(d) {
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// Compact date for the report grid — the full timestamp is in the Details popup.
function formatDMY(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  if (isNaN(d)) return '—'
  const p = n => String(n).padStart(2, '0')
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${String(d.getFullYear()).slice(2)}`
}

function formatDT(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  return d.toLocaleDateString('en-IE', { day: '2-digit', month: 'short' })
    + ' ' + d.toLocaleTimeString('en-IE', { hour: '2-digit', minute: '2-digit' })
}

const STATUS_LABEL = {
  pending:          { label: 'Pending',          cls: 'badge-pending' },
  completed:        { label: 'Completed by HO',  cls: 'badge-completed' },
  no_change_needed: { label: 'No change needed', cls: 'badge-pending' },
  store_completed:  { label: 'Store confirmed',  cls: 'badge-store-done' },
  cleared:          { label: 'Archived',         cls: 'badge-store-done' }
}

const SUBTITLES = {
  hq:         'HO task records — error reports from stores',
  promotions: 'Promotions — offers running today, from the daily PromotionMaster file',
  bmreductions:'Dead Stock — one-off / clearance B&M products from Department Check',
  store:      'Store tasks — operational checklist completions',
  expiry:     'Expiry Overview — Reduce-to-Clear activity across sweeps',
  product:    'Product Master — look up any product',
  master:     'Master reports — back-office data tables',
  spaceplan:  'Space Plan — equipment counts by store and department',
  competition:'Local Competitors — competitors recorded around each store'
}

export default function Reports() {
  const { session, appConfig } = useStore()
  const [tab, setTab] = useState('hq')
  const isBO = session?.mode === 'backoffice'
  const showMaster = canAccessMasterReports(session)
  const showCompetition = appConfig?.competition_enabled !== false

  return (
    <div>
      <div className="page-header">
        <div>
          <div className="page-title">Reports</div>
          <div className="page-subtitle">{SUBTITLES[tab] || ''}</div>
        </div>
        <div className="flex-row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button className={`btn btn-sm ${tab === 'hq' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('hq')}>HO records</button>
          <button className={`btn btn-sm ${tab === 'promotions' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('promotions')}>Promotions</button>
          {isBO && (
            <button className={`btn btn-sm ${tab === 'bmreductions' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('bmreductions')}>Dead Stock</button>
          )}
          <button className={`btn btn-sm ${tab === 'store' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('store')}>Store tasks</button>
          {isBO && (
            <button className={`btn btn-sm ${tab === 'expiry' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('expiry')}>Expiry</button>
          )}
          <button className={`btn btn-sm ${tab === 'product' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('product')}>Product Master</button>
          <button className={`btn btn-sm ${tab === 'spaceplan' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('spaceplan')}>Space Plan</button>
          {showCompetition && (
            <button className={`btn btn-sm ${tab === 'competition' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('competition')}>Local Competitors</button>
          )}
          {showMaster && (
            <button className={`btn btn-sm ${tab === 'master' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('master')}>Master Reports</button>
          )}
        </div>
      </div>
      {tab === 'hq'        && <HQReports />}
      {tab === 'promotions' && <PromotionsReport />}
      {tab === 'bmreductions' && isBO && <BMReductionsReport />}
      {tab === 'store'     && <StoreTaskReports />}
      {tab === 'expiry'    && isBO && <ExpiryReport />}
      {tab === 'product'   && <ProductMasterReport />}
      {tab === 'spaceplan' && <SpacePlanReport />}
      {tab === 'competition' && showCompetition && <CompetitionReport />}
      {tab === 'master'    && showMaster && <AdminReports embedded />}
    </div>
  )
}

// Product Master — searchable product lookup for every user. Backed by the
// product_master materialized view (alt_barcodes + prices). View-only: search
// by code / barcode / description / category / subcategory. No export.
// minWidth, not width/maxWidth — a floor so short values (most rows) don't
// stretch the column, but never a cap that could cut off a longer one
// (a code or a name that happens to run long stays fully visible).
const PM_COLUMNS = [
  { key: 'product_code',        label: 'Product Code',        minWidth: 110 },
  { key: 'product_description', label: 'Product Description' },  // flexible — absorbs leftover width
  { key: 'selling_price',       label: 'Selling Price',       minWidth: 90,  get: r => r.selling_price != null && r.selling_price !== '' ? `€${Number(r.selling_price).toFixed(2)}` : '' },
  { key: 'category',            label: 'Category',            minWidth: 110 },
  { key: 'subcategory',         label: 'Subcategory',         minWidth: 110 },
  { key: 'product_barcode',     label: 'Product Barcode',     minWidth: 110 },
  { key: 'product_status',      label: 'Product Status',      minWidth: 90 },
  { key: 'barcode_status',      label: 'Barcode Status',      minWidth: 90 },
  { key: 'product_type',        label: 'Product Type',        minWidth: 100 },
  { key: 'supplier',            label: 'Supplier',            minWidth: 110 }
]

const EMPTY_FILTERS = { category: '', subcategory: '', product_type: '', supplier: '', product_status: '' }

function ProductMasterReport() {
  const [draftQ, setDraftQ] = useState('')
  const [q, setQ]           = useState('')
  const [page, setPage]     = useState(1)
  const [filters, setFilters] = useState(EMPTY_FILTERS)
  const [options, setOptions] = useState(null)
  const [data, setData]     = useState({ rows: [], total: 0, pages: 1, limit: 100 })
  const [loading, setLoading] = useState(true)
  const [error, setError]   = useState('')

  // Dropdown option lists — loaded once.
  useEffect(() => { getProductMasterFilters().then(setOptions).catch(() => setOptions({})) }, [])

  const filterKey = JSON.stringify(filters)
  useEffect(() => {
    let alive = true
    setLoading(true); setError('')
    getProductMaster({ q, page, filters })
      .then(d => { if (alive) setData(d) })
      .catch(e => { if (alive) { setError(e.message); setData({ rows: [], total: 0, pages: 1, limit: 100 }) } })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, page, filterKey])

  const runSearch    = () => { setQ(draftQ.trim()); setPage(1) }
  const clearSearch  = () => { setDraftQ(''); setQ(''); setPage(1) }
  const setFilter    = (k, v) => { setFilters(f => ({ ...f, [k]: v })); setPage(1) }
  const clearFilters = () => { setFilters(EMPTY_FILTERS); setPage(1) }
  const anyFilter    = Object.values(filters).some(Boolean)

  const { rows, total, pages, limit } = data
  const fromRow = total === 0 ? 0 : (page - 1) * limit + 1
  const toRow   = Math.min(page * limit, total)

  return (
    <div className="card">
      <div className="card-body">
        <div className="flex-row" style={{ gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
          <input
            type="text"
            value={draftQ}
            onChange={e => setDraftQ(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && runSearch()}
            placeholder="Search by description, or exact barcode / product code…"
            style={{ flex: 1, minWidth: 240 }}
          />
          <button className="btn btn-sm btn-primary" onClick={runSearch} disabled={loading}>
            {loading ? <span className="spinner" /> : 'Search'}
          </button>
          {q && <button className="btn btn-sm btn-outline" onClick={clearSearch} disabled={loading}>✕ Clear</button>}
        </div>

        {options && (
          <div className="flex-row" style={{ gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
            <FilterSelect label="Category"       value={filters.category}       opts={options.categories}       onChange={v => setFilter('category', v)} />
            <FilterSelect label="Subcategory"    value={filters.subcategory}    opts={options.subcategories}    onChange={v => setFilter('subcategory', v)} />
            <FilterSelect label="Product Type"   value={filters.product_type}   opts={options.product_types}    onChange={v => setFilter('product_type', v)} />
            <FilterSelect label="Supplier"       value={filters.supplier}       opts={options.suppliers}        onChange={v => setFilter('supplier', v)} />
            <FilterSelect label="Product Status" value={filters.product_status} opts={options.product_statuses} onChange={v => setFilter('product_status', v)} />
            {anyFilter && <button className="btn btn-sm btn-outline" onClick={clearFilters} disabled={loading}>✕ Clear filters</button>}
          </div>
        )}

        {error && <div className="login-error" style={{ marginBottom: 8 }}>{error}</div>}

        <p className="note" style={{ fontSize: 12, marginTop: 0 }}>
          {total > 0
            ? `Showing ${fromRow.toLocaleString('en-IE')}–${toRow.toLocaleString('en-IE')} of ${total.toLocaleString('en-IE')}${q ? ` for “${q}”` : ''}`
            : (loading ? 'Loading…' : (q ? `No products match “${q}”.` : 'No products.'))}
        </p>

        {!!rows.length && (
          <div className="table-wrap table-wrap--tall">
            <table>
              <thead><tr>{PM_COLUMNS.map(c => <th key={c.key} style={c.minWidth ? { minWidth: c.minWidth } : undefined}>{c.label}</th>)}</tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    {PM_COLUMNS.map(c => (
                      <td key={c.key} style={c.minWidth ? { whiteSpace: 'nowrap' } : undefined}>
                        {c.get ? c.get(r) : (r[c.key] ?? '')}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {pages > 1 && <Pager page={page} pages={pages} disabled={loading} onGo={setPage} />}
      </div>
    </div>
  )
}

// One dropdown filter. Empty value = "All".
function FilterSelect({ label, value, opts, onChange }) {
  return (
    <select value={value} onChange={e => onChange(e.target.value)} style={{ fontSize: 13, minWidth: 130, maxWidth: 220 }}>
      <option value="">{label}: All</option>
      {(opts || []).map(o => <option key={o} value={o}>{o}</option>)}
    </select>
  )
}

// Compact pager: First/Prev, a window of page numbers around the current page,
// Next/Last, plus a "go to page" box — so any of the pages can be opened.
function Pager({ page, pages, onGo, disabled }) {
  const [jump, setJump] = useState('')
  const go = (p) => { if (p >= 1 && p <= pages && p !== page) onGo(p) }

  const win = []
  const add = n => { if (n >= 1 && n <= pages && !win.includes(n)) win.push(n) }
  add(1); add(2)
  for (let p = page - 2; p <= page + 2; p++) add(p)
  add(pages - 1); add(pages)
  win.sort((a, b) => a - b)

  const items = []
  let prev = 0
  for (const n of win) {
    if (n - prev > 1) items.push(<span key={'e' + n} style={{ padding: '0 2px', color: 'var(--text-muted)' }}>…</span>)
    items.push(
      <button key={n} className={`btn btn-sm ${n === page ? 'btn-primary' : 'btn-outline'}`} onClick={() => go(n)} disabled={disabled}>{n}</button>
    )
    prev = n
  }

  const doJump = () => {
    const n = parseInt(jump, 10)
    if (n >= 1 && n <= pages) { onGo(n); setJump('') }
  }

  return (
    <div className="flex-row" style={{ gap: 6, marginTop: 14, flexWrap: 'wrap', alignItems: 'center' }}>
      <button className="btn btn-sm btn-outline" onClick={() => go(page - 1)} disabled={disabled || page <= 1}>‹ Prev</button>
      {items}
      <button className="btn btn-sm btn-outline" onClick={() => go(page + 1)} disabled={disabled || page >= pages}>Next ›</button>
      <span style={{ fontSize: 12, color: 'var(--text-muted)', marginLeft: 6 }}>Page {page} of {pages}</span>
      <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center', marginLeft: 6 }}>
        <input type="number" min="1" max={pages} value={jump}
          onChange={e => setJump(e.target.value)}
          onKeyDown={e => e.key === 'Enter' && doJump()}
          placeholder="Go to" style={{ width: 72, fontSize: 13, minHeight: 32, padding: '4px 8px' }} />
        <button className="btn btn-sm btn-outline" onClick={doJump} disabled={disabled}>Go</button>
      </span>
    </div>
  )
}

// Authenticated fetch for report downloads. Handles 401 the same way api.js
// does — clears the session and reloads so the user lands on the login screen
// instead of seeing a confusing "Server returned 401" error message.
async function authedFetch(url) {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${getToken()}` } })
  if (res.status === 401) {
    clearToken()
    sessionStorage.removeItem('hs_session')
    localStorage.removeItem('hs_session')
    window.location.reload()
    throw new Error('Session expired — please sign in again.')
  }
  if (!res.ok) {
    // Show the server's own reason (it sends {error: "..."}), not just the code,
    // so a failed download can be diagnosed from what the user sees.
    let why = ''
    try { const b = await res.clone().json(); why = b?.error || '' } catch { /* not JSON */ }
    const which = url.includes('/reports/archive') ? ' (older records)' : url.includes('/reports/task-records') ? ' (recent records)' : ''
    throw new Error(`Server returned ${res.status}${which}${why ? `: ${why}` : ''}`)
  }
  return res
}

// ── Promotions ────────────────────────────────────────────────────────────────
// Offers running today (promotions table, synced daily at 06:30) joined to the
// product master. Small (about 2-3k rows), so it loads once and filters here.
const PR_KEYS    = ['promo_id','promo_name','offer_type','offer_qty','offer_price','start_date','end_date','product_id','description','selling_price','category','subcategory','supplier']
const PR_HEADERS = ['Promo ID','Offer Name','Offer Type','Offer Qty','Offer Price','Start','End','Product ID','Description','Selling Price','Category','Subcategory','Supplier']
const PR_MAX_SHOWN = 1000
// Business names for the file's Offer Type 1 values (screen, filter and Excel).
const PR_TYPE_LABEL = { 'Amount': 'Multibuy', 'Combo Offer @Amount': 'Mix & Match' }
const PR_EMPTY_FILTERS = { promo_name: [], offer_type: [], category: [], supplier: [] }
const prMoney = v => v != null && v !== '' ? `€${Number(v).toFixed(2)}` : ''
const prDate  = v => { if (!v) return ''; const [y, m, d] = String(v).split('-'); return `${d}/${m}/${y.slice(2)}` }

function PromotionsReport() {
  const toast = useToast()
  const [rows, setRows]       = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError]     = useState('')
  const [downloading, setDownloading] = useState(false)
  const [filters, setFilters] = useState(PR_EMPTY_FILTERS)
  const [draftQ, setDraftQ]   = useState('')
  // Blank = no limit. From checks the Start date (on/after), To the End date (on/before).
  const [from, setFrom]       = useState('')
  const [to, setTo]           = useState('')

  const load = () => {
    setLoading(true); setError('')
    getPromotionsReport()
      .then(d => setRows((Array.isArray(d?.rows) ? d.rows : [])
        .map(r => ({ ...r, offer_type: PR_TYPE_LABEL[r.offer_type] || r.offer_type }))))
      .catch(e => { setError(e.message); setRows([]) })
      .finally(() => setLoading(false))
  }
  useEffect(load, [])

  const options = useMemo(() => {
    const uniq = key => [...new Set(rows.map(r => r[key]).filter(Boolean))].sort()
    return { promo_name: uniq('promo_name'), offer_type: uniq('offer_type'), category: uniq('category'), supplier: uniq('supplier') }
  }, [rows])

  const q = draftQ.trim().toLowerCase()
  const filtered = useMemo(() => rows.filter(r =>
    Object.keys(PR_EMPTY_FILTERS).every(k => !filters[k].length || filters[k].includes(r[k])) &&
    (!from || String(r.start_date || '') >= from) &&
    (!to   || (r.end_date && String(r.end_date) <= to)) &&
    (!q || [r.promo_id, r.promo_name, r.product_id, r.description].some(v => String(v || '').toLowerCase().includes(q)))
  ), [rows, filters, q, from, to])

  const setFilter    = (k, v) => setFilters(f => ({ ...f, [k]: v }))
  const anyFilter    = Object.values(filters).some(a => a.length) || !!q || !!from || !!to
  const clearFilters = () => { setFilters(PR_EMPTY_FILTERS); setDraftQ(''); setFrom(''); setTo('') }

  const distinctPromos = useMemo(() => new Set(filtered.map(r => r.promo_id)).size, [filtered])
  const shown = filtered.slice(0, PR_MAX_SHOWN)

  const exportExcel = async () => {
    if (!filtered.length) { toast.error('Nothing to export.'); return }
    setDownloading(true)
    try {
      await downloadExcel(`Promotions - ${new Date().toISOString().slice(0, 10)}.xlsx`, filtered, PR_KEYS, PR_HEADERS)
    } catch (e) { toast.error(e.message) } finally { setDownloading(false) }
  }

  const ms = (key, label, ph) => (
    <div className="filter-field filter-field--wide"><label>{label}</label>
      <MultiSelectDropdown value={filters[key]} onChange={v => setFilter(key, v)}
        options={options[key].map(x => ({ id: x, label: x }))} placeholder={ph} />
    </div>
  )

  return (
    <div className="card">
      <div className="card-body report-filter-card">
        <div className="filter-row">
          <div className="filter-field filter-field--wide"><label>Search</label>
            <input type="text" value={draftQ} onChange={e => setDraftQ(e.target.value)}
              placeholder="Offer, promo ID, product ID or description" /></div>
          <div className="filter-field"><label title="Offer Start date on or after">From (start)</label>
            <input type="date" value={from} onChange={e => setFrom(e.target.value)} /></div>
          <div className="filter-field"><label title="Offer End date on or before">To (end)</label>
            <input type="date" value={to} onChange={e => setTo(e.target.value)} /></div>
          {ms('offer_type', 'Offer Type', 'All types')}
          {ms('category',   'Category',   'All categories')}
          {ms('supplier',   'Supplier',   'All suppliers')}
          {ms('promo_name', 'Offer Name', 'All offers')}
          <div className="filter-actions">
            <button className="btn btn-sm btn-outline" onClick={load} disabled={loading}>
              {loading ? <><span className="spinner spinner-dark" /> Loading…</> : '↻ Refresh'}
            </button>
            <button className="btn btn-sm btn-outline" onClick={exportExcel} disabled={downloading || !filtered.length}>
              {downloading ? <><span className="spinner spinner-dark" /> Preparing…</> : '↓ Excel'}
            </button>
          </div>
        </div>

        <div className="flex-row" style={{ gap: 8, marginBottom: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="note" style={{ fontSize: 12 }}>
            {loading ? 'Loading…'
              : `${filtered.length.toLocaleString('en-IE')} product${filtered.length !== 1 ? 's' : ''} · ${distinctPromos.toLocaleString('en-IE')} offer${distinctPromos !== 1 ? 's' : ''}`}
          </span>
          {anyFilter && <button className="btn btn-sm btn-outline" onClick={clearFilters}>✕ Clear filters</button>}
        </div>

        {error && <div className="login-error" style={{ marginBottom: 8 }}>{error}</div>}
        {!loading && !filtered.length && !error && <p className="note">No promotions{anyFilter ? ' match these filters' : ' running today'}.</p>}

        {!!shown.length && (
          <>
            <div className="table-wrap table-wrap--tall">
              <table>
                <thead><tr>{PR_HEADERS.map(h => <th key={h} style={{ whiteSpace: 'nowrap' }}>{h}</th>)}</tr></thead>
                <tbody>
                  {shown.map((r, i) => (
                    <tr key={i}>
                      <td className="td-code">{r.promo_id}</td>
                      <td style={{ minWidth: 180 }}>{r.promo_name}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{r.offer_type}</td>
                      <td>{r.offer_qty ?? ''}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{prMoney(r.offer_price)}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{prDate(r.start_date)}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{prDate(r.end_date)}</td>
                      <td className="td-code" style={{ whiteSpace: 'nowrap' }}>{r.product_id}</td>
                      <td style={{ minWidth: 180 }}>{r.description || <span className="td-muted">No name in Item Master</span>}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{prMoney(r.selling_price)}</td>
                      <td>{r.category}</td>
                      <td>{r.subcategory}</td>
                      <td>{r.supplier}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {filtered.length > shown.length && (
              <p className="note" style={{ fontSize: 12, marginTop: 8 }}>
                Showing the first {PR_MAX_SHOWN.toLocaleString('en-IE')} of {filtered.length.toLocaleString('en-IE')} rows — use <strong>↓ Excel</strong> for the full list.
              </p>
            )}
          </>
        )}
      </div>
    </div>
  )
}

// ── Dead Stock ────────────────────────────────────────────────────────────────
// Back office only. Department Check scans of supplier 510001 (B&M), limited to
// the 4 clearance/dropped product types and present in Item_Master, minus any
// product in (B&M Daily File − CN Code Master). One row per store per product;
// the last two columns (QTY in Store, Auth Reduced Price) are blank for stores
// to fill in. See report_bm_reductions() / GET /reports/bm-reductions.
const BM_KEYS    = ['store_code','product_id','description','category','status','retail_price','qty_in_store','auth_reduced_price']
const BM_HEADERS = ['Store Code','Product ID','Description','Category','Status','Retail Price','QTY in Store','Auth Reduced Price']
// minWidth per column, parallel to BM_HEADERS — a floor so short/blank columns
// don't stretch, never a cap (Description has none: it's free text and should
// absorb whatever's left).
const BM_MIN_WIDTHS = [100, 110, undefined, 110, 90, 100, 100, 140]
const BM_MAX_SHOWN = 1000   // the grid is a preview; Excel export carries everything
const BM_EMPTY_FILTERS = { store_code: [], category: [], status: [] }
const bmDate = d => { const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` }
const bmToday = () => bmDate(new Date())
const bmDefaultFrom = () => bmDate(new Date(Date.now() - 30 * 86400000))

function BMReductionsReport() {
  const toast = useToast()
  const [rows, setRows]       = useState([])
  const [loading, setLoading] = useState(false)
  const [hasRun, setHasRun]   = useState(false)
  const [error, setError]     = useState('')
  const [downloading, setDownloading] = useState(false)
  const [filters, setFilters] = useState(BM_EMPTY_FILTERS)
  const [from, setFrom]       = useState(bmDefaultFrom())
  const [to, setTo]           = useState(bmToday())

  // No auto-load — the report only runs when the user clicks Run Report.
  const runReport = () => {
    setLoading(true); setError(''); setHasRun(true)
    getBmReductions({ from: from ? `${from}T00:00:00` : '', to: to ? `${to}T23:59:59` : '' })
      .then(d => setRows(Array.isArray(d?.rows) ? d.rows : []))
      .catch(e => { setError(e.message); setRows([]) })
      .finally(() => setLoading(false))
  }

  // Multi-select dropdown options — distinct values present in the loaded result.
  const options = useMemo(() => {
    const uniq = key => [...new Set(rows.map(r => r[key]).filter(Boolean))].sort()
    return { store_code: uniq('store_code'), category: uniq('category'), status: uniq('status') }
  }, [rows])

  const filtered = useMemo(() => rows.filter(r =>
    (!filters.store_code.length || filters.store_code.includes(r.store_code)) &&
    (!filters.category.length   || filters.category.includes(r.category)) &&
    (!filters.status.length     || filters.status.includes(r.status))
  ), [rows, filters])

  const setFilter    = (k, v) => setFilters(f => ({ ...f, [k]: v }))
  const clearFilters = () => setFilters(BM_EMPTY_FILTERS)
  const anyFilter    = Object.values(filters).some(a => a.length)

  const distinctProducts = useMemo(() => new Set(filtered.map(r => r.product_id)).size, [filtered])
  const shown = filtered.slice(0, BM_MAX_SHOWN)

  const exportExcel = async () => {
    if (!filtered.length) { toast.error('Nothing to export.'); return }
    setDownloading(true)
    try {
      const stamp = new Date().toISOString().slice(0, 10)
      await downloadExcel(`Dead Stock - ${stamp}.xlsx`, filtered, BM_KEYS, BM_HEADERS)
    } catch (e) { toast.error(e.message) } finally { setDownloading(false) }
  }

  return (
    <div className="card">
      <div className="card-body report-filter-card">
        <div className="filter-row">
          <div className="filter-field"><label>From</label>
            <input type="date" value={from} onChange={e => setFrom(e.target.value)} /></div>
          <div className="filter-field"><label>To</label>
            <input type="date" value={to} onChange={e => setTo(e.target.value)} /></div>

          <div className="filter-field filter-field--wide"><label>Store</label>
            <MultiSelectDropdown value={filters.store_code} onChange={v => setFilter('store_code', v)}
              options={options.store_code.map(x => ({ id: x, label: x }))} placeholder="All stores" />
          </div>
          <div className="filter-field filter-field--wide"><label>Category</label>
            <MultiSelectDropdown value={filters.category} onChange={v => setFilter('category', v)}
              options={options.category.map(x => ({ id: x, label: x }))} placeholder="All categories" />
          </div>
          <div className="filter-field filter-field--wide"><label>Product Status</label>
            <MultiSelectDropdown value={filters.status} onChange={v => setFilter('status', v)}
              options={options.status.map(x => ({ id: x, label: x }))} placeholder="All statuses" />
          </div>

          <div className="filter-actions">
            <button className="btn btn-sm btn-primary" onClick={runReport} disabled={loading}>
              {loading ? <><span className="spinner" /> Loading…</> : '▶ Run Report'}
            </button>
            <button className="btn btn-sm btn-outline" onClick={exportExcel} disabled={downloading || !filtered.length}>
              {downloading ? <><span className="spinner spinner-dark" /> Preparing…</> : '↓ Excel'}
            </button>
          </div>
        </div>

        <div className="flex-row" style={{ gap: 8, marginBottom: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <span className="note" style={{ fontSize: 12 }}>
            {!hasRun ? 'Set a date range and click Run Report.'
              : loading ? 'Loading…'
              : `${filtered.length.toLocaleString('en-IE')} row${filtered.length !== 1 ? 's' : ''} · ${distinctProducts.toLocaleString('en-IE')} distinct product${distinctProducts !== 1 ? 's' : ''}`}
          </span>
          {anyFilter && <button className="btn btn-sm btn-outline" onClick={clearFilters}>✕ Clear filters</button>}
        </div>

        <p className="note" style={{ fontSize: 12, marginTop: 0 }}>
          Dead stock — B&amp;M (supplier 510001) one-off / clearance products from Department Check, excluding items in the B&amp;M Daily File that are not in the CN Code Master. Fill in <strong>QTY in Store</strong> and <strong>Auth Reduced Price</strong> per store.
        </p>

        {error && <div className="login-error" style={{ marginBottom: 8 }}>{error}</div>}
        {hasRun && !loading && !filtered.length && !error && <p className="note">No products match{anyFilter ? ' these filters' : ' the criteria'}.</p>}

        {!!shown.length && (
          <>
            <div className="table-wrap table-wrap--tall">
              <table>
                <thead><tr>{BM_HEADERS.map((h, i) => <th key={h} style={{ whiteSpace: 'nowrap', minWidth: BM_MIN_WIDTHS[i] }}>{h}</th>)}</tr></thead>
                <tbody>
                  {shown.map((r, i) => (
                    <tr key={i}>
                      <td style={{ whiteSpace: 'nowrap' }}>{r.store_code}</td>
                      <td className="td-code" style={{ whiteSpace: 'nowrap' }}>{r.product_id}</td>
                      <td>{r.description}</td>
                      <td>{r.category}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{r.status}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{r.retail_price != null && r.retail_price !== '' ? Number(r.retail_price).toFixed(2) : ''}</td>
                      <td></td>
                      <td></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {filtered.length > shown.length && (
              <p className="note" style={{ fontSize: 12, marginTop: 8 }}>
                Showing the first {BM_MAX_SHOWN.toLocaleString('en-IE')} of {filtered.length.toLocaleString('en-IE')} rows — use <strong>↓ Excel</strong> for the full list.
              </p>
            )}
          </>
        )}
      </div>
    </div>
  )
}

function HQReports() {
  // appConfig carries the retention windows: the Archive dialog quotes them, and
  // the report uses the live window to decide by itself whether the D1 archive
  // needs reading for this date range.
  const { session, appConfig } = useStore()
  const toast = useToast()
  const isBO = session.mode === 'backoffice'

  const now      = new Date()
  const monthAgo = new Date(now.getTime() - 30 * 86400000)
  monthAgo.setHours(0, 0, 0, 0)

  const [from, setFrom]               = useState(toLocalInput(monthAgo))
  const [to, setTo]                   = useState(toLocalInput(now))
  // All three filters are now arrays of selected ids. Empty array == "all".
  const [storeIds, setStoreIds]       = useState(isBO ? [] : (session.storeId ? [session.storeId] : []))
  const [taskTypeIds, setTaskTypeIds] = useState([])
  // Back-office logins default to the "live" statuses only — Completed by HO and
  // Clear are hidden unless the user deliberately selects them. Store users keep
  // the default (everything except Clear) so they can see + clear HO-completed items.
  // Buying Manager, Admin and Store Support Administrator default to Pending only —
  // their workflow is reviewing the unactioned queue, so the other live statuses
  // just add noise they'd otherwise have to deselect each time.
  const PENDING_ONLY_ROLES = ['buying_manager', 'admin', 'support_admin']
  const defaultStatusIds = !isBO
    ? []
    : (PENDING_ONLY_ROLES.includes(session.role)
        ? ['pending']
        : ['pending', 'no_change_needed', 'store_completed'])
  const [statusIds, setStatusIds]     = useState(defaultStatusIds)
  // Archived is just a status. Back office picks it from the Status dropdown
  // like any other; a store gets the Current / Archived pair below, which sets
  // the same statusIds. There is deliberately no separate "include archived"
  // state any more -- it was a second source of truth for one question, and the
  // two could disagree (tick the box, then choose a status, and the box quietly
  // meant nothing).
  const showingArchived = statusIds.includes('cleared')
  // Alt-barcode snapshot status, captured when the product was scanned.
  const [itemStatusIds, setItemStatusIds]       = useState([])
  const [barcodeStatusIds, setBarcodeStatusIds] = useState([])
  const [stores, setStores]           = useState([])
  const [taskTypes, setTaskTypes]     = useState([])

  const [records, setRecords]         = useState([])
  const [total, setTotal]             = useState(0)
  const [hasMore, setHasMore]         = useState(false)
  // Archived records (older than the live window, read from the D1 archive)
  // for the same filters, listed read-only under the live ones. null = the
  // range does not reach the archive.
  const [archivedRecords, setArchivedRecords] = useState(null)
  const [archiveLoading, setArchiveLoading]   = useState(false)
  const PAGE_SIZE = 200
  const [storesById, setStoresById]   = useState({})
  const [selected, setSelected]       = useState(new Set())
  // Permanent-delete confirmation (J/K only). deleteTarget = { ids:[...] } or null.
  const [deleteTarget, setDeleteTarget] = useState(null)
  // Row whose full detail popup is open (null = closed).
  const [detailRecord, setDetailRecord] = useState(null)
  const [deleting, setDeleting]       = useState(false)
  // "Delete ALL matching J/K" (filter-based, batched) confirmation + progress.
  const isAdmin = isAdminRole(session)
  // "task_type|barcode_no" keys that occur more than once under the same task,
  // across all stores, within the current filter. Computed server-side because
  // the grid is paged -- a browser-side check would only see loaded rows.
  // key -> how many records share it. A Map, not a Set, so the row can say
  // "Duplicate x16" rather than just that it is one.
  const [dupKeys, setDupKeys] = useState(() => new Map())
  // Archive confirmation. archiveTarget = { ids:[...] } or null.
  const [archiveTarget, setArchiveTarget] = useState(null)
  const [matchDelete, setMatchDelete]   = useState(false)
  const [matchDeleting, setMatchDeleting] = useState(false)
  const [matchDeleted, setMatchDeleted] = useState(0)
  const [loading, setLoading]         = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [busy, setBusy]               = useState(false)
  const [error, setError]             = useState('')
  // Last "Send to Price Intelligence" result — kept on screen (not just a toast)
  // so the "Open in Price Intelligence" link and the list of products it could
  // not use stay readable.
  const [piResult, setPiResult]       = useState(null)
  const [piSending, setPiSending]     = useState(false)
  const [expandedMessages, setExpandedMessages] = useState(new Set())
  const toggleMessages = (id) => setExpandedMessages(prev => {
    const next = new Set(prev)
    next.has(id) ? next.delete(id) : next.add(id)
    return next
  })

  // Record assignment — any back-office colleague to any other. boUsers backs
  // the per-row "Assign to" picker; assignedToMeOnly is a quick filter that
  // bypasses the task-type/status/date filters above (an assignment is a
  // "look at this" flag, not a report the reviewer should have to go hunting
  // for under whatever filters happen to be selected).
  const [boUsers, setBoUsers] = useState([])
  const [assignedToMeOnly, setAssignedToMeOnly] = useState(false)
  const location = useLocation()
  useEffect(() => {
    if (isBO) getMessageRecipients().then(setBoUsers).catch(() => setBoUsers([]))
  }, [isBO])
  // Arriving from the nav "Assigned to you" badge — switch the toggle on and
  // run the report immediately instead of making the user find and click it.
  useEffect(() => {
    if (isBO && location.state?.assignedToMe) {
      setAssignedToMeOnly(true)
      runReport({ assignedToMeOnly: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    getTaskTypes().then(tt => {
      setTaskTypes(tt)
      // Back office defaults to all task types EXCEPT the operations checks —
      // Department Check (J), Price Check (K), Stock Count (H), Routine Expiry
      // Sweep (M) — the user can add those manually. A sweep logs one record
      // per product, so leaving M in the default selection floods this report.
      if (isBO) setTaskTypeIds(tt.map(t => t.code).filter(c => !['J', 'K', 'H', 'M', 'O'].includes(c)))
    }).catch(() => setTaskTypes([]))
    // Always load stores so the Store column can show names for all users (N12).
    // The store filter UI is only shown for back-office users below.
    getStores().then(rows => {
      setStores(rows)
      setStoresById(Object.fromEntries(rows.map(s => [s.id, s])))
    }).catch(e => { if (isBO) setError('Could not load stores: ' + e.message) })
  }, [isBO])

  // overrides lets a caller force "assigned to me" on for the very next fetch
  // without waiting for the setAssignedToMeOnly state update to land first —
  // needed when arriving via the nav badge, where the toggle and the fetch
  // have to agree on the very first render.
  const fetchPage = async (offset, overrides = {}) => {
    const wantMine = overrides.assignedToMeOnly ?? assignedToMeOnly
    // "Assigned to me" is a flag, not a report -- it deliberately ignores every
    // other filter above (task type, status, date range, product/barcode
    // status) so a record someone assigned you never goes missing just
    // because it falls outside whatever this screen happened to be filtered
    // to. Store scope still applies server-side either way.
    if (wantMine) {
      return await getTaskRecords({ limit: PAGE_SIZE, offset, filters: { assignedTo: 'me' } })
    }
    return await getTaskRecords({
      storeId:  storeIds.length    ? storeIds.join(',')    : undefined,
      taskType: taskTypeIds.length ? taskTypeIds.join(',') : undefined,
      status:   statusIds.length   ? statusIds.join(',')   : undefined,
      limit:    PAGE_SIZE,
      offset,
      // getTaskRecords only forwards recognised top-level keys; anything else
      // has to go through `filters` to reach the query string.
      filters:  {
        from, to,
        ...(itemStatusIds.length    ? { item_status:    itemStatusIds.join(',') }    : {}),
        ...(barcodeStatusIds.length ? { barcode_status: barcodeStatusIds.join(',') } : {})
      }
    })
  }

  // Does the chosen date range reach back into the archive? Same rule as the
  // Excel export (one day of slack around the overnight move).
  const reachesArchive = () => {
    const liveDays = appConfig?.retention?.live_days ?? 21
    return new Date(from).getTime() < Date.now() - (liveDays - 1) * 86400000
  }

  // Every archived record for the current filters, shaped like live records.
  const fetchArchivedRecords = async () => {
    const out = []
    let cursor = null
    for (let i = 0; i < 200; i++) {
      const ap = new URLSearchParams({ from, to, format: 'records' })
      if (storeIds.length)         ap.set('storeId',        storeIds.join(','))
      if (taskTypeIds.length)      ap.set('taskType',       taskTypeIds.join(','))
      if (statusIds.length)        ap.set('status',         statusIds.join(','))
      if (showingArchived)         ap.set('includeCleared', '1')
      if (itemStatusIds.length)    ap.set('item_status',    itemStatusIds.join(','))
      if (barcodeStatusIds.length) ap.set('barcode_status', barcodeStatusIds.join(','))
      if (cursor) {
        ap.set('after_created_at_ms', cursor.after_created_at_ms)
        ap.set('after_id',            cursor.after_id)
      }
      const res  = await authedFetch(`/api/reports/archive?${ap}`)
      const page = await res.json()
      if (!res.ok) throw new Error(page?.error || `Archive read failed (${res.status})`)
      out.push(...(page.rows || []))
      if (!page.cursor) break
      cursor = page.cursor
    }
    // Newest first, like the live grid.
    return out.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
  }

  const runReport = async (overrides = {}) => {
    setLoading(true); setError(''); setSelected(new Set())
    const wantMine = overrides.assignedToMeOnly ?? assignedToMeOnly
    setArchivedRecords(null)
    if (!wantMine && reachesArchive()) {
      setArchiveLoading(true)
      fetchArchivedRecords()
        .then(rows => setArchivedRecords(rows))
        .catch(e => { setArchivedRecords([]); toast.error('Could not read the archive: ' + e.message) })
        .finally(() => setArchiveLoading(false))
    }
    try {
      const data = await fetchPage(0, overrides)
      // Tolerate bare-array (legacy) and paginated ({records,total,has_more}).
      const rows  = Array.isArray(data) ? data           : (data?.records || [])
      const tot   = Array.isArray(data) ? rows.length    : (data?.total ?? rows.length)
      const more  = Array.isArray(data) ? false          : !!data?.has_more
      setRecords(rows); setTotal(tot); setHasMore(more)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  const loadMore = async () => {
    setLoading(true)
    try {
      const data = await fetchPage(records.length)
      const rows = Array.isArray(data) ? data : (data?.records || [])
      const tot  = Array.isArray(data) ? rows.length : (data?.total ?? rows.length + records.length)
      const more = Array.isArray(data) ? false : !!data?.has_more
      setRecords(prev => [...prev, ...rows]); setTotal(tot); setHasMore(more)
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  // Duplicate barcodes, resolved server-side.
  //
  // Runs off `records` rather than inside runReport so it covers "Load more"
  // too, and so a slow aggregate never delays the grid appearing. It asks only
  // about the barcodes currently on screen; the COUNT still runs over the whole
  // filtered set, so a row whose twin sits on an unloaded page is still flagged.
  //
  // The filters passed here must match fetchPage above -- the highlight is
  // meaningless if it is computed over a different set than the rows shown.
  useEffect(() => {
    // Derived through dupKey so the request and the highlight share one rule:
    // a record dupKey() will not key (no barcode, or an excluded task type such
    // as Department Check) is not asked about either.
    const barcodes = [...new Set(records.filter(r => dupKey(r)).map(r => r.barcode_no))]
    if (!barcodes.length) { setDupKeys(new Map()); return }
    let cancelled = false
    getDuplicateKeys({
      barcodes,
      from, to,
      task_type:      taskTypeIds.join(','),
      status:         statusIds.join(','),
      item_status:    itemStatusIds.join(','),
      barcode_status: barcodeStatusIds.join(','),
      includeCleared: showingArchived ? '1' : '0',
    }).then(counts => { if (!cancelled) setDupKeys(new Map(Object.entries(counts))) })
    // getDuplicateKeys never rejects -- it resolves to [] on failure, so a dead
    // aggregate leaves rows unhighlighted instead of breaking the report.
    return () => { cancelled = true }
  }, [records])

  const downloadXLSX = async () => {
    setDownloading(true); setError('')
    try {
      const baseParams = { from, to, format: 'json' }
      if (storeIds.length)    baseParams.storeId   = storeIds.join(',')
      if (taskTypeIds.length) baseParams.task_type = taskTypeIds.join(',')
      if (statusIds.length)   baseParams.status    = statusIds.join(',')
      if (showingArchived) baseParams.includeCleared = '1'
      if (itemStatusIds.length)    baseParams.item_status    = itemStatusIds.join(',')
      if (barcodeStatusIds.length) baseParams.barcode_status = barcodeStatusIds.join(',')

      // The server used to assemble the whole export inside one long-lived
      // streamed response. On a large export (200k+ rows, 20-40+ internal
      // Supabase round trips) that request ran long enough for Cloudflare
      // to kill the Worker mid-stream -- outside any server-side try/catch,
      // so it just came back as truncated, unparseable JSON. Driving the
      // pagination from here instead means every request is one short page,
      // so no single request can run long enough to hit that ceiling.
      //
      // Firing ~25-30 requests back-to-back with no pacing looks like a
      // burst to rate-limiting, and hit a 503 on this project (already under
      // heavy load today). Space page requests out and retry a single failed
      // page a couple of times before giving up on the whole export.
      const sleep = ms => new Promise(res => setTimeout(res, ms))
      const fetchPage = async (params) => {
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const res = await authedFetch(`/api/reports/task-records?${params}`)
            return await res.json()
          } catch (e) {
            if (attempt === 2) throw e
            await sleep(800 * (attempt + 1))
          }
        }
      }
      let cols = null, headers = null
      let rows = []
      let cursor = null
      for (let i = 0; i < 1000; i++) {
        const params = new URLSearchParams(baseParams)
        if (cursor) {
          params.set('after_created_at', cursor.created_at)
          params.set('after_id',         cursor.id)
        }
        if (i > 0) await sleep(150)
        const page = await fetchPage(params)
        cols    = cols    || page.cols
        headers = headers || page.headers
        rows.push(...page.rows)
        if (!page.next_cursor) break
        cursor = page.next_cursor
      }

      // Archived Department Check rows, only when the box is ticked.
      //
      // Fetched from a SEPARATE endpoint rather than merged server-side: the
      // live export formats its rows inside Postgres to stay under the Worker
      // CPU budget, and folding a second source into that would undo it. The
      // join is trivial here because the two are disjoint by date -- the archive
      // begins exactly where Supabase retention ends -- so archived rows simply
      // go in front of the live ones rather than being interleaved.
      //
      // Read AUTOMATICALLY whenever the requested range reaches back past the
      // live window -- there is nothing for the user to tick. Anything newer
      // than the cutoff cannot be in D1 yet, so a report on the last fortnight
      // never pays for an archive query. The live window comes from
      // /app-config so this stays correct when the setting changes.
      //
      // One day of slack: the archiver and the purge run overnight, so a record
      // exactly on the boundary may be in either store for a few hours.
      const liveDays   = appConfig?.retention?.live_days ?? 21
      const liveCutoff = Date.now() - (liveDays - 1) * 86400000
      const archiveWanted = new Date(from).getTime() < liveCutoff
      if (archiveWanted) {
        const archived = []
        let aCursor = null
        for (let i = 0; i < 500; i++) {
          const ap = new URLSearchParams({ from, to })
          if (storeIds.length)    ap.set('storeId',  storeIds.join(','))
          // Same filters the live query uses, or an archived row would show up
          // in a report whose status filter excludes it purely because of where
          // it is stored.
          if (taskTypeIds.length) ap.set('taskType', taskTypeIds.join(','))
          if (statusIds.length)   ap.set('status',   statusIds.join(','))
          if (itemStatusIds.length)    ap.set('item_status',    itemStatusIds.join(','))
          if (barcodeStatusIds.length) ap.set('barcode_status', barcodeStatusIds.join(','))
          if (showingArchived)         ap.set('includeCleared', '1')
          // No status selected means the same here as it does live: everything
          // except archived. The server applies that default itself.
          if (aCursor) {
            ap.set('after_created_at_ms', aCursor.after_created_at_ms)
            ap.set('after_id',            aCursor.after_id)
          }
          if (i > 0) await sleep(150)
          const res  = await authedFetch(`/api/reports/archive?${ap}`)
          const page = await res.json()
          if (!res.ok) throw new Error(page?.error || `Archive read failed (${res.status})`)
          archived.push(...(page.rows || []))
          if (!page.cursor) break
          aCursor = page.cursor
        }
        // NOT rows.unshift(...archived): spreading an array as arguments is
        // bounded by the engine's argument limit, and this list grows with
        // retention -- it overflows the call stack rather than merely being
        // slow. concat builds a new array with no per-element argument.
        rows = archived.concat(rows)
      }

      const n = new Date()
      const p = x => String(x).padStart(2, '0')
      const stamp = `${p(n.getDate())}${p(n.getMonth() + 1)}${n.getFullYear()}${p(n.getHours())}${p(n.getMinutes())}${p(n.getSeconds())}`
      await downloadExcel(
        `Task Reports - ${stamp}.xlsx`, rows, cols, headers,
        new Set(['photo_product_url', 'photo_barcode_url'])
      )
    } catch (e) {
      setError(e.message)
    } finally {
      setDownloading(false)
    }
  }

  // Selection.
  //  · Back office: select pending records to review.
  //  · Store users: select records they're allowed to ARCHIVE — their own floor
  //    types still pending, plus anything HO has reviewed, plus their own
  //    store_completed records. That last group is new: it used to be covered by
  //    Delete, which stores no longer have. Kept in step with STORE_ARCHIVABLE
  //    in lib/taskTypes.js and with the backend bulk-clear filter.
  const pendingIds = useMemo(() => records.filter(r => r.status === 'pending').map(r => r.id), [records])
  const storeClearableIds = useMemo(() => records.filter(r =>
    r.status === 'completed' || r.status === 'no_change_needed' ||
    r.status === 'store_completed' ||
    (STORE_ARCHIVABLE.has(r.task_type) && r.status === 'pending')
  ).map(r => r.id), [records])

  const allIds = useMemo(() => records.map(r => r.id), [records])
  // Admins may tick any row, since Delete applies to every status; the review
  // buttons then act only on the pending rows within the selection.
  const selectableIds  = isBO && isAdmin ? allIds : isBO ? pendingIds : storeClearableIds
  const selectableSet  = useMemo(() => new Set(selectableIds), [selectableIds])
  const showCheckCol   = isBO || storeClearableIds.length > 0
  const allSelectableSelected = selectableIds.length > 0 && selectableIds.every(id => selected.has(id))
  const pendingSet = useMemo(() => new Set(pendingIds), [pendingIds])
  const selectedPendingCount = [...selected].filter(id => pendingSet.has(id)).length


  // Records assigned to the signed-in user float to the top of whatever page
  // is currently loaded, ahead of everything else — that's the whole point of
  // assigning something to a colleague, rather than it sitting wherever
  // created_at happened to put it. Stable otherwise: each partition keeps the
  // server's own order.
  // A record is shown once even if, for a moment, it exists in both places.
  const liveIdSet = useMemo(() => new Set(records.map(r => r.id)), [records])

  const displayRecords = useMemo(() => {
    if (!session.userId) return records
    const mine = [], rest = []
    for (const r of records) (r.assigned_to === session.userId ? mine : rest).push(r)
    return mine.length ? [...mine, ...rest] : records
  }, [records, session.userId])

  // Prev/Next inside the Details popup slide through the currently-loaded
  // page of records — not a separate fetch. Naturally disables at either end
  // of what's loaded; a "Load more" fetch doesn't retroactively extend it
  // until the popup is reopened, which is fine — this is for browsing what's
  // already on screen, not paging through the full report from inside there.
  const detailIndex = detailRecord ? displayRecords.findIndex(r => r.id === detailRecord.id) : -1

  const confirmDelete = async () => {
    const ids = deleteTarget?.ids || []
    if (!ids.length) { setDeleteTarget(null); return }
    setDeleting(true)
    try {
      // Small batches keep each request well under the Workers 50-subrequest
      // cap, which every photo delete counts towards.
      let deleted = 0
      for (let i = 0; i < ids.length; i += 15) {
        const res = await bulkDeleteTaskRecords(ids.slice(i, i + 15))
        deleted += res?.deleted || 0
      }
      if (deleted === ids.length) {
        const idSet = new Set(ids)
        setRecords(rs => rs.filter(r => !idSet.has(r.id)))
        setTotal(t => Math.max(0, t - ids.length))
        setSelected(prev => { const n = new Set(prev); ids.forEach(i => n.delete(i)); return n })
        toast.success(`${deleted} record${deleted === 1 ? '' : 's'} permanently deleted.`)
      } else {
        toast.error(`Deleted ${deleted} of ${ids.length}. The others could not be deleted — the list has been refreshed.`)
        runReport()
      }
    } catch (e) {
      setError(e.message); toast.error(`Delete failed — ${e.message}`)
      runReport()   // earlier batches may already have gone
    } finally {
      setDeleting(false)
      setDeleteTarget(null)
    }
  }

  // Delete EVERY J/K record matching the current report filters, batch by batch
  // (server-side), until the server reports it's done. This is what deletes all
  // pages, not just the loaded rows.
  const runDeleteAllMatching = async () => {
    setMatchDeleting(true); setMatchDeleted(0)
    let totalDeleted = 0
    try {
      for (let i = 0; i < 5000; i++) {           // hard cap as a runaway guard
        const { deleted, done } = await deleteJkMatching({
          from, to,
          storeId:  storeIds.length    ? storeIds.join(',')    : undefined,
          status:   statusIds.length   ? statusIds.join(',')   : undefined,
          taskType: taskTypeIds.length ? taskTypeIds.join(',') : undefined
        })
        totalDeleted += deleted
        setMatchDeleted(totalDeleted)
        if (done) break
      }
      toast.success(`Permanently deleted ${totalDeleted.toLocaleString('en-IE')} J/K record${totalDeleted === 1 ? '' : 's'}.`)
      setMatchDelete(false)
      runReport()   // refresh the now-smaller result set
    } catch (e) {
      setError(e.message); toast.error(`Delete failed — ${e.message}`)
    } finally {
      setMatchDeleting(false)
    }
  }

  const toggleAllSelectable = () => {
    if (allSelectableSelected) setSelected(new Set())
    else setSelected(new Set(selectableIds))
  }

  const toggleOne = (id) => {
    const next = new Set(selected)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setSelected(next)
  }

  // Apply a status change locally and remember how to undo it.
  // Returns a snapshot of the previous record state for the affected ids
  // so the caller can revert on server failure.
  const applyOptimisticReview = (ids, status) => {
    const idSet = new Set(ids)
    const now   = new Date().toISOString()
    const prev  = records.map(r => idSet.has(r.id) ? { id: r.id, status: r.status, reviewed_at: r.reviewed_at } : null).filter(Boolean)
    setRecords(rs => rs.map(r => idSet.has(r.id)
      ? { ...r, status, reviewed_at: now, ...(status === 'completed' ? { completed_at: now } : {}) }
      : r
    ))
    return prev
  }

  const revertOptimistic = (snapshot) => {
    if (!snapshot?.length) return
    const map = new Map(snapshot.map(s => [s.id, s]))
    setRecords(rs => rs.map(r => map.has(r.id) ? { ...r, ...map.get(r.id) } : r))
  }

  const bulkReview = async (status) => {
    const ids = [...selected].filter(id => pendingSet.has(id))
    if (!ids.length) return
    const n   = ids.length
    const label = status === 'completed' ? 'completed' : 'marked “no change needed”'

    // Update the table instantly, clear selection, show feedback.
    const snapshot = applyOptimisticReview(ids, status)
    setSelected(new Set())
    toast.success(`${n} record${n === 1 ? '' : 's'} ${label}. Use 💬 to send a message to the store.`)

    // Then sync to server in the background.
    setBusy(true); setError('')
    try {
      await bulkReviewTaskRecords({ ids, status })
    } catch (e) {
      revertOptimistic(snapshot)
      setError(e.message); toast.error(`Reverted — ${e.message}`)
    } finally {
      setBusy(false)
    }
  }

  const reviewOne = async (id, status) => {
    const snapshot = applyOptimisticReview([id], status)
    toast.success(status === 'completed' ? 'Marked complete.' : 'Marked “no change needed”.')

    setBusy(true); setError('')
    try {
      await updateTaskRecord(id, {
        status,
        ...(status === 'completed' ? { completed_at: new Date().toISOString() } : {})
      })
    } catch (e) {
      revertOptimistic(snapshot)
      setError(e.message); toast.error(`Reverted — ${e.message}`)
    } finally {
      setBusy(false)
    }
  }

  // ARCHIVE, single or bulk, always behind the same confirmation so the
  // retention promise is worded identically however it was reached. Archived
  // records drop out of the default report view, so they are removed
  // optimistically; on failure the report re-runs and restores the true state.
  const runArchive = async () => {
    const ids = (archiveTarget?.ids || []).filter(Boolean)
    setArchiveTarget(null)
    if (!ids.length) return
    const n = ids.length

    setRecords(rs => rs.filter(r => !ids.includes(r.id)))
    setTotal(t => Math.max(0, t - n))
    setSelected(new Set())
    toast.success(`${n} record${n === 1 ? '' : 's'} archived.`)

    setBusy(true); setError('')
    try {
      await bulkClearTaskRecords(ids)
    } catch (e) {
      setError(e.message); toast.error(`Reverted — ${e.message}`)
      runReport()
    } finally {
      setBusy(false)
    }
  }

  // Undo a record's current status back to Pending. Updated in place (not
  // removed) since Pending is a normal, visible state — unlike clearOne,
  // there's no view this always needs to drop out of. Server is the real
  // gate (admin always; anyone else only their own prior action) — on a 403
  // the row snaps back via runReport() rather than trusting the optimistic
  // update.
  const reverseOne = async (id) => {
    const prev = records.find(r => r.id === id)
    setRecords(rs => rs.map(r => r.id === id
      ? { ...r, status: 'pending', reviewed_at: null, completed_at: null, store_completed_at: null, cleared_at: null, marked_for_deletion: false }
      : r))
    setBusy(true); setError('')
    try {
      await reverseTaskRecordStatus(id)
      toast.success('Reversed to Pending.')
    } catch (e) {
      if (prev) setRecords(rs => rs.map(r => r.id === id ? prev : r))
      setError(e.message); toast.error(e.message)
    } finally {
      setBusy(false)
    }
  }

  // Assign/unassign a record to a colleague. userId '' from the <select>
  // means "Unassign". Optimistic like the other row actions here; a failure
  // snaps the row back to what it was.
  const handleAssign = async (id, userId) => {
    const prev = records.find(r => r.id === id)
    try {
      if (userId) {
        const target = boUsers.find(u => u.id === userId)
        setRecords(rs => rs.map(r => r.id === id
          ? { ...r, assigned_to: userId, assigned_to_name: target?.display_name || '', assigned_by_name: session.displayName, assigned_at: new Date().toISOString() }
          : r))
        await assignTaskRecord(id, userId)
        toast.success(`Assigned to ${target?.display_name || 'colleague'}.`)
      } else {
        setRecords(rs => rs.map(r => r.id === id
          ? { ...r, assigned_to: null, assigned_to_name: null, assigned_by_name: null, assigned_at: null }
          : r))
        await unassignTaskRecord(id)
      }
      // Nav's "Assigned to you" badge polls every 5 minutes; this lets it
      // catch up immediately when the change happened right here (assigning
      // to/unassigning from yourself).
      window.dispatchEvent(new Event('hs:assignment-changed'))
    } catch (e) {
      if (prev) setRecords(rs => rs.map(r => r.id === id ? prev : r))
      toast.error(e.message || 'Could not update assignment.')
    }
  }

  // Copy the selected records to the Pricing page (back office only).
  // Snapshot copies — the originals stay exactly as they are here.
  const sendSelectedToPricing = async () => {
    if (!selected.size) return
    setBusy(true); setError('')
    try {
      const res = await sendToPricing([...selected])
      const bits = [`${res.added} sent to Pricing`]
      if (res.skipped) bits.push(`${res.skipped} already there`)
      toast.success(bits.join(' · '))
      setSelected(new Set())
    } catch (e) {
      setError(e.message); toast.error(e.message)
    } finally {
      setBusy(false)
    }
  }

  // Send the selected records' PRODUCT CODES to the Price Intelligence app's
  // Pricing. Only the item code is sent, and only after it's checked against our
  // Item Master; codes not in the master are skipped and reported.
  const sendSelectedToPriceIntelligence = async () => {
    if (!selected.size || piSending) return
    setBusy(true); setPiSending(true); setError(''); setPiResult(null)
    try {
      const res = await sendToPriceIntelligence([...selected])
      setPiResult(res)
      const msg = `${res.added} product${res.added === 1 ? '' : 's'} sent to Price Intelligence`
        + (res.already ? ` · ${res.already} were already there` : '')
      if (res.added || res.already) toast.success(msg)
      else toast.info('Nothing was sent — see the list below.')
      setSelected(new Set())
    } catch (e) {
      // Keep the selection so the person can try again.
      setError(e.message); toast.error(e.message)
    } finally {
      setBusy(false); setPiSending(false)
    }
  }

  return (
    <div>
      <div className="card">
        <div className="card-body report-filter-card">
          <div className="filter-row">
            <div className="filter-field"><label>From</label>
              <input type="datetime-local" value={from} onChange={e => setFrom(e.target.value)} /></div>
            <div className="filter-field"><label>To</label>
              <input type="datetime-local" value={to} onChange={e => setTo(e.target.value)} /></div>

            {isBO && (
              <div className="filter-field filter-field--wide"><label>Stores</label>
                <MultiSelectDropdown
                  value={storeIds}
                  onChange={setStoreIds}
                  options={stores.filter(s => s.is_active).map(s => ({ id: s.id, label: s.store_name, subLabel: s.store_code }))}
                  placeholder="All stores"
                />
              </div>
            )}

            <div className="filter-field filter-field--wide"><label>Task types</label>
              <MultiSelectDropdown
                value={taskTypeIds}
                onChange={setTaskTypeIds}
                options={taskTypes.map(t => ({ id: t.code, label: t.name }))}
                placeholder="All task types"
                /* No search box. It appears automatically at 8+ options and there
                   are 12 task types -- a list short enough to read at a glance, so
                   the field only cost a tap, took the focus, and ate ~45px of a
                   panel that was already clipping the list on a phone. */
                searchable={false}
              />
            </div>

            {/* Stores get two states, not five. "Pending / Completed by HO /
                No change needed / Store confirmed / Archived" is head-office
                vocabulary about who owes whom an answer; a store only needs to
                know whether a record is still in play or has been archived.
                Back office keeps the real statuses below, because the
                management performance reports are built on them.

                Current is not a new filter -- it is exactly what a store
                already got by default (no status selected, so the server
                applies neq.cleared). Archived shows the archived ones instead.
                Neither says anything about Postgres or D1: the date range
                decides that, on its own. */}
            {!isBO ? (
              <div className="filter-field filter-field--narrow"><label>Records</label>
                <div className="flex-row" style={{ gap: 6 }}>
                  {[['current', 'Current'], ['archived', 'Archived']].map(([id, lbl]) => {
                    const active = (id === 'archived') === showingArchived
                    return (
                      <button
                        key={id}
                        type="button"
                        className={`btn btn-sm ${active ? 'btn-primary' : 'btn-outline'}`}
                        onClick={() => setStatusIds(id === 'archived' ? ['cleared'] : [])}
                        style={{ whiteSpace: 'nowrap' }}
                      >{lbl}</button>
                    )
                  })}
                </div>
              </div>
            ) : (
              <div className="filter-field filter-field--wide"><label>Status</label>
                <MultiSelectDropdown
                  value={statusIds}
                  onChange={setStatusIds}
                  options={[
                    { id: 'pending',          label: 'Pending' },
                    { id: 'completed',        label: 'Completed by HO' },
                    { id: 'no_change_needed', label: 'No change needed' },
                    { id: 'store_completed',  label: 'Store confirmed' },
                    // Display only -- the id stays 'cleared'. Live and test share
                    // one Supabase and this is a PWA, so renaming the stored
                    // value would break stores running a cached bundle.
                    { id: 'cleared',          label: 'Archived' }
                  ]}
                  placeholder="Any status (excl. Archived)"
                />
              </div>
            )}

            <div className="filter-field filter-field--narrow"><label>Product Status</label>
              <MultiSelectDropdown
                value={itemStatusIds}
                onChange={setItemStatusIds}
                options={[{ id: 'Active', label: 'Active' }, { id: 'Inactive', label: 'Inactive' }]}
                placeholder="Any"
                toolbar={false}
                minPanelWidth={110}
              />
            </div>

            <div className="filter-field filter-field--narrow"><label>Barcode Status</label>
              <MultiSelectDropdown
                value={barcodeStatusIds}
                onChange={setBarcodeStatusIds}
                options={[{ id: 'Active', label: 'Active' }, { id: 'Inactive', label: 'Inactive' }]}
                placeholder="Any"
                toolbar={false}
                minPanelWidth={110}
              />
            </div>

            {isBO && (
              <div className="filter-field filter-field--narrow"><label>Assignment</label>
                <button
                  type="button"
                  className={`btn btn-sm ${assignedToMeOnly ? 'btn-primary' : 'btn-outline'}`}
                  onClick={() => setAssignedToMeOnly(v => !v)}
                  style={{ whiteSpace: 'nowrap' }}
                  title="Ignores every other filter above — shows every record assigned to you, whatever its task type, status or date"
                >
                  Assigned to me
                </button>
              </div>
            )}

            <div className="filter-actions">
              <button className="btn btn-sm btn-primary" onClick={() => runReport()} disabled={loading}>
                {loading ? <><span className="spinner" /> Loading…</> : 'Run report'}
              </button>
              <button className="btn btn-sm btn-outline" onClick={downloadXLSX} disabled={downloading}>
                {downloading ? <><span className="spinner spinner-dark" /> Preparing…</> : '↓ Excel'}
              </button>
            </div>
          </div>

          {error && <div className="login-error mt-12">{error}</div>}
        </div>
      </div>

      {(records.length > 0 || (!hasMore && archivedRecords?.length > 0)) && (
        <div className="card mt-20">
          {/* One permanent band: every action is always shown and simply
              disabled until it applies, so ticking a row never pops a strip in
              and pushes the grid down. */}
          <div className="card-header" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '8px 16px' }}>
            <span>
              Showing {records.length.toLocaleString('en-IE')}
              {total > records.length && <> of {total.toLocaleString('en-IE')}</>}
              {' '}record{records.length !== 1 ? 's' : ''}
            </span>
            {archiveLoading && (
              <span className="note" style={{ fontSize: 12 }}><span className="spinner spinner-dark" /> loading older records…</span>
            )}
            {archivedRecords && archivedRecords.length > 0 && (
              <span className="note" style={{ fontSize: 12 }}
                    title={`Records older than ${appConfig?.retention?.live_days ?? 21} days are stored separately to keep the app fast. They are listed after the newer records and can be viewed and exported, but not changed.`}>
                · + {archivedRecords.length.toLocaleString('en-IE')} older record{archivedRecords.length !== 1 ? 's' : ''} (over {appConfig?.retention?.live_days ?? 21} days)
                {hasMore ? ' - shown after all newer records are loaded' : ' - at the bottom, view only'}
              </span>
            )}
            {pendingIds.length > 0 && isBO && (
              <span className="note" style={{ fontSize: 12 }}>· {pendingIds.length} pending</span>
            )}
            {!isBO && storeClearableIds.length > 0 && (
              <span className="note" style={{ fontSize: 12 }}>· {storeClearableIds.length} archivable</span>
            )}
            {selected.size > 0 && (
              <span className="note" style={{ fontSize: 12, fontWeight: 700 }}>· {selected.size} selected</span>
            )}
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              {isBO ? (
                <>
                  <button className="btn btn-sm btn-primary" disabled={busy || !selectedPendingCount} onClick={() => bulkReview('completed')}>
                    ✓ Mark complete{selectedPendingCount ? ` (${selectedPendingCount})` : ''}
                  </button>
                  <button className="btn btn-sm btn-outline" disabled={busy || !selectedPendingCount} onClick={() => bulkReview('no_change_needed')}>
                    ⊘ No change needed{selectedPendingCount ? ` (${selectedPendingCount})` : ''}
                  </button>
                  <button className="btn btn-sm btn-outline" disabled={busy || !selected.size} onClick={sendSelectedToPricing}
                    title="Copy the selected records to the Pricing page (originals stay here)">
                    € Send to Pricing{selected.size ? ` (${selected.size})` : ''}
                  </button>
                  {appConfig?.hpi_pricing_enabled && (
                    <button className="btn btn-sm btn-outline" disabled={busy || piSending || !selected.size} onClick={sendSelectedToPriceIntelligence}
                      title="Send the selected products' codes to the Price Intelligence Pricing console (checked against the Item Master first)">
                      {piSending ? 'Sending…' : <>📊 Send to Price Intelligence{selected.size ? ` (${selected.size})` : ''}</>}
                    </button>
                  )}
                  {isAdmin && (
                    <button className="btn btn-sm" disabled={busy || !selected.size} onClick={() => setDeleteTarget({ ids: [...selected] })}
                      title={selected.size ? 'Permanently delete the selected records' : 'Tick one or more rows to delete'}
                      style={{ background: '#C0392B', color: '#fff', border: 'none', fontWeight: 600 }}>
                      🗑 Delete{selected.size ? ` (${selected.size})` : ''}
                    </button>
                  )}
                </>
              ) : (
                <button className="btn btn-sm btn-primary" disabled={busy || !selected.size}
                  onClick={() => setArchiveTarget({ ids: [...selected].filter(id => selectableSet.has(id)) })}>
                  📦 Archive selected{selected.size ? ` (${[...selected].filter(id => selectableSet.has(id)).length})` : ''}
                </button>
              )}
              <button className="btn btn-sm btn-outline" disabled={busy || !selected.size} onClick={() => setSelected(new Set())}>
                Clear selection
              </button>
              {/* Admin only, and it requires an explicit task-type filter: the
                  server refuses an unfiltered request rather than treating it
                  as "every type", because one button that means "delete
                  everything in range" is not something to be one click from. */}
              {isAdmin && (
                <button
                  className="btn btn-sm"
                  onClick={() => setMatchDelete(true)}
                  disabled={!total || !taskTypeIds.length}
                  title={taskTypeIds.length ? 'Permanently delete every record matching this report — all pages' : 'Choose one or more task types first'}
                  style={{ background: '#C0392B', color: '#fff', border: 'none', fontWeight: 600 }}
                >🗑 Delete all matching</button>
              )}
              {hasMore && (
                <button className="btn btn-sm btn-outline" onClick={loadMore} disabled={loading}>
                  {loading ? <><span className="spinner" /> Loading…</> : `Load more (${(total - records.length).toLocaleString('en-IE')} left)`}
                </button>
              )}
            </div>
          </div>

          {/* Result of the last "Send to Price Intelligence": counts, a link to
              the batch, and every product it could not use. */}
          {piResult && (() => {
            const notUsed = [
              ...(piResult.not_in_item_master || []).map(c => ({ code: c, why: 'not in the Item Master' })),
              ...(piResult.not_added || []).map(c => ({ code: c, why: 'not recognised by Price Intelligence' })),
            ]
            return (
              <div style={{ margin: '8px 0 12px', padding: '10px 12px', border: '1px solid var(--border)', borderRadius: 8, background: 'var(--bg-soft)' }}>
                <div className="flex-row" style={{ alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <strong>
                    {piResult.added} product{piResult.added === 1 ? '' : 's'} sent to Price Intelligence
                  </strong>
                  {piResult.already > 0 && <span className="note">· {piResult.already} were already there</span>}
                  {piResult.batch_name && <span className="note">· batch “{piResult.batch_name}”</span>}
                  {piResult.url && (
                    <a href={piResult.url} target="_blank" rel="noopener noreferrer" className="btn btn-sm btn-primary">
                      Open in Price Intelligence ↗
                    </a>
                  )}
                  <button className="btn btn-sm btn-outline" style={{ marginLeft: 'auto' }} onClick={() => setPiResult(null)}>Dismiss</button>
                </div>
                {notUsed.length > 0 && (
                  <div style={{ marginTop: 8, fontSize: 13 }}>
                    <div className="note" style={{ marginBottom: 4 }}>
                      {notUsed.length} product{notUsed.length === 1 ? '' : 's'} could not be used:
                    </div>
                    <ul style={{ margin: 0, paddingLeft: 18 }}>
                      {notUsed.map(n => <li key={n.code + n.why}><code>{n.code}</code> — {n.why}</li>)}
                    </ul>
                  </div>
                )}
              </div>
            )
          })()}

          <div className="table-wrap table-wrap--tall">
            <table>
              <thead>
                <tr>
                  {showCheckCol && (
                    <th style={{ width: 40 }}>
                      <input
                        type="checkbox"
                        checked={allSelectableSelected}
                        disabled={!selectableIds.length}
                        onChange={toggleAllSelectable}
                        title={selectableIds.length ? (isBO ? (isAdmin ? 'Select all rows' : 'Select all pending') : 'Select all clearable') : 'Nothing to select'}
                      />
                    </th>
                  )}
                  <th style={{ minWidth: 110 }}>Task</th>
                  <th style={{ minWidth: 200 }}>Store</th>
                  <th style={{ whiteSpace: 'nowrap', width: 130 }}>Product Id</th>
                  <th style={{ minWidth: 260 }}>Product Description</th>
                  <th style={{ width: 110 }}>Product Barcode</th>
                  <th style={{ width: 140 }}>Photos</th>
                  <th style={{ whiteSpace: 'nowrap', width: 110 }}>Date</th>
                  <th style={{ width: isBO ? 320 : 260 }}></th>
                </tr>
              </thead>
              <tbody>
                {displayRecords.map(r => {
                  const status   = STATUS_LABEL[r.status] || STATUS_LABEL.pending
                  const isPending = r.status === 'pending'
                  const isSelectable = selectableSet.has(r.id)
                  const desc = r.item_name || r.description || r.product_name_label || ''
                  // ARCHIVE covers everywhere Clear or Delete used to appear.
                  // selectableSet already encodes the store-side rule, so the
                  // row button and the bulk bar cannot drift apart.
                  const reviewed = r.status === 'completed' || r.status === 'no_change_needed'
                  const canArchive = isBO
                    ? (reviewed || r.status === 'store_completed')
                    : selectableSet.has(r.id)
                  // Another record of the SAME task type carries this barcode.
                  // dupKeys is resolved server-side over the whole filtered set,
                  // so this stays true for a row whose twin is on a page that
                  // has not been loaded.
                  const dupCount = dupKeys.get(dupKey(r)) || 0
                  const isDup = dupCount > 1
                  return (
                    <Fragment key={r.id}>
                      <tr className={isDup ? 'tr-duplicate' : undefined}
                          title={isDup ? 'Another record of this task type has the same barcode' : undefined}>
                        {showCheckCol && (
                          <td>
                            {isSelectable && (
                              <input type="checkbox" checked={selected.has(r.id)} onChange={() => toggleOne(r.id)} />
                            )}
                          </td>
                        )}
                        <td>
                          <strong>{TASK_FORMS[r.task_type]?.name || r.task_type}</strong>
                          {r.assigned_to_name && (
                            <div className="note" style={{ fontSize: 11, marginTop: 2, fontWeight: r.assigned_to === session.userId ? 700 : 400 }}>
                              → {r.assigned_to === session.userId ? 'Assigned to you' : `Assigned to ${r.assigned_to_name}`}
                            </div>
                          )}
                        </td>
                        <td>{storesById[r.store_id]?.store_name || <span className="td-muted">—</span>}</td>
                        <td className="td-code" style={{ whiteSpace: 'nowrap' }}>
                          {r.product_barcode || r.product_code || <span className="td-muted">—</span>}
                          {/* Pricing bubble — four states now, not two.
                              Dashed = not priced, solid = priced; filled = still
                              on the Pricing page, hollow = removed from it. The
                              old version showed nothing at all for "sent but not
                              priced yet", which was the state most worth seeing. */}
                          {(() => {
                            const ps = pricingState(r)
                            if (!ps) return null
                            const when = r.pricing_removed_at || r.priced_at || r.sent_to_pricing_at
                            return (
                              <span className={`pbub ${ps.cls}`}
                                    title={`${ps.hint}${when ? ` — ${formatDT(when)}` : ''}`}>
                                {ps.glyph}
                              </span>
                            )
                          })()}
                        </td>
                        <td>{desc || <span className="td-muted">—</span>}</td>
                        <td className="td-code">
                          {r.barcode_no || r.product_code || ''}
                          {/* The chip, not just the tint: a row colour is easy to
                              miss on a dense grid, and the count is the part that
                              makes it actionable. */}
                          {isDup && (
                            <span className="dup-chip"
                                  title={`${dupCount} ${TASK_FORMS[r.task_type]?.name || r.task_type} records share this barcode`}>
                              ×{dupCount}
                            </span>
                          )}
                        </td>
                        <td>
                          <div className="flex-row" style={{ gap: 6 }}>
                            {safeHref(r.photo_product_url) && <a href={safeHref(r.photo_product_url)} target="_blank" rel="noopener noreferrer">📷 product</a>}
                            {safeHref(r.photo_barcode_url) && <a href={safeHref(r.photo_barcode_url)} target="_blank" rel="noopener noreferrer">📷 barcode</a>}
                            {!safeHref(r.photo_product_url) && !safeHref(r.photo_barcode_url) && <span className="td-muted">—</span>}
                          </div>
                        </td>
                        <td className="td-muted" style={{ whiteSpace: 'nowrap' }}>
                          {formatDMY(r.created_at)}
                          {isPending && <AgeClock at={r.created_at} style={{ marginLeft: 6 }} />}
                        </td>
                        {/* Details and Messages are for every user — a store
                            needs the same look at its own record and the same
                            conversation. Complete/No-change stay back-office
                            only — that review step is HO's alone. The
                            Canned-reply picker inside Messages is gated by
                            role, not by page, so it still never reaches a
                            store login here. Permanent delete is the band's
                            Delete button (admin only), not a per-row one. */}
                        <td>
                          <div className="flex-row" style={{ gap: 6, justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                            {isBO && isPending && (
                              <>
                                <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => reviewOne(r.id, 'completed')}>
                                  Complete
                                </button>
                                <button className="btn btn-sm btn-outline" disabled={busy} onClick={() => reviewOne(r.id, 'no_change_needed')}>
                                  No change
                                </button>
                              </>
                            )}
                            {/* Undo a status back to Pending — e.g. Completed or Cleared by
                                mistake. Shown to anyone (server is the real gate: admin may
                                reverse any record, everyone else only a status THEY
                                personally set — a wrong click here just explains that in
                                the error toast rather than being hidden ahead of time). */}
                            {!isPending && (
                              <button className="btn btn-sm btn-icon btn-outline" disabled={busy}
                                title="Undo this status back to Pending" onClick={() => reverseOne(r.id)}>
                                ↩
                              </button>
                            )}
                            <button
                              className="btn btn-sm btn-icon btn-outline"
                              title="All details for this record"
                              onClick={() => setDetailRecord(r)}
                            >🔍</button>
                            {/* Assign — any back-office colleague to any other.
                                A plain <select> rather than a popover: the
                                assignee list is short and this needs no more
                                than "pick a name", so a native control keeps
                                one row action instead of a second piece of UI
                                state to manage per row. */}
                            {isBO && (
                              <select
                                className="btn btn-sm btn-outline"
                                style={{ maxWidth: 130 }}
                                value={r.assigned_to || ''}
                                title={r.assigned_to_name ? `Assigned to ${r.assigned_to_name}` : 'Assign to a colleague'}
                                onChange={e => handleAssign(r.id, e.target.value || null)}
                              >
                                <option value="">{r.assigned_to_name ? 'Unassign' : 'Assign…'}</option>
                                {boUsers.map(u => (
                                  <option key={u.id} value={u.id}>
                                    {u.id === session.userId ? `${u.display_name} (you)` : u.display_name}
                                  </option>
                                ))}
                              </select>
                            )}
                            {canArchive && (
                              <button className="btn btn-sm btn-primary" disabled={busy}
                                onClick={() => setArchiveTarget({ ids: [r.id] })}
                                title="Move to the archive — reversible">
                                📦 Archive
                              </button>
                            )}
                            <button
                              className={`btn btn-sm btn-icon ${expandedMessages.has(r.id) ? 'btn-primary' : 'btn-outline'}`}
                              title="Messages"
                              onClick={() => toggleMessages(r.id)}
                            >💬</button>
                          </div>
                        </td>
                      </tr>
                      {/* Message thread panel */}
                      {expandedMessages.has(r.id) && (
                        <tr>
                          <td colSpan={(showCheckCol ? 1 : 0) + 8} style={{ padding: 0, borderTop: 'none' }}>
                            <RecordMessages
                              recordId={r.id}
                              resolvedAt={r.messages_resolved_at}
                              resolvedByName={r.messages_resolved_by_name}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
                {!hasMore && (archivedRecords || []).filter(r => !liveIdSet.has(r.id)).map(r => {
                  const desc = r.item_name || r.description || r.product_name_label || ''
                  return (
                    <tr key={'arch-' + r.id} style={{ background: 'var(--bg-muted, #f6f6f6)' }}
                        title="Older record (stored separately) - view only">
                      {showCheckCol && <td />}
                      <td><strong>{TASK_FORMS[r.task_type]?.name || r.task_type}</strong></td>
                      <td>{storesById[r.store_id]?.store_name || r.store_name || <span className="td-muted">—</span>}</td>
                      <td className="td-code" style={{ whiteSpace: 'nowrap' }}>{r.product_barcode || r.product_code || <span className="td-muted">—</span>}</td>
                      <td>{desc || <span className="td-muted">—</span>}</td>
                      <td className="td-code">{r.barcode_no || r.product_code || ''}</td>
                      <td>
                        <div className="flex-row" style={{ gap: 6 }}>
                          {safeHref(r.photo_product_url) && <a href={safeHref(r.photo_product_url)} target="_blank" rel="noopener noreferrer">📷 product</a>}
                          {safeHref(r.photo_barcode_url) && <a href={safeHref(r.photo_barcode_url)} target="_blank" rel="noopener noreferrer">📷 barcode</a>}
                          {!safeHref(r.photo_product_url) && !safeHref(r.photo_barcode_url) && <span className="td-muted">—</span>}
                        </div>
                      </td>
                      <td className="td-muted" style={{ whiteSpace: 'nowrap' }}>{formatDMY(r.created_at)}</td>
                      <td>
                        <div className="flex-row" style={{ gap: 6, justifyContent: 'flex-end', flexWrap: 'nowrap', alignItems: 'center' }}>
                          <span className="note" style={{ fontSize: 12 }}>
                            🕘 Older record · {(STATUS_LABEL[r.status] || {}).label || r.status}
                          </span>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <RecordDetailModal
        open={!!detailRecord}
        record={detailRecord}
        storeName={detailRecord ? (() => { const s = storesById[detailRecord.store_id]; return s ? `${s.store_code} - ${s.store_name}` : '' })() : ''}
        showInternal={isBO}
        onClose={() => setDetailRecord(null)}
        // Backoffice Comments is saved from inside the popup — merge the new
        // value into the grid's own row too, so it isn't only reflected until
        // the next full report run, and reopening this same row's Details
        // shows what was just saved instead of the stale copy.
        onUpdated={(id, patch) => {
          setRecords(rs => rs.map(r => r.id === id ? { ...r, ...patch } : r))
          setDetailRecord(r => r && r.id === id ? { ...r, ...patch } : r)
        }}
        onPrev={detailIndex > 0 ? () => setDetailRecord(displayRecords[detailIndex - 1]) : undefined}
        onNext={detailIndex >= 0 && detailIndex < displayRecords.length - 1 ? () => setDetailRecord(displayRecords[detailIndex + 1]) : undefined}
      />

      <ConfirmDeleteModal
        open={!!deleteTarget}
        count={deleteTarget?.ids.length || 1}
        busy={deleting}
        dateFrom={from}
        dateTo={to}
        onConfirm={confirmDelete}
        onCancel={() => { if (!deleting) setDeleteTarget(null) }}
      />

      <ConfirmArchiveModal
        open={!!archiveTarget}
        count={archiveTarget?.ids.length || 1}
        busy={busy}
        totalDays={appConfig?.retention?.total_days}
        liveDays={appConfig?.retention?.live_days}
        storeWording={!isBO}
        onConfirm={runArchive}
        onCancel={() => setArchiveTarget(null)}
      />

      <ConfirmDeleteModal
        open={matchDelete}
        count={total}
        busy={matchDeleting}
        dateFrom={from}
        dateTo={to}
        onConfirm={runDeleteAllMatching}
        onCancel={() => { if (!matchDeleting) setMatchDelete(false) }}
      />
    </div>
  )
}


// ── Store-task reports (Phase 9F) ───────────────────────────────────────
function StoreTaskReports() {
  const { session } = useStore()
  const toast = useToast()
  const isBO = session.mode === 'backoffice'

  const now      = new Date()
  const monthAgo = new Date(now.getTime() - 30 * 86400000)
  const iso      = d => d.toISOString().slice(0, 10)

  const [from, setFrom]           = useState(iso(monthAgo))
  const [to, setTo]               = useState(iso(now))
  const [storeIds, setStoreIds]   = useState(isBO ? [] : (session.storeId ? [session.storeId] : []))
  const [tplIds, setTplIds]       = useState([])
  const [stores, setStores]       = useState([])
  const [templates, setTemplates] = useState([])

  const [rows, setRows]           = useState([])
  const [loading, setLoading]     = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [error, setError]         = useState('')

  useEffect(() => {
    if (isBO) getStores().then(setStores).catch(e => setError(e.message))
    adminListTemplates().then(setTemplates).catch(() => setTemplates([]))
  }, [isBO])

  const run = async () => {
    setLoading(true); setError('')
    try {
      const data = await getStoreTaskReportRows({
        from, to,
        storeId:     storeIds.length ? storeIds.join(',') : undefined,
        template_id: tplIds.length   ? tplIds.join(',')   : undefined
      })
      setRows(data)
    } catch (e) { setError(e.message); toast.error(e.message) } finally { setLoading(false) }
  }

  const downloadXLSX = async () => {
    setDownloading(true); setError('')
    try {
      const params = new URLSearchParams({ from, to, format: 'json' })
      if (storeIds.length) params.set('storeId', storeIds.join(','))
      if (tplIds.length)   params.set('template_id', tplIds.join(','))
      const res = await authedFetch('/api/reports/store-tasks?' + params)
      const { cols, headers, rows } = await res.json()
      await downloadExcel(
        `store-tasks-${from}-to-${to}.xlsx`, rows, cols, headers,
        new Set(['photo_url'])
      )
    } catch (e) { setError(e.message); toast.error(e.message) } finally { setDownloading(false) }
  }

  const storeName = id => stores.find(s => s.id === id)?.store_name || ''

  return (
    <div>
      <div className="card">
        <div className="card-body report-filter-card">
          <div className="filter-row">
            <div className="filter-field"><label>From</label>
              <input type="date" value={from} onChange={e => setFrom(e.target.value)} /></div>
            <div className="filter-field"><label>To</label>
              <input type="date" value={to}   onChange={e => setTo(e.target.value)} /></div>
            {isBO && (
              <div className="filter-field filter-field--wide"><label>Stores</label>
                <MultiSelectDropdown
                  value={storeIds}
                  onChange={setStoreIds}
                  options={stores.filter(s => s.is_active).map(s => ({ id: s.id, label: s.store_name }))}
                  placeholder="All stores"
                />
              </div>
            )}
            <div className="filter-field filter-field--wide"><label>Templates</label>
              <MultiSelectDropdown
                value={tplIds}
                onChange={setTplIds}
                options={templates.filter(t => t.is_active).map(t => ({ id: t.id, label: t.title }))}
                placeholder="All templates"
              />
            </div>
            <div className="filter-actions">
              <button className="btn btn-sm btn-primary" onClick={run} disabled={loading}>
                {loading ? (<><span className="spinner" /> Loading…</>) : 'Run report'}
              </button>
              <button className="btn btn-sm btn-outline" onClick={downloadXLSX} disabled={downloading}>
                {downloading ? (<><span className="spinner spinner-dark" /> Preparing…</>) : '↓ Excel'}
              </button>
            </div>
          </div>
          {error && <div className="login-error mt-12">{error}</div>}
        </div>
      </div>

      {rows.length > 0 && (
        <div className="card mt-20">
          <div className="card-header" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span>{rows.length} result{rows.length === 1 ? '' : 's'}</span>
          </div>
          <div className="table-wrap table-wrap--tall">
            <table>
              <thead><tr>
                <th style={{ minWidth: 160 }}>Template</th>
                <th style={{ minWidth: 150 }}>Store</th>
                <th style={{ width: 100, whiteSpace: 'nowrap' }}>Due</th>
                <th style={{ width: 130 }}>Status</th>
                <th style={{ width: 140, whiteSpace: 'nowrap' }}>Completed at</th>
                <th style={{ minWidth: 200 }}>Block answers</th>
              </tr></thead>
              <tbody>
                {rows.map(r => {
                  const t = r.store_task_templates || {}
                  const blocks = Array.isArray(t.blocks) ? t.blocks : []
                  const ans = r.answers && typeof r.answers === 'object' ? r.answers : {}
                  const lines = blocks.map(b => {
                    const v = ans[b.id]
                    if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) return null
                    const fmtOne = x => (x && typeof x === 'object' && !Array.isArray(x))
                      ? Object.values(x).filter(z => z !== null && z !== undefined && z !== '').join(' ')
                      : String(x ?? '')
                    const display = Array.isArray(v)
                      ? v.map(fmtOne).join(' | ')
                      : (typeof v === 'string' && v.startsWith('http')
                          ? <a href={v} target="_blank" rel="noopener noreferrer">📎 view</a>
                          : (typeof v === 'object' ? fmtOne(v) : String(v)))
                    return { label: b.label, display }
                  }).filter(Boolean)
                  return (
                    <tr key={r.id}>
                      <td><strong>{t.title || '—'}</strong>{t.category && <span className="chip" style={{ marginLeft: 6 }}>{t.category}</span>}</td>
                      <td>{storeName(r.store_id) || '—'}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{r.deadline || '—'}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <span className={'badge ' + (r.status === 'completed' ? 'badge-completed' : r.status === 'missed' ? 'badge-deleted' : 'badge-pending')}>{r.status}</span>
                        {r.status === 'pending' && <AgeClock at={r.created_at} style={{ marginLeft: 5 }} />}
                      </td>
                      <td className="td-muted" style={{ whiteSpace: 'nowrap' }}>{r.completed_at ? new Date(r.completed_at).toLocaleString('en-IE', { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit' }) : '—'}</td>
                      <td>{lines.length ? lines.map((l, i) => <div key={i} style={{ fontSize: 13 }}>{l.label}: {l.display}</div>) : (r.notes ? <span className="note" style={{ fontSize: 12 }}>{r.notes}</span> : <span className="td-muted">—</span>)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Space Plan report ────────────────────────────────────────────────────
const SP_COLS    = ['store_code','store_name','equipment','subcategory','planned_count','category','audited_count','equipment_audited_total','equipment_variance','last_count_date']
const SP_HEADERS = ['Store Code','Store Name','Equipment','Subcategory','Planned','Category','Audited (dept)','Audited Total','Variance','Last Count']
// minWidth per column, parallel to SP_COLS/SP_HEADERS — a floor, never a cap.
// 'equipment' has none: it's the descriptive column, left to absorb leftover width.
const SP_MIN_WIDTHS = [100, 150, undefined, 110, 80, 110, 90, 90, 90, 100]

function SpacePlanReport() {
  const { session } = useStore()
  const toast = useToast()
  const isBO = session.mode === 'backoffice'

  const [stores, setStores]           = useState([])
  const [storeIds, setStoreIds]       = useState(isBO ? [] : (session.storeId ? [session.storeId] : []))
  const [rows, setRows]               = useState([])
  const [loading, setLoading]         = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [error, setError]             = useState('')

  useEffect(() => {
    if (isBO) getStores().then(r => setStores(r.filter(s => s.is_active))).catch(() => {})
  }, [isBO])

  const fetchData = async () => {
    const storeParam = storeIds.length ? storeIds.join(',') : undefined
    return getSpacePlanReport(storeParam)
  }

  const run = async () => {
    setLoading(true); setError('')
    try {
      const { rows } = await fetchData()
      setRows(rows)
    } catch (e) { setError(e.message) } finally { setLoading(false) }
  }

  const downloadXLSX = async () => {
    setDownloading(true); setError('')
    try {
      const { rows } = await fetchData()
      if (!rows.length) { toast.error('No data to export yet.'); return }
      const stamp = new Date().toISOString().slice(0, 10)
      await downloadExcel(`Space Plan - ${stamp}.xlsx`, rows, SP_COLS, SP_HEADERS)
    } catch (e) { setError(e.message) } finally { setDownloading(false) }
  }

  return (
    <div>
      <div className="card">
        <div className="card-body report-filter-card">
          <div className="filter-row">
            {isBO && (
              <div className="filter-field filter-field--wide"><label>Stores</label>
                <MultiSelectDropdown
                  value={storeIds}
                  onChange={setStoreIds}
                  options={stores.map(s => ({ id: s.id, label: s.store_name, subLabel: s.store_code }))}
                  placeholder="All stores"
                />
              </div>
            )}
            <div className="filter-actions">
              <button className="btn btn-sm btn-primary" onClick={run} disabled={loading}>
                {loading ? <><span className="spinner" /> Loading…</> : 'Run report'}
              </button>
              <button className="btn btn-sm btn-outline" onClick={downloadXLSX} disabled={downloading}>
                {downloading ? <><span className="spinner spinner-dark" /> Preparing…</> : '↓ Excel'}
              </button>
            </div>
          </div>
          {error && <div className="login-error mt-12">{error}</div>}
        </div>
      </div>

      {rows.length > 0 && (
        <div className="card mt-20">
          <div className="card-header">{rows.length.toLocaleString('en-IE')} rows</div>
          <div className="table-wrap table-wrap--tall">
            <table>
              <thead><tr>{SP_HEADERS.map((h, i) => <th key={SP_COLS[i]} style={SP_MIN_WIDTHS[i] ? { minWidth: SP_MIN_WIDTHS[i] } : undefined}>{h}</th>)}</tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    {SP_COLS.map((c, j) => <td key={c} style={SP_MIN_WIDTHS[j] ? { whiteSpace: 'nowrap' } : undefined}>{r[c] ?? ''}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}

// Competition report — competitors recorded per store, filterable + Excel.
function CompetitionReport() {
  const { session } = useStore()
  const toast = useToast()
  const isBO = session.mode === 'backoffice'

  const [stores, setStores]           = useState([])
  const [storeIds, setStoreIds]       = useState(isBO ? [] : (session.storeId ? [session.storeId] : []))
  const [rows, setRows]               = useState([])
  const [loading, setLoading]         = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [error, setError]             = useState('')

  useEffect(() => {
    if (isBO) getStores().then(r => setStores(r.filter(s => s.is_active))).catch(() => {})
  }, [isBO])

  const fetchData = async () => {
    const storeParam = storeIds.length ? storeIds.join(',') : undefined
    return getCompetitorReport(storeParam)
  }

  const run = async () => {
    setLoading(true); setError('')
    try { const { rows } = await fetchData(); setRows(rows) }
    catch (e) { setError(e.message) } finally { setLoading(false) }
  }

  const downloadXLSX = async () => {
    setDownloading(true); setError('')
    try {
      const { rows } = await fetchData()
      if (!rows.length) { toast.error('No data to export yet.'); return }
      const stamp = new Date().toISOString().slice(0, 10)
      await downloadExcel(`Competition - ${stamp}.xlsx`, rows, COMPETITION_REPORT_COLS, COMPETITION_REPORT_HEADERS)
    } catch (e) { setError(e.message) } finally { setDownloading(false) }
  }

  return (
    <div>
      <div className="card">
        <div className="card-body report-filter-card">
          <div className="filter-row">
            {isBO && (
              <div className="filter-field filter-field--wide"><label>Stores</label>
                <MultiSelectDropdown
                  value={storeIds}
                  onChange={setStoreIds}
                  options={stores.map(s => ({ id: s.id, label: s.store_name, subLabel: s.store_code }))}
                  placeholder="All stores"
                />
              </div>
            )}
            <div className="filter-actions">
              <button className="btn btn-sm btn-primary" onClick={run} disabled={loading}>
                {loading ? <><span className="spinner" /> Loading…</> : 'Run report'}
              </button>
              <button className="btn btn-sm btn-outline" onClick={downloadXLSX} disabled={downloading}>
                {downloading ? <><span className="spinner spinner-dark" /> Preparing…</> : '↓ Excel'}
              </button>
            </div>
          </div>
          {error && <div className="login-error mt-12">{error}</div>}
        </div>
      </div>

      {rows.length > 0 && (
        <div className="card mt-20">
          <div className="card-header">{rows.length.toLocaleString('en-IE')} rows</div>
          <div className="table-wrap table-wrap--tall">
            <table>
              <thead><tr>{COMPETITION_REPORT_HEADERS.map((h, i) => <th key={COMPETITION_REPORT_COLS[i]} style={COMPETITION_REPORT_MIN_WIDTHS[i] ? { minWidth: COMPETITION_REPORT_MIN_WIDTHS[i] } : undefined}>{h}</th>)}</tr></thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i}>
                    {COMPETITION_REPORT_COLS.map((c, j) => <td key={c} style={COMPETITION_REPORT_MIN_WIDTHS[j] ? { whiteSpace: 'nowrap' } : undefined}>{r[c] ?? ''}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}

// Audit-ledger panel shown under a record row when History is expanded.
