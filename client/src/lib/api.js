// All API calls go through /api/* — handled by Cloudflare Pages Functions.
// The Function holds the Supabase credentials; client only ever sends a
// short-lived HMAC-signed session token returned by /verify-pin.

const base = '/api'
const TOKEN_KEY = 'hs_token'

export const getToken = () =>
  sessionStorage.getItem(TOKEN_KEY) || localStorage.getItem(TOKEN_KEY)

export const setToken = (token, mode) => {
  clearToken()
  if (mode === 'backoffice') sessionStorage.setItem(TOKEN_KEY, token)
  else                       localStorage.setItem(TOKEN_KEY, token)
}

export const clearToken = () => {
  sessionStorage.removeItem(TOKEN_KEY)
  localStorage.removeItem(TOKEN_KEY)
}

async function request(path, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...options.headers }
  const token = getToken()
  if (token) headers.Authorization = `Bearer ${token}`

  let res
  try {
    res = await fetch(`${base}${path}`, {
      // `headers` must come AFTER the spread: it already merges
      // options.headers, so spreading options last would put the caller's raw
      // header object back and silently drop Authorization and Content-Type
      // with it. No caller passes headers today, which is exactly why this
      // would be missed the first time one does.
      ...options,
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined
    })
  } catch (e) {
    // Network failure (offline, DNS, dropped TLS). Bubble up a recognisable
    // error so the caller can decide whether to enqueue.
    throw new Error('Network error: ' + (e?.message || 'request failed'))
  }

  // The credential check is exempt: a 401 there means WRONG PIN, not an expired
  // session. Reloading tore down the login screen before StoreSelector could
  // render "Username or PIN doesn't match", so the operator saw the app flash
  // and reset itself with no idea why — on a handheld whose digitiser makes
  // mistyping routine. Falling through lets the server's own message surface.
  if (res.status === 401 && path !== '/users/verify-pin') {
    clearToken()
    sessionStorage.removeItem('hs_session')
    localStorage.removeItem('hs_session')
    if (typeof window !== 'undefined') window.location.reload()
    throw new Error('Session expired')
  }

  // Read the body as text first, then parse. Every endpoint of this API answers
  // through the Worker's json() helper, so a body that will not parse did not
  // come from us — a wifi captive portal, or a Cloudflare edge error page.
  // Those can arrive with status 200, so res.ok proves nothing.
  //
  // This matters well beyond the error message. res.json() threw a SyntaxError
  // ("Unexpected token '<'"), which isOfflineError() cannot recognise while
  // navigator.onLine is true — so createTaskRecord did NOT queue the record and
  // the scan was lost outright, in exactly the conditions the outbox exists to
  // cover. Wording it as a network error puts the record in the queue instead.
  //
  // `parsed` is tracked separately because null is a legitimate response here:
  // the barcode lookups answer json(null) for "not in the master".
  const text = await res.text().catch(() => '')
  let data = null, parsed = true
  try { data = text === '' ? null : JSON.parse(text) } catch { parsed = false }
  if (!parsed) throw new Error('Network error: connection returned a non-API response')
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`)
  return data
}

// ── Auth & stores ───────────────────────────────────────────────────────────

export const getStores            = () => request('/stores')
// Phase 9J: single login. Old /stores/verify-pin and /backoffice/verify-pin
// were removed server-side.
export const verifyUserPin        = (username, pin) => request('/users/verify-pin', { method: 'POST', body: { username, pin } })

// ── Reference data ──────────────────────────────────────────────────────────

export const getTaskTypes      = () => request('/task-types')
export const getAppConfig      = () => request('/app-config')
// Cached in localStorage because two forms cannot be completed without their
// vocabulary: Task C requires a reason code and Task F requires a DRS size,
// both sourced from here. Offline — or on any failed fetch — the list came back
// empty, the required dropdown had nothing in it, and the task simply could not
// be recorded from the aisle. These vocabularies are small and change rarely,
// so the last good copy is a far better answer than none.
const LOOKUP_CACHE_PREFIX = 'hs_lookup_opts_'
const lookupCacheKey = (kind, task_type) =>
  `${LOOKUP_CACHE_PREFIX}${kind || 'all'}_${task_type || 'all'}`
const readLookupCache = (key) => {
  try { return JSON.parse(localStorage.getItem(key)) || null } catch { return null }
}

export const getLookupOptions  = ({ kind, task_type } = {}) => {
  const q = new URLSearchParams()
  if (kind)      q.set('kind', kind)
  if (task_type) q.set('task_type', task_type)
  const key = lookupCacheKey(kind, task_type)
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return Promise.resolve(readLookupCache(key) || [])
  }
  return request(`/lookup-options?${q}`)
    .then(rows => {
      try { localStorage.setItem(key, JSON.stringify(rows)) } catch { /* quota/private mode */ }
      return rows
    })
    .catch(err => {
      const cached = readLookupCache(key)
      if (cached) return cached
      throw err   // nothing cached yet — let the caller's own handling apply
    })
}
export const getSuppliers      = () => request('/suppliers')
export const getAreas          = () => request('/areas')

export const getDashboardStats = ({ from, to, storeId, storeIds, bucket } = {}) => {
  const q = new URLSearchParams()
  if (from)    q.set('from', from)
  if (to)      q.set('to', to)
  if (bucket)  q.set('bucket', bucket)   // day | week | month | auto (server picks by range length)
  if (Array.isArray(storeIds) && storeIds.length) q.set('storeIds', storeIds.join(','))
  else if (storeId) q.set('storeId', storeId)
  return request('/dashboard/stats' + (q.toString() ? `?${q}` : ''))
}

// Product Master — paginated lookup for all users (alt_barcodes + prices).
// Browse by page, search (q >= 2 chars), and/or exact-match dropdown filters.
// Returns { rows, total, page, limit, pages }. 100 rows per page. View-only.
export const getProductMaster = ({ q = '', page = 1, filters = {} } = {}) => {
  const p = new URLSearchParams()
  if (q) p.set('q', q)
  if (page > 1) p.set('page', String(page))
  for (const [k, v] of Object.entries(filters)) if (v) p.set(k, v)
  return request('/product-master' + (p.toString() ? `?${p}` : ''))
}

// Distinct values for the Product Master dropdown filters.
export const getProductMasterFilters = () => request('/product-master/filters')

// Dead Stock report (back office only). Optional created_at range. Returns { rows: [...] }.
export const getBmReductions = ({ from, to } = {}) => {
  const q = new URLSearchParams()
  if (from) q.set('from', from)
  if (to)   q.set('to', to)
  return request('/reports/bm-reductions' + (q.toString() ? `?${q}` : ''))
}

// Promotions report — today's promotions with product details. Returns { rows: [...] }.
export const getPromotionsReport = () => request('/reports/promotions')

// Every scan lookup is bounded. request() is a bare fetch with no
// AbortController, so an unbounded lookup can wait forever on shop wifi — a
// socket that connects and then never answers never rejects. Left unbounded
// that shows as a spinner that never stops, and on the forms that disable Save
// while a lookup is in flight, as a form that cannot be used at all. A
// rejection is caught by the caller, which clears the loading flag and lets the
// raw barcode save, so a dead network costs one pause instead of a stuck
// screen. Dept Scan already bounds its own lookup the same way.
const LOOKUP_TIMEOUT_MS = 10000

const withLookupTimeout = (p) => {
  let timer
  return Promise.race([
    p,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('lookup timed out')), LOOKUP_TIMEOUT_MS)
    }),
  // Cancel the timer once the race settles. Without this every scan leaves a
  // live 10s timer holding its closure — harmless individually, but this runs
  // thousands of times a day on a cheap handheld that is scanning continuously.
  ]).finally(() => clearTimeout(timer))
}

// Phase 3: scan lookup against the Alternate Barcode table (Barcode_No is the
// primary key). Returns { barcode_no, ean_barcode, item_name, supl_id,
// supplier_code, item_status, barcode_status } or null.
export const lookupAltBarcode = (barcode) =>
  (typeof navigator !== 'undefined' && !navigator.onLine)
    ? Promise.resolve(null)   // offline: don't fire a doomed request — it would hang the scan
    : withLookupTimeout(request(`/alt-barcodes/lookup?barcode=${encodeURIComponent(barcode)}`))

// Both halves of a scan lookup in one request, so the slow device link is
// crossed once instead of twice. Returns the alt_barcodes row with the price
// row nested under `price`, or null. See GET /scan/lookup in the Worker.
//
// Deliberately NO offline short-circuit, unlike lookupAltBarcode/lookupPrice
// below. Callers need to tell "no signal" apart from "this barcode is genuinely
// not in the master": a throw means the former, null means the latter, and they
// are shown to the operator quite differently. request() fails fast on a
// network error, and the caller is expected to bound it with its own timeout.
export const scanLookup = (barcode) =>
  request(`/scan/lookup?barcode=${encodeURIComponent(barcode)}`)

// Offline-tolerant, timeout-bounded scanLookup — this is what the HO and Store
// task forms use.
//
// Those forms want the gentler contract the two-step lookup always gave them:
// a null result, a record that still saves, and drain() filling product and
// price in on reconnect. scanLookup's throw-on-no-signal is right for Dept
// Scan — which has to tell the operator "no signal" apart from "this barcode
// is not in the master" — but it would turn a queued task record into a visible
// error here. So the offline short-circuit lives in this wrapper, NOT in
// scanLookup itself, and Dept Scan keeps its stricter behaviour untouched.
export const scanLookupOrNull = (barcode) =>
  (typeof navigator !== 'undefined' && !navigator.onLine)
    ? Promise.resolve(null)   // offline: record queues, drain() enriches on sync
    : withLookupTimeout(scanLookup(barcode))

// Look up a price row by EAN barcode.
// Returns { ean_barcode, item_group, item_subgrp_id, product_type, sale_rate } or null.
export const lookupPrice = (ean) =>
  (typeof navigator !== 'undefined' && !navigator.onLine)
    ? Promise.resolve(null)   // offline: skip — the record queues and drain() fills price/dept on sync
    : request(`/prices/lookup?ean=${encodeURIComponent(ean)}`)

// ── Photos ──────────────────────────────────────────────────────────────────
// Note: photo upload uses multipart/form-data so we bypass the JSON `request`.

export async function uploadPhoto({ file, slot, tempId }) {
  const fd = new FormData()
  fd.append('file', file)
  fd.append('slot', slot)
  fd.append('tempId', tempId)
  const res = await fetch(`${base}/photos/upload`, {
    method:  'POST',
    headers: { Authorization: `Bearer ${getToken()}` },
    body:    fd
  })
  if (res.status === 401) {
    clearToken()
    sessionStorage.removeItem('hs_session')
    localStorage.removeItem('hs_session')
    if (typeof window !== 'undefined') window.location.reload()
    throw new Error('Session expired')
  }
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || 'Upload failed')
  return data
}

export const deletePhoto = (objectPath) =>
  request(`/photos?path=${encodeURIComponent(objectPath)}`, { method: 'DELETE' })

// ── Task records ────────────────────────────────────────────────────────────

// Returns { records, total, limit, offset, has_more } -- backend caps each
// page at 1000 rows. Pass { limit, offset } to paginate; defaults are 200/0.
export const getTaskRecords = ({ storeId, taskType, status, limit, offset, filters = {} } = {}) => {
  const q = new URLSearchParams()
  if (storeId)        q.set('storeId',   storeId)
  if (taskType)       q.set('task_type', taskType)
  if (status)         q.set('status',    status)
  if (limit  != null) q.set('limit',     String(limit))
  if (offset != null) q.set('offset',    String(offset))
  for (const [k, v] of Object.entries(filters)) q.set(k, v)
  return request('/task-records' + (q.toString() ? `?${q}` : ''))
}

// Which of these barcodes appear more than once under the SAME task type,
// within the same filter the grid is showing. Sends one barcode per row on
// screen; the COUNT still runs over the whole filtered set server-side, so a
// row whose twin sits on an unloaded page is still flagged.
//
// POST because the body carries up to 1,000 barcodes. Never throws: highlighting
// is an aid, not the report, so a failure here leaves the rows unhighlighted
// rather than taking the page down.
// Department Check coverage for a date range: per active store, the record count
// and the count of DISTINCT departments covered. Same endpoint the Monday email
// uses, so the screen and the email can never disagree about what counts as
// having done a Department Check. Never throws -- these are supplementary
// figures on a card that must still render without them.
export const getDeptCheckWeek = ({ from, to, storeIds } = {}) => {
  const q = new URLSearchParams()
  if (from) q.set('from', from)
  if (to)   q.set('to',   to)
  if (storeIds?.length) q.set('store_ids', storeIds.join(','))
  return request('/reports/dept-check-week' + (q.toString() ? `?${q}` : ''))
    .catch(() => null)
}

export const getDuplicateKeys = (body) =>
  // NOTE: pass the OBJECT. request() stringifies options.body itself, so
  // JSON.stringify here double-encodes it -- the Worker's request.json() then
  // yields a string, every field reads as undefined, and the endpoint takes its
  // "no barcodes" early return and answers {keys:[]} with a 200. Silent: the
  // call succeeds, the rows simply never highlight.
  request('/task-records/duplicate-keys', { method: 'POST', body })
    .then(r => r?.counts || {})
    .catch(() => ({}))

// Tries the network first; on offline / network failure the request is
// queued in IndexedDB (see lib/outbox.js) and replayed when we come back
// online. Returns { queued: true, id } in that case so forms can show
// "Saved offline" instead of "Saved".
export const createTaskRecord = async (record) => {
  const { logEvent } = await import('./deviceLog.js')
  // store + department ride along on every log line -- without these, "which
  // gun is queuing scans" can only ever be answered for the store a session
  // is currently scoped to, and "is it just DIY" can't be answered at all.
  const logCtx = { task: record.task_type, code: record.product_code, store: record.store_id || null, dept: record.details?.item_group || null }
  try {
    const res = await request('/task-records', { method: 'POST', body: record })
    logEvent('save-ok', logCtx)
    return res
  } catch (e) {
    const { isOfflineError, add: outboxAdd } = await import('./outbox.js')
    if (isOfflineError(e)) {
      const id = await outboxAdd({ kind: 'simple', body: record })
      // The distinction that matters when a store says "I saved it and it's
      // gone": queued locally is NOT the same as reached the server.
      logEvent('save-queued-offline', logCtx)
      return { queued: true, id }
    }
    logEvent('save-failed', { ...logCtx, err: e?.message })
    throw e
  }
}

export const updateTaskRecord = (id, updates) =>
  request(`/task-records/${id}`, { method: 'PATCH', body: updates })

export const deleteTaskRecord = (id) =>
  request(`/task-records/${id}`, { method: 'DELETE' })

export const bulkReviewTaskRecords = ({ ids, status, review_notes }) =>
  request('/task-records/bulk-review', { method: 'POST', body: { ids, status, review_notes } })

// Store users: clear multiple pending records for Task J / Task K in one go.
export const bulkClearTaskRecords = (ids) =>
  request('/task-records/bulk-clear', { method: 'POST', body: { ids } })

// PERMANENT (hard) delete of multiple J/K records — every user, cannot be undone.
export const bulkDeleteTaskRecords = (ids) =>
  request('/task-records/bulk-delete', { method: 'POST', body: { ids } })

// PERMANENT delete of ALL J/K records matching a report filter, one batch at a
// time. Returns { deleted, done }; the caller loops until done. Cannot be undone.
export const deleteJkMatching = ({ from, to, storeId, status, taskType } = {}) =>
  request('/task-records/delete-jk-matching', { method: 'POST', body: { from, to, storeId, status, taskType } })

// ── Admin (back office) ─────────────────────────────────────────────────────

export const adminListStores    = () => request('/admin/stores')
export const adminCreateStore   = (store) => request('/admin/stores', { method: 'POST', body: store })
export const adminUpdateStore   = (id, updates) => request(`/admin/stores/${id}`, { method: 'PATCH', body: updates })
// adminResetStorePin removed in Phase 9J — stores no longer have a PIN.

export const adminListSuppliers  = () => request('/admin/suppliers')
export const adminCreateSupplier = (supplier) => request('/admin/suppliers', { method: 'POST', body: supplier })
export const adminUpdateSupplier = (id, updates) => request(`/admin/suppliers/${id}`, { method: 'PATCH', body: updates })
export const adminDeleteSupplier = (id) => request(`/admin/suppliers/${id}`, { method: 'DELETE' })
export const adminBulkSuppliers  = (rows) => request('/admin/suppliers/bulk', { method: 'POST', body: rows })

export const adminListLookups   = (kind) => request('/admin/lookup-options' + (kind ? `?kind=${kind}` : ''))
export const adminCreateLookup  = (opt) => request('/admin/lookup-options', { method: 'POST', body: opt })
export const adminUpdateLookup  = (id, updates) => request(`/admin/lookup-options/${id}`, { method: 'PATCH', body: updates })
export const adminDeleteLookup  = (id) => request(`/admin/lookup-options/${id}`, { method: 'DELETE' })

// Products admin page now lists the imported Alternate Barcode table.
export const adminListPrices = ({ limit, q } = {}) => {
  const p = new URLSearchParams()
  if (limit) p.set('limit', limit)
  if (q)     p.set('q', q)
  return request('/admin/prices' + (p.toString() ? `?${p}` : ''))
}
export const adminPricesCount = () => request('/admin/prices/count')

export const adminListAltBarcodes = ({ limit, q } = {}) => {
  const p = new URLSearchParams()
  if (limit) p.set('limit', limit)
  if (q)     p.set('q', q)
  return request('/admin/alt-barcodes' + (p.toString() ? `?${p}` : ''))
}
export const adminAltBarcodesCount = () => request('/admin/alt-barcodes/count')

export const adminGetSettings    = () => request('/admin/settings')
export const adminUpdateSettings = (updates) => request('/admin/settings', { method: 'PATCH', body: updates })
export const adminCleanupPhotos       = () => request('/admin/cleanup/photos',       { method: 'POST' })
export const adminCleanupTaskRecords  = () => request('/admin/cleanup/task-records', { method: 'POST' })
export const adminGetCapacity         = (fresh) => request(`/admin/capacity${fresh ? '?fresh=1' : ''}`)
export const adminGetCloudflareUsage  = (fresh) => request(`/admin/cloudflare-usage${fresh ? '?fresh=1' : ''}`)
export const adminListSyncRuns         = () => request('/admin/sync-runs')
export const adminImportAltBarcodes    = (rows) => request('/alt-barcodes/import', { method: 'POST', body: rows })
export const adminImportPrices         = (rows) => request('/prices/import',        { method: 'POST', body: rows })

// Manual Excel upload goes to the LOCAL Python server on 8765, not to
// Cloudflare: pandas/openpyxl is the only thing that copes with the 20 MB /
// 227k-row VRS workbooks, and the sync secret stays on the PC instead of in the
// browser. Chrome allows an HTTPS page to call http://localhost (it counts as a
// trustworthy origin), and the server sends the CORS + Private Network headers.
export const LOCAL_UPLOAD_ORIGIN = 'http://localhost:8765'

// Cloudflare-style endpoint -> local server path. An explicit map, because the
// old chained .replace() silently produced a 404 path for any card whose
// endpoint it did not know about, which is a confusing way to fail.
const LOCAL_UPLOAD_PATHS = {
  '/alt-barcodes/upload-excel': '/upload-alt-barcodes',
  '/prices/upload-excel':       '/upload-prices',
  '/bm-daily/upload-excel':     '/upload-bm-daily'
}

const LOCAL_SERVER_HINT =
  'Local upload server is not running. Start it with: ' +
  'C:\\Scraping\\homesavers-scanner\\scripts\\run_sync.bat server'

// Readiness probe, so the admin page can say the server is down BEFORE someone
// picks a file and clicks Upload. Never throws - returns true/false.
export async function localUploadServerUp() {
  try {
    const res = await fetch(`${LOCAL_UPLOAD_ORIGIN}/health`, { method: 'GET' })
    return res.ok
  } catch {
    return false
  }
}

export async function adminUploadExcel(endpoint, file, sheet) {
  const s = encodeURIComponent(sheet || '1')
  const localPath = LOCAL_UPLOAD_PATHS[endpoint]
  if (!localPath) throw new Error(`No local upload route for "${endpoint}"`)
  let res
  try {
    res = await fetch(`${LOCAL_UPLOAD_ORIGIN}${localPath}?sheet=${s}`, {
      method:  'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body:    file
    })
  } catch {
    throw new Error(LOCAL_SERVER_HINT)
  }
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`)
  return data
}

// Append-only audit ledger for one task_records row.
export const getTaskRecordEvents      = (id) => request(`/task-records/${id}/events`)
// Undo the record's current status back to Pending (e.g. "Completed by HO" or
// "Cleared" -> Pending). Server enforces who may do it: admin always; anyone
// else only if they personally set the current status.
export const reverseTaskRecordStatus  = (id) => request(`/task-records/${id}/reverse-status`, { method: 'POST' })

// ── Per-record message threads ──────────────────────────────────────────────
export const getRecordMessages      = (id) => request(`/task-records/${id}/messages`)
// audience: 'all' (store <-> back office, default) | 'backoffice' | 'area_managers'.
// recipient_id: optional HQ user to name as the "To:" of a restricted message
// (a visibility + display hint — the whole audience group still sees it).
export const postRecordMessage      = (id, body, priority = 'normal', msg_type = 'query', photo_urls = [], audience = 'all', recipient_id = null) =>
  request(`/task-records/${id}/messages`, { method: 'POST', body: { body, priority, msg_type, photo_urls, audience, recipient_id } })
// HQ people selectable as a restricted message's named recipient.
export const getMessageRecipients   = () => request('/message-recipients')
// Permanently delete one message. Admin only (server-enforced).
export const deleteRecordMessage    = (recordId, messageId) =>
  request(`/task-records/${recordId}/messages/${messageId}`, { method: 'DELETE' })
// Upload one message photo to the shared task-photos bucket (messages/ prefix).
export const uploadMessagePhoto     = (file) =>
  uploadPhoto({ file, slot: 'message', tempId: (crypto.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`) })
export const getUnreadMessageCount  = () => request('/task-messages/unread-count')
export const getMessageThreads      = () => request('/task-messages/threads')
export const markRecordMessagesRead = (id) => request(`/task-records/${id}/messages/mark-read`, { method: 'POST' })
export const dismissMessageThread   = (id) => request(`/task-messages/threads/${id}/dismiss`, { method: 'POST' })
// Hand a record to a colleague (any back-office role to any other). userId
// null/omitted from the caller isn't valid here -- use unassignTaskRecord to clear it.
export const assignTaskRecord       = (id, userId) => request(`/task-records/${id}/assign`, { method: 'POST', body: { user_id: userId } })
export const unassignTaskRecord     = (id) => request(`/task-records/${id}/unassign`, { method: 'POST' })
// Every unresolved thread across the user's scope, oldest last-message first,
// each tagged with whose turn it is to reply. Powers the Awaiting Reply queue.
export const getAwaitingReplyThreads = () => request('/task-messages/awaiting-reply')
export const resolveRecordMessages   = (id, resolved = true) =>
  request(`/task-records/${id}/messages/resolve`, { method: 'POST', body: { resolved } })

// ── Space Plan ──────────────────────────────────────────────────────────────
export const getSpacePlanGrid   = (storeId) => request('/space-plan/grid' + (storeId ? `?storeId=${storeId}` : ''))
export const saveSpacePlanCounts = (storeId, cells) => request('/space-plan/counts', { method: 'POST', body: { store_id: storeId, cells } })
export const getSpacePlanReport = (storeId) => request('/space-plan/report' + (storeId ? `?storeId=${encodeURIComponent(storeId)}` : ''))
// Admin
export const adminListSpaceEquipment   = () => request('/admin/space-plan/equipment')
export const adminUpdateSpaceEquipment = (id, updates) => request(`/admin/space-plan/equipment/${id}`, { method: 'PATCH', body: updates })
export const adminGetSpacePlanned      = (storeId) => request(`/admin/space-plan/planned?storeId=${storeId}`)
export const adminSetSpacePlanned      = (store_id, equipment_id, planned_count) => request('/admin/space-plan/planned', { method: 'PATCH', body: { store_id, equipment_id, planned_count } })

// ── Pricing (back office) ────────────────────────────────────────────────────
export const sendToPricing     = (record_ids) => request('/pricing/items', { method: 'POST', body: { record_ids } })
// Push selected records' product codes to the Price Intelligence app's Pricing
// (checked against the Item Master first; only the item code is sent).
export const sendToPriceIntelligence = (record_ids) => request('/pricing/send-to-price-intelligence', { method: 'POST', body: { record_ids } })
const pricingQuery = ({ status, taskTypes, from, to } = {}) => {
  const q = new URLSearchParams()
  if (status && status !== 'all')        q.set('status', status)
  if (Array.isArray(taskTypes) && taskTypes.length) q.set('task_type', taskTypes.join(','))
  if (from) q.set('from', from)
  if (to)   q.set('to', to)
  return q.toString()
}
export const getPricingItems   = (opts) => request('/pricing/items'  + (pricingQuery(opts) ? `?${pricingQuery(opts)}` : ''))
export const savePricingItem   = (id, body) => request(`/pricing/items/${id}`, { method: 'PATCH', body })
export const bulkDeletePricingItems = (ids) => request('/pricing/items/bulk-delete', { method: 'POST', body: { ids } })
export const getPricingReport  = (opts) => request('/pricing/report' + (pricingQuery(opts) ? `?${pricingQuery(opts)}` : ''))

// ── Competition capture ──────────────────────────────────────────────────────
export const getCompetitors        = (storeId) => request('/competitors' + (storeId ? `?storeId=${encodeURIComponent(storeId)}` : ''))
export const createCompetitor      = (body) => request('/competitors', { method: 'POST', body })
export const updateCompetitor      = (id, body) => request(`/competitors/${id}`, { method: 'PATCH', body })
export const deleteCompetitor      = (id) => request(`/competitors/${id}`, { method: 'DELETE' })
export const getCompetitorRetailers = () => request('/competitors/retailers')
export const addCompetitorRetailer  = (name) => request('/competitors/retailers', { method: 'POST', body: { name } })
export const getCompetitorReport   = (storeId) => request('/competitors/report' + (storeId ? `?storeId=${encodeURIComponent(storeId)}` : ''))

// Manager mobile dashboard rollup (today + 7-day heatmap, scope-aware).
export const getManagerOverview       = () => request('/manager/overview')

// Admin activity report — paginated task_record_events with optional date
// + user filters. Returns { events, total, limit, offset, has_more }.
export const adminListActivity = (params = {}) => {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v != null && v !== '') q.set(k, String(v))
  return request('/admin/activity' + (q.toString() ? `?${q}` : ''))
}

// ── Product Query board ───────────────────────────────────────────────
export const listProductQuestions   = ()        => request('/product-questions')
export const getProductQuestion     = (id)      => request(`/product-questions/${id}`)
export const createProductQuestion  = (body)    => request('/product-questions',           { method: 'POST',  body })
export const answerProductQuestion  = (id, b)   => request(`/product-questions/${id}/answers`, { method: 'POST',  body: b })
export const closeProductQuestion   = (id)      => request(`/product-questions/${id}`,     { method: 'PATCH', body: { status: 'closed' } })

export const adminListAreas   = () => request('/admin/areas')
export const adminCreateArea  = (area) => request('/admin/areas', { method: 'POST', body: area })
export const adminUpdateArea  = (id, updates) => request(`/admin/areas/${id}`, { method: 'PATCH', body: updates })

export const adminListUsers     = () => request('/admin/users')
export const adminCreateUser    = (user) => request('/admin/users', { method: 'POST', body: user })
export const adminUpdateUser    = (id, updates) => request(`/admin/users/${id}`, { method: 'PATCH', body: updates })
export const adminResetUserPin  = (id, pin) => request(`/admin/users/${id}/reset-pin`, { method: 'POST', body: { pin } })

export const adminListEmployees = () => request('/admin/employees')

// ── Stock Count Requests (Buying office → stores) ───────────────────────────
// Store side:
export const stockCountActive     = (storeId) => request(`/stock-count/active?storeId=${encodeURIComponent(storeId)}`)
export const saveStockCountLine   = (body)    => request('/stock-count/lines', { method: 'POST', body })
// Buying side:
export const stockCountRequests   = (all = false) => request(`/stock-count/requests${all ? '?all=1' : ''}`)
export const createStockCountRequest = (body) => request('/stock-count/requests', { method: 'POST', body })
export const setStockCountRequestStatus = (id, status) => request(`/stock-count/requests/${id}`, { method: 'PATCH', body: { status } })
export const stockCountReport     = (requestId) => request(`/stock-count/report?request_id=${encodeURIComponent(requestId)}`)

// ── Store tasks (Phase 9D + 9E) ─────────────────────────────────────────────

export const adminListTemplates   = () => request('/admin/task-templates')
export const adminCreateTemplate  = (tpl) => request('/admin/task-templates', { method: 'POST', body: tpl })
export const adminUpdateTemplate  = (id, updates) => request(`/admin/task-templates/${id}`, { method: 'PATCH', body: updates })
export const adminDeleteTemplate  = (id) => request(`/admin/task-templates/${id}`, { method: 'DELETE' })

export const getStoreTasksToday = ({ storeId } = {}) => {
  const q = new URLSearchParams()
  if (storeId) q.set('storeId', storeId)
  return request('/store-tasks/today' + (q.toString() ? `?${q}` : ''))
}
export const completeStoreTask  = (id, { photo_url, notes, answers } = {}) =>
  request(`/store-tasks/${id}/complete`, { method: 'PATCH', body: { photo_url, notes, answers } })
// Undo a mis-tapped completion. Keeps the answers — only the completion is
// undone — so a part-finished sweep can be carried on.
export const reopenStoreTask    = (id, reason) =>
  request(`/store-tasks/${id}/reopen`, { method: 'PATCH', body: { reason: reason || null } })
export const getStoreTaskStats  = ({ from, to, storeId } = {}) => {
  const q = new URLSearchParams()
  if (from)    q.set('from', from)
  if (to)      q.set('to', to)
  if (storeId) q.set('storeId', storeId)
  return request('/store-tasks/stats' + (q.toString() ? `?${q}` : ''))
}
export const generateStoreTasks = ({ date, storeId } = {}) =>
  request('/store-tasks/generate', { method: 'POST', body: { date, storeId } })

export const getStoreTaskReportRows = ({ from, to, storeId, template_id } = {}) => {
  const q = new URLSearchParams()
  if (from)        q.set('from', from)
  if (to)          q.set('to', to)
  if (storeId)     q.set('storeId', storeId)
  if (template_id) q.set('template_id', template_id)
  return request('/reports/store-tasks/json' + (q.toString() ? `?${q}` : ''))
}

// Unified expiry / Reduce-to-Clear overview (Task M records + store-task sweep
// lines). Returns { rows, summary, cols, headers }.
export const getExpiryOverview = ({ from, to, storeId } = {}) => {
  const q = new URLSearchParams()
  if (from)    q.set('from', from)
  if (to)      q.set('to', to)
  if (storeId) q.set('storeId', storeId)
  return request('/reports/expiry-overview' + (q.toString() ? `?${q}` : ''))
}
