/**
 * Cloudflare Pages Functions — catch-all handler for /api/*
 *
 * Env vars:
 *   SUPABASE_URL       wrangler.toml [vars]
 *   SUPABASE_ANON_KEY  Cloudflare Secret
 *   SESSION_SECRET     Cloudflare Secret
 */

// ── Supabase REST helper ────────────────────────────────────────────────────

// SUPABASE_ANON_KEY may hold the legacy JWT anon key (eyJ...) or one of the
// new non-JWT keys (sb_secret_... / sb_publishable_...). The new keys must be
// sent on `apikey` ONLY: in `Authorization: Bearer` Supabase tries to parse
// them as a JWT and rejects the request. So Bearer is added for JWTs only.
function sbBearer(key) {
  return typeof key === 'string' && key.startsWith('eyJ') ? { 'Authorization': `Bearer ${key}` } : {}
}

// ── Admin "Usage" cards: 5-minute server cache + Cloudflare helpers ──────────
// Workers keep module scope alive across requests on the same isolate, so a
// cached copy makes repeated Settings opens almost free. The Refresh button
// sends ?fresh=1 to skip it. The table-name query per D1 database is part of
// this cached copy, so it is not re-run on every open.
const USAGE_CACHE = {}
const USAGE_TTL_MS = 5 * 60 * 1000
function usageCacheGet(key, fresh) {
  if (fresh) return null
  const hit = USAGE_CACHE[key]
  return hit && (Date.now() - hit.at) < USAGE_TTL_MS ? hit.data : null
}
function usageCacheSet(key, data) { USAGE_CACHE[key] = { at: Date.now(), data }; return data }

function cfErrDetail(json, status) {
  return json?.errors?.[0] ? `${json.errors[0].code}: ${json.errors[0].message}` : `HTTP ${status}`
}
// Cloudflare REST GET (D1 list / get-database), scoped to this account only.
async function cfRest(env, pathPart) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}${pathPart}`,
    { headers: { 'Authorization': `Bearer ${env.CLOUDFLARE_API_TOKEN}` } })
  const json = await res.json().catch(() => null)
  return { ok: !!(res.ok && json?.success), status: res.status, json }
}
// Cloudflare GraphQL analytics POST. ok=true only when the query itself succeeded.
async function cfGraphQL(env, query, variables) {
  const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
      'Content-Type':  'application/json',
      'Accept':        'application/json'
    },
    body: JSON.stringify({ query, variables })
  })
  const json = await res.json().catch(() => null)
  return { ok: !!(res.ok && json && !json.errors), json, status: res.status }
}
// D1 table NAMES via the query endpoint. Reads sqlite_master only (a handful of
// rows) — it never counts or scans a table, so it does not spend the 5M/day read
// budget. Internal sqlite_ and _cf_ tables are left out.
async function cfD1TableNames(env, dbId) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/d1/database/${dbId}/query`,
    { method: 'POST',
      headers: { 'Authorization': `Bearer ${env.CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql: "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name" })
    })
  const json = await res.json().catch(() => null)
  if (!(res.ok && json?.success)) throw new Error(cfErrDetail(json, res.status))
  const rows = json.result?.[0]?.results || json.result?.results || []
  return rows.map(r => r.name)
}
// One plain sentence on what a D1 database holds.
function d1Description(name) {
  if (name === 'homesavers-archive') return 'The Department Check archive — older scan records and device logs moved out of the live database.'
  return 'A D1 database in this Cloudflare account.'
}

function sb(env) {
  const url = env.SUPABASE_URL
  const key = env.SUPABASE_ANON_KEY
  const headers = {
    'apikey':        key,
    ...sbBearer(key),
    'Content-Type':  'application/json',
    'Prefer':        'return=representation'
  }

  const buildQuery = (params) => {
    const q = new URLSearchParams()
    for (const [k, v] of Object.entries(params || {})) {
      if (Array.isArray(v)) v.forEach(item => q.append(k, item))
      else q.append(k, v)
    }
    return q
  }

  return {
    async select(table, params = {}) {
      const res = await fetch(`${url}/rest/v1/${table}?${buildQuery(params)}`, { headers })
      if (!res.ok) throw new Error(await res.text())
      return res.json()
    },
    // Like select, but also returns the total row count via PostgREST's
    // Content-Range header. Used by paginated endpoints to fill the UI's
    // "Showing N of M" indicator without a second query.
    // countMode: 'exact' (real COUNT — accurate but scans the whole match set),
    // or 'estimated' (exact for small sets, planner estimate for large ones —
    // avoids statement timeouts on big tables). Default stays 'exact'.
    async selectPage(table, params = {}, countMode = 'exact') {
      const res = await fetch(`${url}/rest/v1/${table}?${buildQuery(params)}`, {
        headers: { ...headers, Prefer: `count=${countMode}` }
      })
      if (!res.ok) throw new Error(await res.text())
      const rows  = await res.json()
      const range = res.headers.get('content-range') || ''
      // Format: "0-99/1234" or "*/0"
      const totalStr = range.split('/')[1]
      const total    = totalStr && totalStr !== '*' ? Number(totalStr) : rows.length
      return { rows, total }
    },
    async insert(table, body) {
      const res = await fetch(`${url}/rest/v1/${table}`, {
        method: 'POST', headers, body: JSON.stringify(body)
      })
      if (!res.ok) throw new Error(await res.text())
      return res.json()
    },
    // Upsert: insert rows, merging duplicates on the given conflict columns
    // (comma-separated, matching a unique constraint/index on the table).
    async upsert(table, body, onConflict) {
      const res = await fetch(`${url}/rest/v1/${table}?on_conflict=${onConflict}`, {
        method: 'POST',
        headers: { ...headers, Prefer: 'return=representation,resolution=merge-duplicates' },
        body: JSON.stringify(body)
      })
      if (!res.ok) throw new Error(await res.text())
      return res.json()
    },
    async update(table, filterParams, body) {
      const res = await fetch(`${url}/rest/v1/${table}?${buildQuery(filterParams)}`, {
        method: 'PATCH', headers, body: JSON.stringify(body)
      })
      if (!res.ok) throw new Error(await res.text())
      return res.json()
    },
    async remove(table, filterParams) {
      const res = await fetch(`${url}/rest/v1/${table}?${buildQuery(filterParams)}`, {
        method: 'DELETE', headers
      })
      if (!res.ok) throw new Error(await res.text())
      return res.json()
    },
    async rpc(fn, body) {
      const res = await fetch(`${url}/rest/v1/rpc/${fn}`, {
        method: 'POST', headers, body: JSON.stringify(body)
      })
      if (!res.ok) throw new Error(await res.text())
      return res.json()
    }
  }
}

async function verifyPin(db, hash, pin) {
  const [row] = await db.rpc('verify_pin', { hash, pin })
  return row?.result === true
}

// ── Session tokens ──────────────────────────────────────────────────────────

const STORE_TOKEN_HOURS      = 24
const BACKOFFICE_TOKEN_HOURS = 12

const b64urlEncode = (bytes) =>
  btoa(String.fromCharCode(...bytes)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')

const b64urlDecode = (str) => {
  const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : ''
  return Uint8Array.from(atob((str + pad).replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))
}

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'])
}

async function signToken(payload, secret) {
  const enc  = new TextEncoder()
  const body = b64urlEncode(enc.encode(JSON.stringify(payload)))
  const sig  = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(body))
  return `${body}.${b64urlEncode(new Uint8Array(sig))}`
}

async function verifyTokenSig(token, secret) {
  if (!token || typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  try {
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret),
      b64urlDecode(parts[1]), new TextEncoder().encode(parts[0]))
    if (!ok) return null
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])))
    if (payload.exp && Date.now() > payload.exp) return null
    return payload
  } catch { return null }
}

async function authenticate(request, env) {
  const auth  = request.headers.get('Authorization') || ''
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null
  return verifyTokenSig(token, env.SESSION_SECRET)
}

// ── Role helpers ───────────────────────────────────────────────────────────
// Role keys: sales_assistant · supervisor · assistant_store_manager ·
// store_manager · area_manager · support_admin · buying_manager ·
// buying_head · admin.
// Bumped by hand when a deploy needs to be verifiable from outside; returned
// by the public GET /ping so `curl .../api/ping` says which build is live.
const API_REVISION   = '2026-12-09-hpi-pricing-v3'

const STORE_ROLES    = ['sales_assistant', 'supervisor', 'assistant_store_manager', 'store_manager']
const BO_ROLES       = ['area_manager', 'support_admin', 'buying_manager', 'buying_head', 'admin']
const ADMIN_ROLES    = ['admin', 'buying_manager', 'buying_head']
// The head-office roles that review and answer HO task records. ADMIN_ROLES
// plus support_admin, whose whole job is that queue. Mirrors
// TASK_REVIEWER_ROLES in client/src/lib/roles.js (kept in sync by hand).
// Note this is NOT BO_ROLES: area_manager is a back-office login but is not a
// reviewer, so anything reviewer-only must use this list.
const REVIEWER_ROLES = [...ADMIN_ROLES, 'support_admin']
// Manager dashboard — anyone above shop-floor level. Same set as BO_ROLES
// plus store_manager + assistant_store_manager so an in-store manager can
// see their own store's rollup on their phone.
const MANAGER_ROLES  = ['store_manager', 'assistant_store_manager', ...BO_ROLES]
const TASK_CREATORS  = ['store_manager', 'buying_manager', 'area_manager', 'buying_head', 'admin']

// Single role per user. The legacy `roles text[]` column on users is
// no longer read or written; it stays in the schema until a cleanup
// migration.
function hasRole(s, allowed) {
  return !!s && !!s.role && allowed.includes(s.role)
}

function isBackOffice(s)   { return hasRole(s, BO_ROLES) }
function isAdminRole(s)    { return hasRole(s, ADMIN_ROLES) }
function isReviewerRole(s) { return hasRole(s, REVIEWER_ROLES) }
function isManagerRole(s)  { return hasRole(s, MANAGER_ROLES) }
// Strict "admin" role only — used for top-of-stack stats like the capacity
// meters that buying_manager (also in ADMIN_ROLES) shouldn't see.
function isOnlyAdmin(s)    { return !!s && s.role === 'admin' }
function canCreateTasks(s) { return hasRole(s, TASK_CREATORS) }

// ── Who may set which task_records.status via PATCH /task-records/:id ──────
// Until this existed, the endpoint applied any status the caller sent (once
// scoped to their store) with no role check at all -- the client-side
// buttons were the only thing stopping a store session from PATCHing
// {status:'completed'} directly. Values here mirror the CURRENT client
// gating (the source of intent), not a redesign:
//   completed / no_change_needed -> BO_ROLES (support_admin/buying_manager/
//     buying_head/admin/area_manager). Reports.jsx's `isBO` was always this;
//     TaskRecordList.jsx used to exclude area_manager for the same action --
//     unified 2026-09-11 (area managers already get back-office login
//     treatment in every other respect, so they now count as back office
//     here too, not store-like).
//   store_completed / cleared -> STORE_ROLES only (no longer + area_manager,
//     following the same unification -- TaskRecordList.jsx's markCleared no
//     longer offers this button to an area manager either). `cleared` here
//     only covers the single-record PATCH path; back office clears through
//     the separate, already-scoped /task-records/bulk-clear endpoint,
//     untouched by this.
// 'pending' is deliberately ABSENT: reverting to Pending only ever goes
// through POST /task-records/:id/reverse-status, which has its own stricter
// admin-or-own-action check and resets marked_for_deletion correctly.
// Allowing 'pending' here too would let anyone bypass that check with a
// plain PATCH -- so it's rejected below regardless of role, admin included.
// The 12th digit of a UPC-A, computed from the first eleven: positions 1,3,5…
// are summed and tripled, positions 2,4,6… are summed, and the check digit is
// whatever brings the total to the next multiple of ten. Deterministic — there
// is exactly one valid check digit for any eleven digits. Used to recover
// scans from handhelds set not to transmit it (see /alt-barcodes/lookup).
function upcaCheckDigit(eleven) {
  let odd = 0, even = 0
  for (let i = 0; i < 11; i++) {
    const n = eleven.charCodeAt(i) - 48
    if (i % 2 === 0) odd += n
    else             even += n
  }
  return String((10 - ((odd * 3 + even) % 10)) % 10)
}

// D1 daily read cap (2026-12-08). The Cloudflare account allows 5,000,000 D1
// rows read per day (UTC) and then BLOCKS every D1 read until midnight -- it hit
// that on 2026-12-07. Every D1 read this app makes goes through d1All(): it
// refuses once today's counted total (Supabase d1_usage_daily) passes the cap,
// and adds each query's meta.rows_read after it runs. The cap leaves room for
// one large query plus the archiver Worker and anything else on the account.
const D1_DAILY_READ_CAP = 3_000_000
class D1BudgetError extends Error {}
async function d1All(db, stmt) {
  let used = 0
  try { used = Number(await db.rpc('d1_usage_today', {})) || 0 } catch { /* counter down: allow */ }
  if (used >= D1_DAILY_READ_CAP) {
    throw new D1BudgetError('Older records are paused until 00:00 UTC (daily archive read limit reached).')
  }
  const res = await stmt.all()
  try { await db.rpc('d1_usage_add', { p_rows: Number(res?.meta?.rows_read) || 0 }) } catch { /* ignore */ }
  return res
}

// Resolve a scanned code to its alt_barcodes row + nested price, exactly as the
// GET /scan/lookup endpoint does. Extracted so /scan/lookup AND the merged
// POST /task-records enrichment share ONE implementation -- a store scan's
// lookup and its save must resolve a barcode identically, and two copies of
// this three-step fallback (barcode_no -> UPC-A recovery -> ean_barcode) would
// drift. Returns the alt row with `price` nested and `recovered_from` set when
// a dropped UPC-A check digit was restored, or null when nothing matches.
async function resolveScan(db, rawBarcode) {
  const scanned = String(rawBarcode || '').trim()
  if (!scanned) return null
  const ALT_COLS = 'barcode_no,ean_barcode,item_name,supl_id,supplier_code,item_status,barcode_status'
  const selectAlt = (code) => db.select('alt_barcodes', {
    select: ALT_COLS,
    barcode_no: `eq.${code}`,
    order: 'barcode_status.asc,item_status.asc',
    limit: '1'
  })

  let [alt] = await selectAlt(scanned)
  let recoveredFrom = null

  // Handhelds that drop the 12th UPC-A check digit: an 11-digit code is never a
  // valid retail barcode, and the missing digit is arithmetically determined,
  // so there is exactly one candidate. Accepted only if it actually exists.
  if (!alt && /^[0-9]{11}$/.test(scanned)) {
    const [recovered] = await selectAlt(scanned + upcaCheckDigit(scanned))
    if (recovered) { alt = recovered; recoveredFrom = scanned }
  }

  // Products with no real barcode, keyed on the shelf ticket by ean_barcode.
  // Tried last so a genuine barcode_no match always wins; no recovered_from --
  // the scanned value is correct and stays in barcode_no as-is.
  if (!alt) {
    [alt] = await db.select('alt_barcodes', {
      select: ALT_COLS,
      ean_barcode: `eq.${scanned}`,
      order: 'barcode_status.asc,item_status.asc',
      limit: '1'
    })
  }

  if (!alt) return null
  let price = null, promo = null
  if (alt.ean_barcode) {
    const code = String(alt.ean_barcode).trim()
    // The live promotion runs alongside the price query, so it adds no wait.
    // In date today (Irish time); one per product -- if the file ever has two,
    // the most recently started wins. A failed promo query never breaks a scan.
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Dublin' })
    const [prices, promos] = await Promise.all([
      db.select('prices', {
        select: 'ean_barcode,item_group,item_subgrp_id,product_type,sale_rate,was_sale_rate',
        ean_barcode: `eq.${code}`,
        limit: '1'
      }),
      db.select('promotions', {
        select: 'promo_id,promo_name,offer_qty,offer_price,offer_type',
        product_id: `eq.${code}`,
        start_date: `lte.${today}`,
        end_date: `gte.${today}`,
        order: 'start_date.desc',
        limit: '1'
      }).catch(() => []),
    ])
    price = prices[0] || null
    promo = promos[0] || null
  }
  return { ...alt, price, promo, recovered_from: recoveredFrom }
}

// Codes a raw scan may really be, for scans that do not resolve as typed.
// Each is only kept if it resolves (resolvePrefixedScan), so a wrong guess
// costs a lookup, never a wrong product.
//  - Reduced stickers: "RB" + a 1-2 digit tier + the real code. The client
//    already strips "RB1"; this also covers RB2-RB9 and two-digit tiers
//    (RB208-03-085-00C -> 08-03-085-00C, RB25163339 -> 163339).
//  - Anything in front of a barcode: keyboard text ("Mm", "I'm", "The"),
//    a "]C1" scanner symbology prefix, stray symbols. Only when what is left
//    is a plain 6-16 digit barcode or a 2-2-3-2 product code.
function prefixedScanCandidates(raw) {
  const s = String(raw || '').trim()
  const rb = /^RB([0-9])(.+)$/i.exec(s)
  if (rb) {
    const out = [rb[2].trim()]
    if (/^[0-9]/.test(rb[2]) && rb[2].length > 1) out.push(rb[2].slice(1).trim())
    return out.filter(Boolean)
  }
  if (s.includes('/')) return []   // a scanned link, never a product
  const rest = s.replace(/^\]C1/, '').replace(/^[^0-9]+/, '').trim()
  if (rest && rest !== s && (/^[0-9]{6,16}$/.test(rest) || /^[0-9]{2}-[0-9]{2}-[0-9]{3}-[0-9]{2}[A-Z]?$/i.test(rest))) {
    return [rest]
  }
  return []
}

async function resolvePrefixedScan(db, raw) {
  for (const code of prefixedScanCandidates(raw)) {
    const hit = await resolveScan(db, code)
    if (hit) return { lookup: hit, code: hit.recovered_from ? hit.barcode_no : code }
  }
  return null
}

// "DD-MM-YYYY HH:MM:SS" in Irish time. Used for the Price Intelligence batch
// name ("Scanner 09-12-2026 14:30:00").
function fmtDublinStamp(d) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Dublin', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(d)
  const g = (t) => (parts.find(p => p.type === t) || {}).value || '00'
  return `${g('day')}-${g('month')}-${g('year')} ${g('hour')}:${g('minute')}:${g('second')}`
}

// When a record was actually scanned, as reported by the device.
//
// created_at is stamped server-side at insert, so anything that went through
// the offline outbox lands timestamped at RECONNECT rather than at the moment
// the shelf was walked — which misreports the audit. HS Wicklow Abbey St shows
// a 0.44s median gap between Department Checks and Tullamore 1.06s; those are
// drain bursts, not scanning. A client may send scanned_at to say when the
// trigger was really pulled.
//
// Only trusted within a sane window, since it is client-supplied: no further
// ahead than a little clock skew, and no older than the retention window.
// Anything outside that, or unparseable, falls back to the server clock.
function resolveScanTime(raw, fallbackIso) {
  if (typeof raw !== 'string' || !raw) return fallbackIso
  const t = Date.parse(raw)
  if (!Number.isFinite(t)) return fallbackIso
  const nowMs = Date.parse(fallbackIso)
  if (t > nowMs + 5 * 60 * 1000)       return fallbackIso   // future — bad device clock
  if (t < nowMs - 30 * 24 * 3600_000)  return fallbackIso   // implausibly old
  return new Date(t).toISOString()
}

const STATUS_SETTERS = {
  completed:         BO_ROLES,
  no_change_needed:  BO_ROLES,
  store_completed:   STORE_ROLES,
  cleared:           STORE_ROLES,
}

function buildSessionForUser(_db, user) {
  return {
    user_id:                user.id,
    username:               user.username,
    display_name:           user.display_name,
    role:                   user.role,
    all_stores:             !!user.all_stores,
    store_ids:              Array.isArray(user.store_ids) ? user.store_ids : [],
    area_ids:               Array.isArray(user.area_ids)  ? user.area_ids  : [],
    can_access_hq_tasks:    user.can_access_hq_tasks    !== false,
    can_access_store_tasks: user.can_access_store_tasks !== false,
    // Legacy fields kept so any code still reading them keeps working.
    storeId: Array.isArray(user.store_ids) && user.store_ids.length === 1 ? user.store_ids[0] : null,
    mode:    STORE_ROLES.includes(user.role) ? 'store' : 'backoffice'
  }
}

// Resolve the session's store scope to a concrete set of store IDs.
// Returns null = no filter (admin / all_stores user).
// Returns [] = no stores at all (user shouldn't see anything).
async function scopedStoreIds(db, session) {
  if (!session) return []
  if (session.all_stores || isAdminRole(session)) return null
  const set = new Set(Array.isArray(session.store_ids) ? session.store_ids : [])
  if (Array.isArray(session.area_ids) && session.area_ids.length) {
    const stores = await db.select('stores', {
      select: 'id', area_id: `in.(${session.area_ids.join(',')})`, is_active: 'eq.true'
    })
    for (const s of stores) set.add(s.id)
  }
  return [...set]
}

function userCanAccessHQTasks(s)    { return !!s && (s.can_access_hq_tasks    !== false || isAdminRole(s)) }
function userCanAccessStoreTasks(s) { return !!s && (s.can_access_store_tasks !== false || isAdminRole(s)) }

// ── Message audiences ──────────────────────────────────────────────────────
// A record message can be restricted to a role group. 'all' (the default and
// every pre-existing row) keeps the original store<->BO, scope-gated behaviour.
// 'backoffice'    → only REVIEWER_ROLES (HQ minus area_manager).
// 'area_managers' → only area_manager.
// Either restricted kind is ALSO visible to the message's own author and to a
// named recipient, so a cross-group note ("both directions") still shows up for
// the person who sent it. recipient_id is a visibility carve-out + a display
// hint; it does NOT narrow the audience.
const MSG_AUDIENCES = ['all', 'backoffice', 'area_managers']

function audienceGroupRoles(audience) {
  if (audience === 'backoffice')    return REVIEWER_ROLES
  if (audience === 'area_managers') return ['area_manager']
  return null   // 'all' is not a role group
}

// Can this session post to this audience? Store logins are 'all' only; any
// back-office login (incl. area_manager) may post to either restricted group
// as well as 'all'.
function canPostAudience(session, audience) {
  if (audience === 'all') return true
  if (!MSG_AUDIENCES.includes(audience)) return false
  return isBackOffice(session)
}

// Row-level read: is this message row visible to the session? `row` needs
// audience, author_id, recipient_id.
function msgVisibleTo(session, row) {
  const aud = row.audience || 'all'
  if (aud === 'all') return true            // caller still applies store scope
  if (row.author_id && session.user_id && row.author_id === session.user_id) return true
  if (row.recipient_id && session.user_id && row.recipient_id === session.user_id) return true
  return hasRole(session, audienceGroupRoles(aud) || [])
}

// Which per-side read/dismiss flag suffix this session uses for a row of the
// given audience: 'store' | 'bo' | 'am'.
function msgSide(session, audience) {
  if (audience === 'backoffice')    return 'bo'
  if (audience === 'area_managers') return 'am'
  return STORE_ROLES.includes(session.role) ? 'store' : 'bo'
}

// Append-only audit log writer. Records every transition of
// task_records.status (creation -> pending, HO completion, store
// clearing, bulk reviews). Best-effort -- a write failure does not
// abort the main operation; we just log to the Worker console.
function taskEventRow({ record_id, from_status, to_status, session, note }) {
  return {
    record_id,
    from_status:  from_status || null,
    to_status,
    by_user_id:   session?.user_id || null,
    by_user_name: session?.display_name || session?.username || 'unknown',
    note:         note || null
  }
}

// Non-status activity: a pricing move, a note edit, a message. Deliberately a
// separate helper so a caller cannot accidentally emit one that looks like a
// status transition -- to_status stays NULL, which is exactly what keeps it out
// of the reverse-status gates above.
function activityEventRow({ record_id, event_type, session, field, old_value, new_value, note }) {
  return {
    record_id,
    event_type,
    from_status:  null,
    to_status:    null,
    field:        field     || null,
    old_value:    old_value == null ? null : String(old_value).slice(0, 500),
    new_value:    new_value == null ? null : String(new_value).slice(0, 500),
    by_user_id:   session?.user_id || null,
    by_user_name: session?.display_name || session?.username || 'unknown',
    note:         note || null
  }
}

// Best-effort, like the status writer: the history must never fail the thing the
// user actually asked for.
async function writeActivityEvent(db, args) {
  try {
    await db.insert('task_record_events', activityEventRow(args))
  } catch (e) {
    console.warn('[audit] activity event write failed:', e?.message || e)
  }
}

async function writeTaskEvent(db, args) {
  try {
    await db.insert('task_record_events', taskEventRow(args))
  } catch (e) {
    console.warn('[audit] task_record_events write failed:', e?.message || e)
  }
}

// Bulk variant — ONE insert per chunk instead of one per record.
//
// The bulk review/clear handlers used to await writeTaskEvent() inside a loop,
// so a 1,000-record clear issued 1,000 sequential subrequests. A Cloudflare
// Worker is capped at 50 subrequests per request, so everything past the cap
// threw — and the catch above swallowed each failure as a console.warn. The
// status update itself succeeded (that is a single query), so records showed as
// cleared while ~77% of their audit events were silently missing. Seen live:
// Mullingar's 26 Aug batch logged 242 of 1,052 clears.
//
// Chunked so one enormous selection can't produce a single oversized payload;
// 1,000 events now cost 2 subrequests instead of 1,000.
async function writeTaskEvents(db, rows) {
  if (!rows || !rows.length) return
  const CHUNK = 500
  for (let i = 0; i < rows.length; i += CHUNK) {
    const slice = rows.slice(i, i + CHUNK)
    try {
      await db.insert('task_record_events', slice)
    } catch (e) {
      // Still best-effort: the audit trail must never fail the operation the
      // user actually asked for. But log enough to notice it happening.
      console.warn(`[audit] bulk write failed for ${slice.length} event(s):`, e?.message || e)
    }
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } })

const err = (msg, status = 400) => json({ error: msg }, status)

// Format an ISO timestamp as DD/MM/YYYY HH:MM:SS in Irish local time, for reports.
function fmtReportDate(iso) {
  if (!iso) return ''
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Dublin',
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }).formatToParts(new Date(iso))
    const g = t => parts.find(p => p.type === t)?.value || ''
    return `${g('day')}/${g('month')}/${g('year')} ${g('hour')}:${g('minute')}:${g('second')}`
  } catch { return iso }
}

// Turn a task_records.details JSON blob into a readable "Label: value" string
// for the report. Empty / missing → blank (not "{}").
const DETAILS_LABELS = {
  reason_code: 'Reason', current_price: 'Current price', shelf_price: 'Shelf price',
  till_price: 'Till price', printed_price: 'Printed price', sale_rate: 'Selling price',
  item_group: 'Category', promotion_price: 'Promo price', promotion_desc: 'Promotion',
  correct_uom: 'Correct UOM', correct_description: 'Correct description',
  bottle_size: 'Bottle size', units_per_pack: 'Units per pack', deposit: 'Deposit'
}
function fmtDetails(d) {
  if (!d || typeof d !== 'object') return ''
  const parts = []
  for (const [k, v] of Object.entries(d)) {
    if (v === null || v === undefined || v === '') continue
    // Category (item_group) is shown as the bare value, with no "Category:" label.
    if (k === 'item_group') { parts.push(String(v)); continue }
    const label = DETAILS_LABELS[k] || k.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
    parts.push(`${label}: ${v}`)
  }
  return parts.join('; ')
}

// Days between a Task M record's expiry date and the day it was raised. Hoisted
// to module scope so the live export and the D1 archive read share ONE
// definition: they produce the same report and a user concatenates their rows,
// so any drift between two copies would show up as the same column computed two
// different ways either side of the retention cutoff.
function daysToExpiry(exp, createdIso) {
  if (!exp || !/^\d{4}-\d{2}-\d{2}$/.test(exp)) return ''
  const e = Date.parse(exp + 'T00:00:00Z')
  const c = Date.parse(String(createdIso || '').slice(0, 10) + 'T00:00:00Z')
  return (isNaN(e) || isNaN(c)) ? '' : String(Math.round((e - c) / 86400000))
}

// Shared by GET /pricing/items and GET /pricing/report so the on-screen grid
// and the Excel export always agree on what "the current filter" means.
// pricing_items has no top-level task_type/record-date columns — both live
// inside the JSONB `record` snapshot — so this filters in JS after the fetch
// rather than at the PostgREST layer. Fine at this table's scale (the same
// handlers already do an unbounded fetch + JS .map() today).
function filterPricingItems(items, { task_type, from, to } = {}) {
  const wanted = (task_type || '').split(',').map(s => s.trim()).filter(Boolean)
  // Explicit Z — a bare "YYYY-MM-DDTHH:MM:SS" parses in the runtime's local
  // timezone, which happens to be UTC on Workers but shouldn't be relied on
  // implicitly (bit this exact way in local testing under Europe/Dublin BST).
  const fromTs = from ? new Date(`${from}T00:00:00.000Z`).getTime()   : null
  const toTs   = to   ? new Date(`${to}T23:59:59.999Z`).getTime()     : null
  if (!wanted.length && fromTs == null && toTs == null) return items
  return items.filter(it => {
    if (wanted.length && !wanted.includes(it.record?.task_type)) return false
    const recTs = it.record?.created_at ? new Date(it.record.created_at).getTime() : null
    if (fromTs != null && (recTs == null || recTs < fromTs)) return false
    if (toTs   != null && (recTs == null || recTs > toTs))   return false
    return true
  })
}

// ── Store task period helpers (Phase 9E) ─────────────────────────────────
// period_key formats: '2026-05-17' daily · '2026-W21' weekly ·
// '2026-05' monthly · '2026' yearly · 'once_<template_id>' once-off.
function isoWeek(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()))
  const dayNum = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil((((d - yearStart) / 86400000) + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
}
function periodKeyFor(template, date) {
  const iso = date.toISOString().slice(0, 10)
  switch (template.frequency) {
    case 'daily':    return iso
    case 'weekly':   return isoWeek(date)
    case 'monthly':  return iso.slice(0, 7)
    case 'yearly':   return iso.slice(0, 4)
    case 'once_off': return `once_${template.id}`
    default:         return iso
  }
}
// The period keys that are "current" on a given date — one per frequency.
// An instance stays open for the whole of its period, so a weekly task raised
// on Monday is still actionable on Friday. (Before this, the task list matched
// on due_date = today, which is the day the instance happened to be generated,
// so anything other than a daily task vanished after one day and could never be
// re-created — the UNIQUE (template, store, period_key) row already existed.)
// once_off has no calendar period; it is handled separately by its key prefix.
function currentPeriodKeys(date) {
  const iso = date.toISOString().slice(0, 10)
  return [iso, isoWeek(date), iso.slice(0, 7), iso.slice(0, 4)]
}

// The last day of an instance's period, i.e. its real deadline, as YYYY-MM-DD.
// due_date is only the day the instance was generated (the Monday, the 1st, ...).
// Once-offs have no calendar deadline and return ''.
function periodEnd(key) {
  const k = String(key || '')
  let m
  if (/^\d{4}-\d{2}-\d{2}$/.test(k)) return k
  if ((m = k.match(/^(\d{4})-W(\d{2})$/))) {
    const jan4 = Date.UTC(+m[1], 0, 4)
    const week1Monday = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * 86400000
    return new Date(week1Monday + ((+m[2] - 1) * 7 + 6) * 86400000).toISOString().slice(0, 10)
  }
  if ((m = k.match(/^(\d{4})-(\d{2})$/))) return new Date(Date.UTC(+m[1], +m[2], 0)).toISOString().slice(0, 10)
  if (/^\d{4}$/.test(k)) return `${k}-12-31`
  return ''
}

// PostgREST filter: instances a store should see today — either the instance's
// period covers today, or it is a once-off that still has not been done.
// Written as separate eq. terms rather than one in.(…) because a nested
// in.(a,b,c) inside or=(…) leans on PostgREST's paren/comma parsing; this form
// has no nested parentheses and cannot be mis-parsed.
function openTodayFilter(date) {
  const terms = currentPeriodKeys(date).map(k => `period_key.eq.${k}`)
  terms.push('and(period_key.like.once*,status.eq.pending)')
  return `(${terms.join(',')})`
}

// PostgREST filter: pending instances whose period has already ENDED, i.e. every
// pending row that is not in one of today's periods and is not a once-off.
function endedPeriodFilter(date) {
  const terms = currentPeriodKeys(date).map(k => `period_key.neq.${k}`)
  terms.push('period_key.not.like.once*')
  return `(${terms.join(',')})`
}

function templateAppliesToStore(template, store) {
  switch (template.applies_to) {
    case 'all':    return true
    case 'area':   return Array.isArray(template.area_ids)  && template.area_ids.includes(store.area_id)
    case 'stores':
    case 'one':    return Array.isArray(template.store_ids) && template.store_ids.includes(store.id)
    default:       return false
  }
}

// Active in time? start_at/end_at form an optional window; null means open.
function templateActiveOnDate(template, date) {
  if (template.start_at && new Date(template.start_at) > date) return false
  if (template.end_at   && new Date(template.end_at)   < date) return false
  return true
}

// Does this template target the current logged-in user? Three rules:
//   - assigned_to_user_ids contains my user_id (explicit pick), OR
//   - assigned_to_roles array contains my role, OR
//   - legacy assigned_to_role matches my role or is 'all'.
function templateTargetsUser(template, session) {
  if (!session) return false
  if (Array.isArray(template.assigned_to_user_ids) && session.user_id && template.assigned_to_user_ids.includes(session.user_id)) return true
  if (Array.isArray(template.assigned_to_roles) && template.assigned_to_roles.length && template.assigned_to_roles.includes(session.role)) return true
  const role = template.assigned_to_role || 'all'
  return role === 'all' || role === session.role
}

// Lazy generator — called by /store-tasks/today. Reads active templates,
// figures out which ones apply to this store for the given date's period
// keys, and inserts any missing instances. Idempotent thanks to the
// UNIQUE (template_id, store_id, period_key) constraint.
async function ensureInstancesExist(db, env, storeId, date) {
  const [store] = await db.select('stores', { select: 'id,area_id', id: `eq.${storeId}`, limit: '1' })
  if (!store) return 0

  const templates = await db.select('store_task_templates', {
    select: 'id,frequency,applies_to,area_ids,store_ids,is_active,start_at,end_at',
    is_active: 'eq.true'
  })
  const dueIso = date.toISOString().slice(0, 10)
  const toInsert = []
  for (const t of templates) {
    if (!templateAppliesToStore(t, store)) continue
    if (!templateActiveOnDate(t, date))    continue
    toInsert.push({
      template_id: t.id,
      store_id:    store.id,
      period_key:  periodKeyFor(t, date),
      due_date:    dueIso,
      status:      'pending'
    })
  }
  if (!toInsert.length) return 0

  // Upsert ignoring conflicts on (template_id, store_id, period_key).
  const upsertRes = await fetch(`${env.SUPABASE_URL}/rest/v1/store_task_instances?on_conflict=template_id,store_id,period_key`, {
    method: 'POST',
    headers: {
      'apikey':        env.SUPABASE_ANON_KEY,
      ...sbBearer(env.SUPABASE_ANON_KEY),
      'Content-Type':  'application/json',
      'Prefer':        'return=representation,resolution=ignore-duplicates'
    },
    body: JSON.stringify(toInsert)
  })
  if (!upsertRes.ok) return 0
  const written = await upsertRes.json()
  return Array.isArray(written) ? written.length : 0
}

// ── Router ──────────────────────────────────────────────────────────────────

// ── Auto-cleanup (C5/C6) ──────────────────────────────────────────────────
// Runs record + photo cleanup in the background after a back-office login.
// Called via ctx.waitUntil() so it never blocks or delays the login response.
// Reads retention settings from app_settings; updates last_auto_cleanup_at
// when done so it only fires once per ~23 hours.
// Delete task-photos objects with one request per 1,000 paths rather than one
// per file: a Worker may make only 50 subrequests, so a per-file loop failed as
// soon as a delete touched ~25 records with photos.
async function deleteStoragePaths(env, paths) {
  const unique = [...new Set(paths.filter(Boolean))]
  let deleted = 0, failed = 0
  for (let i = 0; i < unique.length; i += 1000) {
    const chunk = unique.slice(i, i + 1000)
    const res = await fetch(`${env.SUPABASE_URL}/storage/v1/object/task-photos`, {
      method:  'DELETE',
      headers: {
        'apikey':        env.SUPABASE_ANON_KEY,
        ...sbBearer(env.SUPABASE_ANON_KEY),
        'Content-Type':  'application/json'
      },
      body: JSON.stringify({ prefixes: chunk })
    }).catch(() => null)
    if (res?.ok) {
      const body = await res.json().catch(() => null)
      deleted += Array.isArray(body) ? body.length : chunk.length
    } else {
      failed += chunk.length
    }
  }
  return { deleted, failed }
}

async function runAutoCleanup(db, env) {
  try {
    // Stamp first so concurrent workers don't double-fire.
    const now = new Date().toISOString()
    // Upsert last_auto_cleanup_at before running so concurrent workers don't double-fire.
    await fetch(`${env.SUPABASE_URL}/rest/v1/app_settings?on_conflict=key`, {
      method:  'POST',
      headers: {
        'apikey': env.SUPABASE_ANON_KEY, ...sbBearer(env.SUPABASE_ANON_KEY),
        'Content-Type': 'application/json', 'Prefer': 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify({ key: 'last_auto_cleanup_at', value: now, updated_at: now })
    })

    const storageBase = `${env.SUPABASE_URL}/storage/v1/object/public/task-photos/`
    // Collect all photo paths during this run and issue ONE bulk-delete at the
    // end. Deleting files one-by-one inside a loop counts as one subrequest per
    // file; Cloudflare Workers caps at 50 subrequests per invocation, so a busy
    // day with 30+ photo records would throw. The Supabase bulk-delete endpoint
    // accepts any number of paths in a single request.
    const photoPathsToDelete = []
    const extractPath = (url) => url?.startsWith(storageBase) ? url.slice(storageBase.length) : null

    // 1 — Determine which records are due for deletion.
    const [recSetting] = await db.select('app_settings', { select: 'value', key: 'eq.scan_record_retention_days' })
    const recDays   = Math.max(1, Number(recSetting?.value || 21))
    const recCutoff = new Date(Date.now() - recDays * 86400000).toISOString()

    // M19: collect photos from doomed records BEFORE removing the rows so we
    // never orphan storage files (photos can't be found once the record is gone).
    const doomed = await db.select('task_records', {
      select:      'photo_product_url,photo_barcode_url',
      status:      'in.(cleared,store_completed)',
      updated_at:  `lt.${recCutoff}`,
      d1_copied_at: 'not.is.null'
    })
    for (const r of doomed) {
      for (const u of [r.photo_product_url, r.photo_barcode_url]) {
        const p = extractPath(u); if (p) photoPathsToDelete.push(p)
      }
    }

    // 2 — Now safe to delete the records. Same archive guard as the select above.
    await db.remove('task_records', {
      status:      'in.(cleared,store_completed)',
      updated_at:  `lt.${recCutoff}`,
      d1_copied_at: 'not.is.null'
    })

    // 2a — Purge task_record_events whose parent records have been deleted.
    await db.remove('task_record_events', { at: `lt.${recCutoff}` })

    // 3 — Collect remaining old photos by age (catch-all for orphans).
    const [photoSetting] = await db.select('app_settings', { select: 'value', key: 'eq.photo_retention_days' })
    const photoDays = Math.max(1, Number(photoSetting?.value || 21))
    const oldPhotos = await db.rpc('list_old_photos', { days: photoDays })
    for (const o of (oldPhotos || [])) {
      if (o.name) photoPathsToDelete.push(o.name)
    }

    // 4 — Product Query board cleanup; collect photos before rows are deleted.
    const [pqSetting] = await db.select('app_settings', { select: 'value', key: 'eq.product_query_retention_days' })
    const pqDays   = Math.max(1, Number(pqSetting?.value || 21))
    const pqCutoff = new Date(Date.now() - pqDays * 86400000).toISOString()
    const doomedQ  = await db.select('product_questions', { select: 'id,photo_url', created_at: `lt.${pqCutoff}` })
    if (doomedQ.length) {
      const inList = `in.(${doomedQ.map(q => q.id).join(',')})`
      const answers = await db.select('product_question_answers', { select: 'photo_url', question_id: inList })
      await db.remove('product_question_answers', { question_id: inList })
      await db.remove('product_questions',        { id: inList })
      for (const u of [...doomedQ.map(q => q.photo_url), ...answers.map(a => a.photo_url)]) {
        const p = extractPath(u); if (p) photoPathsToDelete.push(p)
      }
    }

    await deleteStoragePaths(env, photoPathsToDelete)
    // Store task instances are not handled here. Marking missed and the 90-day
    // purge both run nightly in pg_cron (mark_missed_store_task_instances,
    // purge_store_task_instances): the purge never completed from this
    // background task, which runs on the free plan's 10 ms CPU budget, and a
    // due_date-based missed-marking hid open weekly/monthly/yearly tasks.

  } catch (e) {
    // Best-effort — never throw from a background task.
    console.error('[auto-cleanup]', e?.message || e)
  }
}

// ── Server-side Excel parsing helpers (mirrors pandas dtype=str approach) ──────
// Safe string: empty string for null/undefined/NaN-like values.
function safeStr(v) {
  if (v === null || v === undefined) return ''
  const s = String(v).trim()
  return (s === 'NaN' || s === 'undefined' || s === 'null') ? '' : s
}

// Parse an xlsx ArrayBuffer server-side using SheetJS.
// Returns { headers, rows } where rows are plain objects with string values.
async function parseExcelServerSide(arrayBuffer, sheetArg) {
  const XLSX = await import('xlsx')
  const data = new Uint8Array(arrayBuffer)
  const wb   = XLSX.read(data, { type: 'array' })

  // Resolve sheet by name or 1-based index
  let ws
  const s = String(sheetArg || '1').trim()
  if (/^\d+$/.test(s)) {
    const name = wb.SheetNames[parseInt(s, 10) - 1]
    ws = name != null ? wb.Sheets[name] : null
  } else {
    const name = wb.SheetNames.find(n => n.trim().toLowerCase() === s.toLowerCase())
    ws = name != null ? wb.Sheets[name] : null
  }

  if (!ws) return { error: `Sheet "${sheetArg}" not found. Available: ${wb.SheetNames.join(', ')}` }

  // sheet_to_json with defval:'' gives every cell as a value (like pandas dtype=str)
  const jsonRows = XLSX.utils.sheet_to_json(ws, { defval: '' })
  if (!jsonRows.length) return { error: 'Sheet is empty.' }

  // Strip whitespace from all headers (pandas: df.columns.str.strip())
  const rawHeaders = Object.keys(jsonRows[0])
  const headers    = rawHeaders.map(h => h.trim())

  // Normalise rows: strip header whitespace, convert all values to clean strings
  const rows = jsonRows.map(r => {
    const out = {}
    rawHeaders.forEach((raw, i) => { out[headers[i]] = safeStr(r[raw]) })
    return out
  })

  return { headers, rows }
}

export async function onRequest(context) {
  const { request, env } = context
  const url    = new URL(request.url)
  const path   = url.pathname.replace(/^\/api/, '').replace(/\/$/, '') || '/'
  const method = request.method

  if (!env.SESSION_SECRET) return err('SESSION_SECRET not configured', 500)
  const db = sb(env)

  try {

    // ── Public ────────────────────────────────────────────────────────────

    // GET /ping — lightweight keepalive so Supabase never auto-pauses.
    // Safe to call without auth; returns the server timestamp.
    // Point a free cron (cron-job.org) at this URL every 5 days.
    if (path === '/ping' && method === 'GET') {
      // Touch the DB so Supabase counts it as activity.
      await db.select('app_settings', { select: 'key', limit: '1' })
      // `rev` answers "which build is actually live?" from outside, without a
      // login. There was no way to tell before, and it matters whenever a
      // schema change has to straddle a deploy: the alt_barcodes key swap left
      // a window where old code against the new schema would have truncated
      // the product master at 06:30 and then failed every chunk. Bump this
      // whenever a deploy has to be confirmed before something unattended runs.
      return json({ ok: true, ts: new Date().toISOString(), rev: API_REVISION,
        // which KIND of Supabase key is configured (never the key itself)
        dbKey: String(env.SUPABASE_ANON_KEY || '').startsWith('eyJ') ? 'legacy' : (String(env.SUPABASE_ANON_KEY || '').startsWith('sb_secret_') ? 'secret' : (env.SUPABASE_ANON_KEY ? 'other' : 'missing')) })
    }

    if (path === '/stores' && method === 'GET') {
      const rows = await db.select('stores', { select: 'id,store_code,store_name,region,area_id,is_active', order: 'store_name.asc' })
      return json(rows)
    }

    // Service-account read of the sync settings — lets the PowerShell job
    // pick up folder / file pattern / sheet edits made in Admin → Settings
    // without redeploying or editing the script.
    if (path === '/products/sync-config' && method === 'GET') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      const wanted = ['product_sync_folder', 'product_sync_file_pattern', 'product_sync_sheet']
      const rows = await db.select('app_settings', {
        select: 'key,value',
        key:    `in.(${wanted.join(',')})`
      })
      const cfg = Object.fromEntries(rows.map(r => [r.key, r.value]))
      return json({
        folder:       cfg.product_sync_folder       || '',
        file_pattern: cfg.product_sync_file_pattern || '*.xlsx',
        sheet:        cfg.product_sync_sheet        || '1'
      })
    }

    // ── Alternate Barcode sync (Phase 2) ──────────────────────────────────
    // Config for the alt-barcode PowerShell job (folder/pattern/sheet).
    if (path === '/alt-barcodes/sync-config' && method === 'GET') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      const wanted = ['alt_barcode_sync_folder', 'alt_barcode_sync_pattern', 'alt_barcode_sync_sheet', 'alt_barcode_sync_schedule', 'alt_barcode_sync_time', 'alt_barcode_sync_name_prefix']
      const rows = await db.select('app_settings', { select: 'key,value', key: `in.(${wanted.join(',')})` })
      const cfg = Object.fromEntries(rows.map(r => [r.key, r.value]))
      return json({
        folder:       cfg.alt_barcode_sync_folder  || '',
        file_pattern: cfg.alt_barcode_sync_pattern || '*.xlsx',
        sheet:        cfg.alt_barcode_sync_sheet    || '1',
        schedule:     cfg.alt_barcode_sync_schedule || 'daily',
        time:         cfg.alt_barcode_sync_time     || '06:00',
        name_prefix:  cfg.alt_barcode_sync_name_prefix || ''
      })
    }

    // Bulk upsert of alt-barcode rows (chunked by the PowerShell job).
    // Key = barcode_no. Rows with barcode_no empty/0/'0' are dropped.
    if (path === '/alt-barcodes/sync' && method === 'POST') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      const rows = await request.json()
      if (!Array.isArray(rows) || !rows.length) return err('Empty payload', 400)
      const now = new Date().toISOString()

      // Normalise the status words to a fixed Active / Inactive vocabulary.
      //   Item_Status:    "Active" -> Active, "De-Actived" -> Inactive
      //   Barcode_Status: "Active" -> Active, "DeActive"   -> Inactive
      // Match loosely (case + punctuation insensitive) so minor source
      // spelling drift still maps correctly.
      const normStatus = (v) => {
        if (v == null) return null
        const s = String(v).trim()
        if (!s) return null
        const k = s.toLowerCase().replace(/[^a-z]/g, '')
        if (k === 'active') return 'Active'
        if (k === 'deactived' || k === 'deactive' || k === 'deactivated' || k === 'inactive') return 'Inactive'
        return s
      }

      const byKey = new Map()
      let skipped = 0
      for (const r of rows) {
        const bno = r?.barcode_no == null ? '' : String(r.barcode_no).trim()
        if (!bno || bno === '0') { skipped++; continue }   // barcode_no must be a real value
        const ean = r.ean_barcode ? String(r.ean_barcode).trim() : null
        const bcStatus = normStatus(r.barcode_status)
        // Dedup within the chunk on (barcode_no, ean_barcode) -- the table's
        // key. Keying on barcode_no alone made two DIFFERENT products that
        // share a barcode fight each other, and one lost: 273 such barcodes in
        // the file, 89 products silently dropped. They no longer collide, so
        // the Active-preference below now only settles a true duplicate (same
        // barcode AND same product), which is what it was always meant to do.
        const key = `${bno}\u0000${ean ?? ''}`
        const prev = byKey.get(key)
        if (prev && prev.barcode_status === 'Active' && bcStatus !== 'Active') { skipped++; continue }
        if (prev && bcStatus !== 'Active' && prev.barcode_status !== 'Active') { skipped++; continue }
        byKey.set(key, {
          barcode_no:     bno,
          ean_barcode:    ean,
          item_name:      r.item_name      ? String(r.item_name).trim()      : null,
          supl_id:        r.supl_id        ? String(r.supl_id).trim()        : null,
          supplier_code:  r.supplier_code  ? String(r.supplier_code).trim()  : null,
          item_status:    normStatus(r.item_status),
          barcode_status: bcStatus,
          // One row per product flagged for the Product Master view.
          is_primary:     r.is_primary === true,
          updated_at:     now
        })
      }
      const clean = Array.from(byKey.values())
      if (!clean.length) return json({ written: 0, skipped })

      const upRes = await fetch(`${env.SUPABASE_URL}/rest/v1/alt_barcodes?on_conflict=barcode_no,ean_barcode`, {
        method: 'POST',
        headers: {
          'apikey':        env.SUPABASE_ANON_KEY,
          ...sbBearer(env.SUPABASE_ANON_KEY),
          'Content-Type':  'application/json',
          'Prefer':        'return=representation,resolution=merge-duplicates'
        },
        body: JSON.stringify(clean)
      })
      if (!upRes.ok) return err(`Alt-barcode upsert failed: ${(await upRes.text()).slice(0, 400)}`, 400)
      const written = await upRes.json()
      return json({ written: written.length, skipped })
    }

    // ── Prices (ItemMaster) sync ──────────────────────────────────────────
    // Config for the prices PowerShell job (folder/pattern/sheet).
    if (path === '/prices/sync-config' && method === 'GET') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      const wanted = ['prices_sync_folder','prices_sync_pattern','prices_sync_name_prefix','prices_sync_sheet','prices_sync_schedule','prices_sync_time']
      const rows = await db.select('app_settings', { select: 'key,value', key: `in.(${wanted.join(',')})` })
      const cfg = Object.fromEntries(rows.map(r => [r.key, r.value]))
      return json({
        folder:       cfg.prices_sync_folder      || '',
        file_pattern: cfg.prices_sync_pattern     || '*.xlsx',
        name_prefix:  cfg.prices_sync_name_prefix || 'ItemMaster',
        sheet:        cfg.prices_sync_sheet       || 'ItemMaster',
        schedule:     cfg.prices_sync_schedule    || 'daily',
        time:         cfg.prices_sync_time        || '07:00'
      })
    }

    // Bulk upsert of prices rows from ItemMaster (chunked by the PowerShell job).
    // Key = ean_barcode. Rows without a valid EAN are dropped.
    if (path === '/prices/sync' && method === 'POST') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      const rows = await request.json()
      if (!Array.isArray(rows) || !rows.length) return err('Empty payload', 400)
      const now = new Date().toISOString()

      const byKey = new Map()
      let skipped = 0
      for (const r of rows) {
        const ean = r?.ean_barcode == null ? '' : String(r.ean_barcode).trim()
        if (!ean || ean === '0') { skipped++; continue }
        const saleRate    = r.sale_rate     != null ? Number(String(r.sale_rate).replace(/[^0-9.-]/g, ''))     : null
        const wasSaleRate = r.was_sale_rate != null ? Number(String(r.was_sale_rate).replace(/[^0-9.-]/g, '')) : null
        const cost        = r.cost          != null ? Number(String(r.cost).replace(/[^0-9.-]/g, ''))          : null
        byKey.set(ean, {
          ean_barcode:    ean,
          // Item Master name + supplier (Promotions report). 2026-12-15.
          item_name:      r.item_name ? String(r.item_name).trim() : null,
          supl_id:        r.supl_id   ? String(r.supl_id).trim()   : null,
          item_group:     r.item_group     ? String(r.item_group).trim()     : null,
          item_subgrp_id: r.item_subgrp_id ? String(r.item_subgrp_id).trim() : null,
          product_type:   r.product_type   ? String(r.product_type).trim()   : null,
          sale_rate:      isNaN(saleRate)    ? null : saleRate,
          was_sale_rate:  wasSaleRate != null && !isNaN(wasSaleRate) ? wasSaleRate : null,
          tax_id:         r.tax_id ? String(r.tax_id).trim() : null,
          cost:           cost != null && !isNaN(cost) ? cost : null,
          updated_at:     now
        })
      }
      const clean = Array.from(byKey.values())
      if (!clean.length) return json({ written: 0, skipped })

      const upRes = await fetch(`${env.SUPABASE_URL}/rest/v1/prices?on_conflict=ean_barcode`, {
        method: 'POST',
        headers: {
          'apikey':        env.SUPABASE_ANON_KEY,
          ...sbBearer(env.SUPABASE_ANON_KEY),
          'Content-Type':  'application/json',
          'Prefer':        'return=representation,resolution=merge-duplicates'
        },
        body: JSON.stringify(clean)
      })
      if (!upRes.ok) return err(`Prices upsert failed: ${(await upRes.text()).slice(0, 400)}`, 400)
      const written = await upRes.json()
      return json({ written: written.length, skipped })
    }

    // GET /prices/lookup?ean=  — look up a price row by EAN barcode.
    // Used by the Price Check and Department Check task forms.
    if (path === '/prices/lookup' && method === 'GET') {
      const ean = url.searchParams.get('ean')
      if (!ean) return json(null)
      const rows = await db.select('prices', {
        select: 'ean_barcode,item_group,item_subgrp_id,product_type,sale_rate',
        ean_barcode: `eq.${String(ean).trim()}`,
        limit: '1'
      })
      return json(rows[0] || null)
    }

    // Record a completed sync run (called once by the PowerShell job at the end).
    if (path === '/sync-runs' && method === 'POST') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      const b = await request.json()
      const inserted = await db.insert('sync_runs', {
        kind:             b.kind || 'alt_barcodes',
        file_name:        b.file_name || null,
        file_size_bytes:  b.file_size_bytes != null ? Number(b.file_size_bytes) : null,
        records_imported: b.records_imported != null ? Number(b.records_imported) : null,
        records_skipped:  b.records_skipped  != null ? Number(b.records_skipped)  : null,
        status:           b.status === 'error' ? 'error' : 'ok',
        message:          b.message || null,
        started_at:       b.started_at || null,
        finished_at:      new Date().toISOString()
      })
      return json(inserted[0] ?? inserted, 201)
    }

    // Product Master is now a live join view (no materialized copy), so there
    // is nothing to refresh. Kept as a no-op so the sync jobs that still call
    // it succeed without change.
    if (path === '/product-master/refresh' && method === 'POST') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      return json({ ok: true, note: 'live view — no refresh needed' })
    }

    // Empty a sync table before a full reimport. The daily job calls this so the
    // table is REPLACED (not upserted into) — which keeps it from bloating over
    // time. TRUNCATE instantly reclaims heap + index space.
    if ((path === '/alt-barcodes/sync/reset' || path === '/prices/sync/reset') && method === 'POST') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      await db.rpc(path === '/prices/sync/reset' ? 'truncate_prices' : 'truncate_alt_barcodes', {})
      return json({ ok: true })
    }

    // ── CN-code master ────────────────────────────────────────────────────────
    // Nightly full-replace list of product_prism_code values (the same value as
    // ean_barcode in prices/alt_barcodes) from the external CN-code master.
    // We store ONLY the code — a membership list of products in the customs /
    // import CN-code master. The job (scripts/sync-cn-codes.ps1) calls /reset to
    // empty the table, then posts the codes in chunks. Auth = PRODUCT_SYNC_SECRET.
    if (path === '/cn-codes/sync/reset' && method === 'POST') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      await db.rpc('truncate_cn_code_master', {})
      return json({ ok: true })
    }

    if (path === '/cn-codes/sync' && method === 'POST') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      const rows = await request.json()
      if (!Array.isArray(rows)) return err('Body must be a JSON array', 400)
      // Accept bare strings OR objects with a product_prism_code field; dedupe.
      const seen = new Set()
      let skipped = 0
      for (const r of rows) {
        const code = (typeof r === 'string' ? r : (r?.product_prism_code ?? '')).toString().trim()
        if (!code) { skipped++; continue }
        seen.add(code)
      }
      const clean = Array.from(seen, c => ({ product_prism_code: c }))
      if (!clean.length) return json({ written: 0, skipped })
      const upRes = await fetch(`${env.SUPABASE_URL}/rest/v1/cn_code_master?on_conflict=product_prism_code`, {
        method: 'POST',
        headers: { 'apikey': env.SUPABASE_ANON_KEY, ...sbBearer(env.SUPABASE_ANON_KEY), 'Content-Type': 'application/json', 'Prefer': 'return=minimal,resolution=merge-duplicates' },
        body: JSON.stringify(clean)
      })
      if (!upRes.ok) return err(`CN-code upsert failed: ${(await upRes.text()).slice(0, 400)}`, 400)
      return json({ written: clean.length, skipped })
    }

    // ── B&M Daily File ────────────────────────────────────────────────────────
    // Nightly full-replace list of ProductID (= ean_barcode) from the latest
    // HomeSavers_*.xlsx B&M product file. Same shape as the CN-code sync; feeds
    // the B&M Reductions report. Job: scripts/sync-bm-daily.ps1.
    if (path === '/bm-daily/sync/reset' && method === 'POST') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      await db.rpc('truncate_bm_daily_file', {})
      return json({ ok: true })
    }

    if (path === '/bm-daily/sync' && method === 'POST') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      const rows = await request.json()
      if (!Array.isArray(rows)) return err('Body must be a JSON array', 400)
      const seen = new Set()
      let skipped = 0
      for (const r of rows) {
        const code = (typeof r === 'string' ? r : (r?.product_id ?? '')).toString().trim()
        if (!code) { skipped++; continue }
        seen.add(code)
      }
      const clean = Array.from(seen, c => ({ product_id: c }))
      if (!clean.length) return json({ written: 0, skipped })
      const upRes = await fetch(`${env.SUPABASE_URL}/rest/v1/bm_daily_file?on_conflict=product_id`, {
        method: 'POST',
        headers: { 'apikey': env.SUPABASE_ANON_KEY, ...sbBearer(env.SUPABASE_ANON_KEY), 'Content-Type': 'application/json', 'Prefer': 'return=minimal,resolution=merge-duplicates' },
        body: JSON.stringify(clean)
      })
      if (!upRes.ok) return err(`B&M daily upsert failed: ${(await upRes.text()).slice(0, 400)}`, 400)
      return json({ written: clean.length, skipped })
    }

    // Server clock — the sync captures this BEFORE importing so it can later
    // flush rows older than the run start (skew-free, no client clock used).
    if (path === '/sync/server-time' && method === 'GET') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      return json({ now: new Date().toISOString() })
    }

    // Flush stale rows after a successful full import: delete anything whose
    // updated_at is older than the run's start (i.e. not in the latest file).
    if (path === '/alt-barcodes/flush-stale' && method === 'POST') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      const b = await request.json()
      if (!b.before) return err('before timestamp required', 400)
      const deleted = await db.rpc('flush_stale_alt_barcodes', { p_before: b.before })
      return json({ deleted: typeof deleted === 'number' ? deleted : 0 })
    }

    if (path === '/prices/flush-stale' && method === 'POST') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      const b = await request.json()
      if (!b.before) return err('before timestamp required', 400)
      const deleted = await db.rpc('flush_stale_prices', { p_before: b.before })
      return json({ deleted: typeof deleted === 'number' ? deleted : 0 })
    }

    // POST /promotions/sync — one chunk of the daily PromotionMaster file
    // (scripts/sync-promotions.py). Upsert keyed on (promo_id, product_id);
    // every row is stamped updated_at so the flush below can find drop-outs.
    if (path === '/promotions/sync' && method === 'POST') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      const rows = await request.json()
      if (!Array.isArray(rows) || !rows.length) return err('Empty payload', 400)
      const now = new Date().toISOString()
      const num = v => (v == null || v === '' || isNaN(Number(v))) ? null : Number(v)
      const day = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null)
      const byKey = new Map()
      for (const r of rows) {
        const promo = String(r?.promo_id ?? '').trim(), prod = String(r?.product_id ?? '').trim()
        if (!promo || !prod) continue
        byKey.set(`${promo}|${prod}`, {
          promo_id: promo, product_id: prod,
          promo_name:  r.promo_name ? String(r.promo_name).trim() : null,
          offer_qty:   num(r.offer_qty),
          offer_price: num(r.offer_price),
          offer_type:  r.offer_type ? String(r.offer_type).trim() : null,
          start_date:  day(r.start_date),
          end_date:    day(r.end_date),
          updated_at:  now,
        })
      }
      const clean = Array.from(byKey.values())
      if (!clean.length) return json({ written: 0 })
      const upRes = await fetch(`${env.SUPABASE_URL}/rest/v1/promotions?on_conflict=promo_id,product_id`, {
        method: 'POST',
        headers: {
          'apikey': env.SUPABASE_ANON_KEY, ...sbBearer(env.SUPABASE_ANON_KEY),
          'Content-Type': 'application/json',
          'Prefer': 'return=minimal,resolution=merge-duplicates',
        },
        body: JSON.stringify(clean),
      })
      if (!upRes.ok) return err(`Promotions upsert failed: ${(await upRes.text()).slice(0, 400)}`, 400)
      return json({ written: clean.length })
    }

    // POST /promotions/flush-stale {before} — drop promotions the last run did
    // not touch. The script calls it only after the WHOLE file has landed.
    if (path === '/promotions/flush-stale' && method === 'POST') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)
      const b = await request.json()
      if (!b.before) return err('before timestamp required', 400)
      const deleted = await db.rpc('flush_stale_promotions', { p_before: b.before })
      return json({ deleted: typeof deleted === 'number' ? deleted : 0 })
    }

    // Single login flow — username + PIN. The legacy /stores/verify-pin
    // and /backoffice/verify-pin endpoints were removed in Phase 9J.
    if (path === '/users/verify-pin' && method === 'POST') {
      const { username, pin } = await request.json()
      if (!username || !pin) return err('username and pin required', 400)
      const [user] = await db.select('users', {
        select: 'id,username,display_name,role,store_id,store_ids,area_ids,all_stores,can_access_hq_tasks,can_access_store_tasks,pin_hash,is_active',
        username: `eq.${String(username).trim()}`,
        is_active: 'eq.true'
      })
      if (!user) return err('Unknown user', 401)
      if (!await verifyPin(db, user.pin_hash, String(pin))) return err('Incorrect PIN', 401)
      const session = buildSessionForUser(db, user)
      const hours = STORE_ROLES.includes(user.role) ? STORE_TOKEN_HOURS : BACKOFFICE_TOKEN_HOURS
      const token = await signToken({ ...session, exp: Date.now() + hours * 3600_000 }, env.SESSION_SECRET)

      // C5/C6: fire daily auto-cleanup in the background on back-office logins.
      // waitUntil() keeps the worker alive until the promise resolves but the
      // HTTP response is sent immediately — login is never slowed down.
      if (BO_ROLES.includes(user.role)) {
        try {
          const [lastRow] = await db.select('app_settings', { select: 'value', key: 'eq.last_auto_cleanup_at', limit: '1' })
          const lastAt = lastRow?.value ? new Date(lastRow.value) : null
          if (!lastAt || (Date.now() - lastAt.getTime()) > 23 * 60 * 60 * 1000) {
            context.waitUntil(runAutoCleanup(db, env))
          }
        } catch { /* don't block login if the settings lookup fails */ }
      }

      return json({
        ok: true, token,
        user: {
          id: user.id, display_name: user.display_name, role: user.role,
          all_stores: !!user.all_stores,
          store_ids: user.store_ids || [],
          area_ids: user.area_ids || [],
          can_access_hq_tasks: user.can_access_hq_tasks !== false,
          can_access_store_tasks: user.can_access_store_tasks !== false
        }
      })
    }

    // ── Authenticated ─────────────────────────────────────────────────────
    // GET /reports/aging — read-only feed for the scheduled status-report email
    // job. Returns PENDING query records (UOM Errors, Non-Scans, Wrong Prices,
    // Wrong Description, Price Marked, DRS) for the pending/days-pending tables,
    // plus a count of ALL tasks (any status) those types generated yesterday.
    // Secret-authed like the sync jobs, so it MUST sit before the session gate.
    // GET /reports/dept-check-week — Department Check coverage for a calendar
    // week: which active stores did one, how many records, and how many DISTINCT
    // departments each covered.
    //
    // THREE CALLERS, two ways in:
    //   * the Monday 09:00 email script, with X-Sync-Secret, chain-wide;
    //   * the back-office Dashboard, scoped to whichever stores are in scope;
    //   * a single-store session's own Dashboard, scoped to just that store.
    // One endpoint rather than separate ones so the email, the back-office
    // screen and the store screen can never drift apart about what "did a
    // Department Check" means. Safe to open past back-office: scopedStoreIds()
    // below already restricts any non-admin/non-all_stores session to its own
    // store_ids, the exact same mechanism a store login relies on everywhere
    // else in this API -- there is no separate "is this store allowed to see
    // this" check to add.
    //
    // Defaults to the LAST COMPLETE calendar week (Mon 00:00 - Sun 23:59:59),
    // computed server-side so the caller never has to get week arithmetic right.
    // ?from/?to override it for testing or an ad-hoc week.
    if (path === '/reports/dept-check-week' && method === 'GET') {
      const secretOk = !!env.PRODUCT_SYNC_SECRET &&
        (request.headers.get('X-Sync-Secret') || '') === env.PRODUCT_SYNC_SECRET
      // This route sits before the shared `session` gate further down (see
      // that gate's comment) so the secret-authed email caller never needs a
      // login. That means it can't read the later `const session` here --
      // referencing it this early throws (temporal dead zone), which is
      // exactly what silently broke every browser/session call to this
      // endpoint: it never even reached Supabase. A caller without the
      // secret authenticates for itself instead.
      const callerSession = secretOk ? null : await authenticate(request, env)
      if (!secretOk && !callerSession) return err('Forbidden', 403)

      const p = url.searchParams

      // Monday-based, matching Postgres date_trunc('week'), the ISO week number
      // and startOfIsoWeek() in client/src/lib/dateRange.js. Built from UTC
      // parts because every day bucket in this system is a UTC day.
      const weekBounds = (offsetWeeks) => {
        const now = new Date()
        const d   = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
        const dow = (d.getUTCDay() + 6) % 7                 // Mon=0 … Sun=6
        d.setUTCDate(d.getUTCDate() - dow + offsetWeeks * 7)
        const from = new Date(d)
        const to   = new Date(d); to.setUTCDate(to.getUTCDate() + 6)
        to.setUTCHours(23, 59, 59, 999)
        return { from, to }
      }
      // ISO-8601 week number: the week containing the Thursday of that week.
      const isoWeekNo = (dt) => {
        const d = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()))
        d.setUTCDate(d.getUTCDate() + 3 - ((d.getUTCDay() + 6) % 7))   // -> that Thursday
        const jan4 = new Date(Date.UTC(d.getUTCFullYear(), 0, 4))
        jan4.setUTCDate(jan4.getUTCDate() + 3 - ((jan4.getUTCDay() + 6) % 7))
        return 1 + Math.round((d - jan4) / (7 * 86400000))
      }

      const wk   = weekBounds(-1)                            // last COMPLETE week
      const from = p.get('from') ? new Date(p.get('from')) : wk.from
      const to   = p.get('to')   ? new Date(p.get('to'))   : wk.to
      if (isNaN(from) || isNaN(to)) return err('Invalid date range', 400)

      // Store scope: secret callers may pass ?store_ids= directly; session
      // callers derive their base scope from the session and may further narrow
      // it with ?store_ids= (e.g. the Dashboard scope picker selecting one area
      // or one store). The passed IDs are intersected with the session scope so
      // a session caller can never exceed their own access.
      let storeIds = null
      const rawIds = p.get('store_ids')
      const passedIds = rawIds ? rawIds.split(',').map(s => s.trim()).filter(Boolean) : null
      if (!secretOk) {
        const scope = await scopedStoreIds(db, callerSession)
        if (scope !== null) {
          const sessionSet = new Set(scope)
          const effective  = passedIds ? passedIds.filter(id => sessionSet.has(id)) : scope
          if (!effective.length) return json({ stores: [], totals: { stores: 0, missed: 0, records: 0 } })
          storeIds = effective
        } else if (passedIds) {
          // Unrestricted session + explicit list: honour the list as-is.
          storeIds = passedIds
        }
      } else {
        if (passedIds) storeIds = passedIds
      }

      // Coverage (who did / missed the check) now comes from task_stats_daily
      // -- the same nightly rollup the Dashboard uses. It survives record
      // purges for stats_rollup_retention_days (180 days), so deleting or
      // archiving task_records never changes what this report shows.
      // The live_window floor reflects that extended horizon.
      let liveFloorIso = null
      try {
        const rs = await db.select('app_settings', {
          select: 'key,value',
          key: 'in.(stats_rollup_retention_days)'
        })
        const sv = Object.fromEntries((rs || []).map(r => [r.key, Number(r.value)]))
        const rollupDays = Number.isFinite(sv.stats_rollup_retention_days) ? sv.stats_rollup_retention_days : 180
        if (rollupDays > 0) {
          liveFloorIso = new Date(Date.now() - rollupDays * 86400000).toISOString()
        }
      } catch { liveFloorIso = null }

      // dept_check_summary LEFT JOINs from stores — gives the full list of
      // active stores (code/name) including zero-record stores, which is how
      // "who MISSED the check" is answered. Its own counts are Postgres-only
      // so they are NOT used; coverage + record totals come from the rollup.
      const rows = await db.rpc('dept_check_summary', {
        p_from:      from.toISOString(),
        p_to:        to.toISOString(),
        p_store_ids: storeIds,
      }) || []

      // ── Coverage from task_stats_daily (purge-proof, 180 days) ───────────
      // This is the authoritative source for "did a store do any dept check
      // this week" and for the record count. Records deleted from task_records
      // won't affect these numbers because the nightly rollup already captured
      // them before any purge ran.
      const fromDay = from.toISOString().slice(0, 10)
      const toDay   = to.toISOString().slice(0, 10)
      const rollupParams = {
        select:    'store_id,records',
        task_type: 'eq.J',
        day:       ['gte.' + fromDay, 'lte.' + toDay],
      }
      if (storeIds) rollupParams.store_id = 'in.(' + storeIds.join(',') + ')'
      const statsRows = await db.select('task_stats_daily', rollupParams) || []
      const rollupByStore = {}
      for (const r of statsRows) {
        rollupByStore[r.store_id] = (rollupByStore[r.store_id] || 0) + (Number(r.records) || 0)
      }

      // Records split BY DEPARTMENT, per store, from Postgres (the live window).
      const pgBreakdown = await db.rpc('dept_check_department_breakdown', {
        p_from:      from.toISOString(),
        p_to:        to.toISOString(),
        p_store_ids: storeIds,
      }) || []

      // ── Union the ARCHIVE (D1) for the same week ──────────────────────────
      // Department Check (J) lives in Postgres only for dept_check_retention_days
      // (7) and in the D1 archive after that. So a week older than ~7 days -- the
      // "previous week" the Monday email shows for comparison -- has MOSTLY moved
      // to D1, and a Postgres-only summary reports stores as "missed" that in
      // fact did the check (observed 2026-10-05: Week 39 showed 30 missed / 29 of
      // 59 when only 2 missed, because 70,663 of its ~100k records were already
      // in D1). The current week is still entirely in Postgres, so D1 returns
      // nothing for it and the union is a no-op there.
      //
      // The two sources are DISJOINT at report time: an unarchived record is in
      // Postgres, an archived one is in D1 and already purged from Postgres, and
      // the brief overlap between the 01:30 archive and the 01:40/02:00 purge is
      // long gone by the 09:00 email. So a straight per (store, department) sum
      // is correct -- no per-id dedup needed.
      let d1Breakdown = []
      try {
        if (env.ARCHIVE) {
          const where = ["task_type = 'J'", "(source IS NULL OR source <> 'test')",
                         'created_at_ms >= ?', 'created_at_ms <= ?']
          const args  = [from.getTime(), to.getTime()]
          if (storeIds) {
            where.push(`store_id IN (${storeIds.map(() => '?').join(',')})`)
            args.push(...storeIds)
          }
          const sql = `SELECT store_id,
                              COALESCE(NULLIF(department, ''), '(none)') AS department,
                              COUNT(*) AS records
                         FROM task_record_archive
                        WHERE ${where.join(' AND ')}
                        GROUP BY store_id, department`
          const res = await d1All(db, env.ARCHIVE.prepare(sql).bind(...args))
          d1Breakdown = (res?.results || []).map(r => ({
            store_id: r.store_id, department: r.department, records: Number(r.records) || 0
          }))
        }
      } catch { d1Breakdown = [] }   // archive unreachable -> fall back to Postgres only

      // Merge both sources into one per (store, department) record count.
      const byStoreDept = {}
      const addB = (b) => {
        const dept = b.department || '(none)'
        const m = (byStoreDept[b.store_id] ||= {})
        m[dept] = (m[dept] || 0) + (Number(b.records) || 0)
      }
      for (const b of pgBreakdown) addB(b)
      for (const b of d1Breakdown) addB(b)

      // Coverage (records, did_check) comes from the rollup so it is immune to
      // purges. Department breakdown is still from the merged records, used only
      // for the bar chart (it may become empty for older weeks once records
      // archive beyond 42 days, but the coverage numbers will still be correct).
      const stores = rows.map(r => {
        const records = rollupByStore[r.store_id] || 0
        const depts   = byStoreDept[r.store_id] || {}
        return {
          store_id:    r.store_id,
          store_code:  r.store_code,
          store_name:  r.store_name,
          records,
          departments: Object.keys(depts).filter(d => d !== '(none)').length,
          did_check:   records > 0,
          first_at:    r.first_at,   // Postgres-only, informational
          last_at:     r.last_at,
          departments_breakdown: depts,
        }
      })
      const did    = stores.filter(s => s.did_check)
      const missed = stores.filter(s => !s.did_check)

      const d2 = (n) => String(n).padStart(2, '0')
      const ddmmyy = (d) => `${d2(d.getUTCDate())}/${d2(d.getUTCMonth() + 1)}/${String(d.getUTCFullYear()).slice(2)}`

      // Chain-wide department totals, biggest first -- decides which departments
      // get their own colour and which fold into "Other". From the merged data so
      // an archived week's bars are complete too.
      const deptTotals = {}
      for (const [, depts] of Object.entries(byStoreDept)) {
        for (const [dept, n] of Object.entries(depts)) {
          deptTotals[dept] = (deptTotals[dept] || 0) + n
        }
      }

      return json({
        // Present only when the caller asked for more history than Postgres
        // holds. The card turns this into one line of plain English rather than
        // letting a short answer pass as a complete one.
        live_window: liveFloorIso && from.toISOString() < liveFloorIso
          ? { truncated: true, from: liveFloorIso }
          : { truncated: false, from: from.toISOString() },
        department_totals: Object.entries(deptTotals)
          .map(([department, records]) => ({ department, records }))
          .sort((a, b) => b.records - a.records),
        week: {
          number: isoWeekNo(from),
          from:   from.toISOString(),
          to:     to.toISOString(),
          // The exact label the business uses: "Week 39 (21/09/26 - 27/09/26)".
          label:  `Week ${isoWeekNo(from)} (${ddmmyy(from)} - ${ddmmyy(to)})`,
        },
        totals: {
          stores:      stores.length,
          did:         did.length,
          missed:      missed.length,
          records:     stores.reduce((a, s) => a + s.records, 0),
          departments: stores.reduce((a, s) => a + s.departments, 0),
        },
        stores,
        missed,
        now: new Date().toISOString(),
      })
    }

    if (path === '/reports/aging' && method === 'GET') {
      if (!env.PRODUCT_SYNC_SECRET) return err('PRODUCT_SYNC_SECRET not configured', 500)
      if ((request.headers.get('X-Sync-Secret') || '') !== env.PRODUCT_SYNC_SECRET) return err('Forbidden', 403)

      const TYPES = ['A', 'B', 'C', 'D', 'E', 'F']
      // ONE call via aging_report_records instead of paging at 1000/page
      // (PostgREST's db-max-rows cap) up to 50 pages -- exactly Cloudflare's
      // Free-plan 50-subrequest-per-request ceiling. Only 40 rows today, but
      // these records are purge-exempt so the backlog only grows, and this
      // would eventually 502 the weekly email with no warning. An RPC's
      // return value isn't subject to the REST row cap the way a table
      // SELECT is, so one call is enough regardless of backlog size.
      const live = await db.rpc('aging_report_records', { p_task_types: TYPES }) || []

      // ── The other 35 days: the same query against the D1 archive ─────────
      //
      // Until the 7-week retention change an unanswered A-F query was
      // purge-EXEMPT, so the whole backlog sat in Postgres and one table was
      // the whole story. That exemption is gone: Postgres holds
      // scan_record_retention_days (14) and D1 holds the next
      // archive_retention_days (35). Reading Postgres alone would now report a
      // backlog that quietly STOPS at 14 days -- and the failure mode is the
      // dangerous direction, because "oldest: 14 days" reads as good news
      // exactly when the old queries have been moved out from under it.
      //
      // Both windows come from app_settings, never from a literal 49. The
      // Settings page can change them, and an aging horizon that disagreed
      // with the horizon the Archive button promises would be its own bug.
      let horizonDays = 49
      let archived = []
      try {
        const sRows = await db.select('app_settings', {
          select: 'key,value',
          key: 'in.(scan_record_retention_days,archive_retention_days)'
        })
        const sv = Object.fromEntries((sRows || []).map(r => [r.key, Number(r.value)]))
        const liveDays = Number.isFinite(sv.scan_record_retention_days) ? sv.scan_record_retention_days : 14
        const archDays = Number.isFinite(sv.archive_retention_days)     ? sv.archive_retention_days     : 35
        horizonDays = liveDays + archDays

        if (env.ARCHIVE) {
          // Bounded at the horizon on purpose. A record older than
          // liveDays+archDays has been purged from D1 and cannot be actioned by
          // anyone, so reporting it as an outstanding query would be asking the
          // office to chase a row that no longer exists.
          const floorMs = Date.now() - horizonDays * 86400000
          // marked_for_deletion is 0/1 here, not boolean, and is NULL on every
          // row archived before Phase 2 -- so NULL has to be treated as false
          // rather than filtered away.
          //
          // NO source filter, by owner decision (2026-09-25): test-app records
          // count as real work. Postgres and D1 are filtered identically, which
          // is what matters -- a rule applied to one half only would make the
          // 14-day boundary visible as a step in the numbers.
          //
          // The status and task_type terms are LITERALS, written exactly as in
          // the partial index idx_archive_pending_af (d1-migration-aging-index.sql).
          // SQLite only uses a partial index when the query's WHERE visibly
          // contains the index's WHERE; with bound "?" placeholders it cannot
          // prove that and falls back to a range scan of the whole 49-day
          // archive (~800k rows read per call). That scan is what used up D1's
          // 5M/day read allowance on 2026-11-25. With the index: a few rows.
          // TYPES must stay A-F to match the index.
          const aSql = `SELECT id, created_at_ms, store_id, store_name, task_type,
                               product_code, product_barcode, description,
                               product_name_label, item_name, quantity
                          FROM task_record_archive
                         WHERE status = 'pending'
                           AND task_type IN ('A','B','C','D','E','F')
                           AND created_at_ms >= ?
                           AND (marked_for_deletion IS NULL OR marked_for_deletion = 0)
                         ORDER BY created_at_ms ASC
                         LIMIT 20000`
          const aRes = await d1All(db, env.ARCHIVE.prepare(aSql).bind(floorMs))
          const aRows = aRes?.results || []

          if (aRows.length) {
            // D1 snapshots store_name but NOT store_code -- it was never needed
            // for a report that prints the name. This one prints both, so the
            // code is resolved from Postgres. 55 rows, one subrequest, and a
            // store that has since been deleted still shows its archived name.
            const codeById = new Map(
              (await db.select('stores', { select: 'id,store_code' }) || [])
                .map(r => [r.id, r.store_code]))
            archived = aRows.map(r => ({
              id:           r.id,
              task_type:    r.task_type,
              store_code:   codeById.get(r.store_id) || '',
              store_name:   r.store_name || '(unknown store)',
              product_code: r.product_code || r.product_barcode || '',
              description:  r.product_name_label || r.description || r.item_name || '',
              quantity:     r.quantity,
              created_at:   new Date(r.created_at_ms).toISOString()
            }))
          }
        }
      } catch (e) {
        // Never fail the whole email over the archive half. A report missing its
        // older rows is recoverable; no report at all on a Wednesday morning is
        // the thing people actually notice, and the archive is a copy -- there
        // is nothing here that exists only in D1 and nowhere else.
        archived = []
      }

      // The archiver copies a record to D1 at 01:30; pg_cron deletes it from
      // Postgres afterwards. In the gap between those two jobs the SAME record
      // is in BOTH databases, so a plain concat would double-count it every
      // night. Postgres wins the tie: it is the row that can still be edited.
      const seen = new Set(live.map(r => r.id))
      const records = live
        .concat(archived.filter(r => !seen.has(r.id)))
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0))

      // Tasks created in the last 7 days (any status), per type — recent
      // activity, not aging. Includes the two check tasks (Department / Price)
      // alongside the six query types. Counted with a single GROUP BY aggregate
      // RPC: paging J/K (tens of thousands) with OFFSET was slow enough to hit
      // the statement timeout, which 500-ed this endpoint every week from Jul.
      const sinceIso = new Date(Date.now() - 7 * 86400000).toISOString()
      const created_last7 = {}
      const c7 = await db.rpc('aging_created_last7', { p_since: sinceIso })
      for (const r of (c7 || [])) created_last7[r.task_type] = Number(r.cnt)

      // Active stores with NO Department Check (J) in the last 7 full days before
      // today (excludes the report-generation day). Computed server-side.
      // v2 reads task_stats_daily (and live records as a fallback), so this
      // stays correct if the window is ever widened past the retention period
      // or retention is shortened. Same {store_code, store_name} shape.
      const missing = await db.rpc('stores_missing_dept_check_v2', { p_days: 7 })
      const stores_no_dept_check = (missing || []).map(m => ({ store_code: m.store_code, store_name: m.store_name }))

      return json({
        now: new Date().toISOString(),
        total: records.length,
        records,
        created_last7,
        stores_no_dept_check,
        // What the report is allowed to see, so the email prints the real
        // window instead of a hardcoded "49" that drifts when Settings change.
        horizon_days: horizonDays,
        sources: { live: live.length, archive: records.length - live.length }
      })
    }

    const session = await authenticate(request, env)
    if (!session) return err('Unauthorized', 401)
    const isBO = isBackOffice(session)

    // ── Manual imports (browser-side Excel parse, admin token) ─────────────
    // These must live in the authenticated section so `session` is available.

    // Admin manual import of alt-barcode rows (parsed in browser, posted as JSON).
    // Same upsert logic as /alt-barcodes/sync but auth = admin session token.
    if (path === '/alt-barcodes/import' && method === 'POST') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const rows = await request.json()
      if (!Array.isArray(rows) || !rows.length) return err('Empty payload', 400)
      const now = new Date().toISOString()
      const normStatus = (v) => {
        if (v == null) return null
        const s = String(v).trim()
        if (!s) return null
        const k = s.toLowerCase().replace(/[^a-z]/g, '')
        if (k === 'active') return 'Active'
        if (k === 'deactived' || k === 'deactive' || k === 'deactivated' || k === 'inactive') return 'Inactive'
        return s
      }
      const byKey = new Map()
      let skipped = 0
      for (const r of rows) {
        const bno = r?.barcode_no == null ? '' : String(r.barcode_no).trim()
        if (!bno || bno === '0') { skipped++; continue }
        const ean = r.ean_barcode ? String(r.ean_barcode).trim() : null
        const bcStatus = normStatus(r.barcode_status)
        // Keyed on (barcode_no, ean_barcode) to match the table -- see the
        // longer note in /alt-barcodes/sync above.
        const key = `${bno}\u0000${ean ?? ''}`
        const prev = byKey.get(key)
        if (prev && prev.barcode_status === 'Active' && bcStatus !== 'Active') { skipped++; continue }
        if (prev && bcStatus !== 'Active' && prev.barcode_status !== 'Active') { skipped++; continue }
        byKey.set(key, {
          barcode_no:     bno,
          ean_barcode:    ean,
          item_name:      r.item_name      ? String(r.item_name).trim()      : null,
          supl_id:        r.supl_id        ? String(r.supl_id).trim()        : null,
          supplier_code:  r.supplier_code  ? String(r.supplier_code).trim()  : null,
          item_status:    normStatus(r.item_status),
          barcode_status: bcStatus,
          // One row per product flagged for the Product Master view.
          is_primary:     r.is_primary === true,
          updated_at:     now
        })
      }
      const clean = Array.from(byKey.values())
      if (!clean.length) return json({ written: 0, skipped })
      const upRes = await fetch(`${env.SUPABASE_URL}/rest/v1/alt_barcodes?on_conflict=barcode_no,ean_barcode`, {
        method: 'POST',
        headers: { 'apikey': env.SUPABASE_ANON_KEY, ...sbBearer(env.SUPABASE_ANON_KEY), 'Content-Type': 'application/json', 'Prefer': 'return=representation,resolution=merge-duplicates' },
        body: JSON.stringify(clean)
      })
      if (!upRes.ok) return err(`Alt-barcode upsert failed: ${(await upRes.text()).slice(0, 400)}`, 400)
      const written = await upRes.json()
      return json({ written: written.length, skipped })
    }

    // Admin manual import of prices rows (parsed in browser, posted as JSON).
    // Same upsert logic as /prices/sync but auth = admin session token.
    if (path === '/prices/import' && method === 'POST') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const rows = await request.json()
      if (!Array.isArray(rows) || !rows.length) return err('Empty payload', 400)
      const now = new Date().toISOString()
      const byKey = new Map()
      let skipped = 0
      for (const r of rows) {
        const ean = r?.ean_barcode == null ? '' : String(r.ean_barcode).trim()
        if (!ean || ean === '0') { skipped++; continue }
        const saleRate    = r.sale_rate     != null ? Number(String(r.sale_rate).replace(/[^0-9.-]/g, ''))     : null
        const wasSaleRate = r.was_sale_rate != null ? Number(String(r.was_sale_rate).replace(/[^0-9.-]/g, '')) : null
        const cost        = r.cost          != null ? Number(String(r.cost).replace(/[^0-9.-]/g, ''))          : null
        byKey.set(ean, {
          ean_barcode:    ean,
          item_group:     r.item_group     ? String(r.item_group).trim()     : null,
          item_subgrp_id: r.item_subgrp_id ? String(r.item_subgrp_id).trim() : null,
          product_type:   r.product_type   ? String(r.product_type).trim()   : null,
          sale_rate:      isNaN(saleRate)    ? null : saleRate,
          was_sale_rate:  wasSaleRate != null && !isNaN(wasSaleRate) ? wasSaleRate : null,
          tax_id:         r.tax_id ? String(r.tax_id).trim() : null,
          cost:           cost != null && !isNaN(cost) ? cost : null,
          updated_at:     now
        })
      }
      const clean = Array.from(byKey.values())
      if (!clean.length) return json({ written: 0, skipped })
      const upRes = await fetch(`${env.SUPABASE_URL}/rest/v1/prices?on_conflict=ean_barcode`, {
        method: 'POST',
        headers: { 'apikey': env.SUPABASE_ANON_KEY, ...sbBearer(env.SUPABASE_ANON_KEY), 'Content-Type': 'application/json', 'Prefer': 'return=representation,resolution=merge-duplicates' },
        body: JSON.stringify(clean)
      })
      if (!upRes.ok) return err(`Prices upsert failed: ${(await upRes.text()).slice(0, 400)}`, 400)
      const written = await upRes.json()
      return json({ written: written.length, skipped })
    }

    // ── Server-side Excel upload (replaces browser SheetJS parsing) ─────────
    // Browser posts raw .xlsx as multipart/form-data file field "file".
    // Server parses with SheetJS (same approach as pandas dtype=str), maps
    // columns, and upserts directly. No client-side parsing needed.

    if (path === '/prices/upload-excel' && method === 'POST') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const sheetArg = url.searchParams.get('sheet') || '1'
      const arrayBuffer = await request.arrayBuffer()
      if (!arrayBuffer || arrayBuffer.byteLength === 0) return err('Empty file', 400)

      const parsed = await parseExcelServerSide(arrayBuffer, sheetArg)
      if (parsed.error) return err(parsed.error, 400)

      // Column aliases — same as PowerShell sync script
      const ALIASES = {
        ean_barcode:    ['EAN_Barcode','ean_barcode','ean','EAN'],
        item_group:     ['ItemGroup','item_group','Item_Group'],
        item_subgrp_id: ['ItemSubGrp_Id','item_subgrp_id','ItemSubGrpId'],
        product_type:   ['ProductType','product_type','Product_Type'],
        sale_rate:      ['SaleRate','sale_rate','Sale_Rate'],
        was_sale_rate:  ['WasSalerate','was_sale_rate','WasSaleRate'],
        tax_id:         ['Tax_Id','TaxId','tax_id'],
        cost:           ['LandedCost','landed_cost','Cost','cost'],
      }
      const headerSet = new Set(parsed.headers)
      const fieldMap  = {}
      for (const [field, aliases] of Object.entries(ALIASES)) {
        const hit = aliases.find(a => headerSet.has(a))
        if (hit) fieldMap[field] = hit
      }
      if (!fieldMap.ean_barcode) return err(`EAN_Barcode column not found. Columns: ${parsed.headers.slice(0,12).join(', ')}`, 400)

      const now = new Date().toISOString()
      const byKey = new Map()
      let skipped = 0
      for (const row of parsed.rows) {
        const ean = (row[fieldMap.ean_barcode] || '').trim()
        if (!ean || ean === '0') { skipped++; continue }
        const saleRaw    = fieldMap.sale_rate     ? row[fieldMap.sale_rate]     : ''
        const wasRaw     = fieldMap.was_sale_rate ? row[fieldMap.was_sale_rate] : ''
        const saleRate   = saleRaw ? Number(saleRaw.replace(/[^0-9.-]/g, '')) : null
        const wasSaleRate = wasRaw ? Number(wasRaw.replace(/[^0-9.-]/g, '')) : null
        const costRaw    = fieldMap.cost ? row[fieldMap.cost] : ''
        const costNum    = costRaw ? Number(costRaw.replace(/[^0-9.-]/g, '')) : null
        byKey.set(ean, {
          ean_barcode:    ean,
          item_group:     fieldMap.item_group     ? (row[fieldMap.item_group]     || null) : null,
          item_subgrp_id: fieldMap.item_subgrp_id ? (row[fieldMap.item_subgrp_id] || null) : null,
          product_type:   fieldMap.product_type   ? (row[fieldMap.product_type]   || null) : null,
          sale_rate:      saleRate && !isNaN(saleRate) ? saleRate : null,
          was_sale_rate:  wasSaleRate != null && !isNaN(wasSaleRate) ? wasSaleRate : null,
          tax_id:         fieldMap.tax_id ? (row[fieldMap.tax_id] || null) : null,
          cost:           costNum != null && !isNaN(costNum) ? costNum : null,
          updated_at:     now
        })
      }
      const clean = Array.from(byKey.values())
      if (!clean.length) return json({ written: 0, skipped })
      const upRes = await fetch(`${env.SUPABASE_URL}/rest/v1/prices?on_conflict=ean_barcode`, {
        method: 'POST',
        headers: { 'apikey': env.SUPABASE_ANON_KEY, ...sbBearer(env.SUPABASE_ANON_KEY), 'Content-Type': 'application/json', 'Prefer': 'return=representation,resolution=merge-duplicates' },
        body: JSON.stringify(clean)
      })
      if (!upRes.ok) return err(`Upsert failed: ${(await upRes.text()).slice(0,400)}`, 400)
      const written = await upRes.json()
      return json({ written: written.length, skipped })
    }

    if (path === '/alt-barcodes/upload-excel' && method === 'POST') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const sheetArg = url.searchParams.get('sheet') || '1'
      const arrayBuffer = await request.arrayBuffer()
      if (!arrayBuffer || arrayBuffer.byteLength === 0) return err('Empty file', 400)

      const parsed = await parseExcelServerSide(arrayBuffer, sheetArg)
      if (parsed.error) return err(parsed.error, 400)

      const ALIASES = {
        barcode_no:     ['Barcode_No','barcode_no','BarcodeNo'],
        ean_barcode:    ['EAN_Barcode','ean_barcode','EAN'],
        item_name:      ['Item_Name','item_name','ItemName'],
        supl_id:        ['Supl_Id','supl_id','SuplId'],
        supplier_code:  ['Supplier_Code','supplier_code'],
        item_status:    ['Item_Status','item_status'],
        barcode_status: ['Barcode_Status','barcode_status'],
      }
      const headerSet = new Set(parsed.headers)
      const fieldMap  = {}
      for (const [field, aliases] of Object.entries(ALIASES)) {
        const hit = aliases.find(a => headerSet.has(a))
        if (hit) fieldMap[field] = hit
      }
      if (!fieldMap.barcode_no) return err(`Barcode_No column not found. Columns: ${parsed.headers.slice(0,12).join(', ')}`, 400)

      const now = new Date().toISOString()
      const byKey = new Map()
      let skipped = 0
      for (const row of parsed.rows) {
        const bc = (row[fieldMap.barcode_no] || '').trim()
        if (!bc || bc === '0') { skipped++; continue }
        const record = { barcode_no: bc, updated_at: now }
        for (const f of ['ean_barcode','item_name','supl_id','supplier_code','item_status','barcode_status']) {
          if (fieldMap[f]) { const v = (row[fieldMap[f]] || '').trim(); if (v) record[f] = v }
        }
        // Keyed on (barcode_no, ean_barcode) to match the table -- see the
        // longer note in /alt-barcodes/sync above.
        byKey.set(`${bc}\u0000${record.ean_barcode || ''}`, record)
      }
      const clean = Array.from(byKey.values())
      if (!clean.length) return json({ written: 0, skipped })
      const upRes = await fetch(`${env.SUPABASE_URL}/rest/v1/alt_barcodes?on_conflict=barcode_no,ean_barcode`, {
        method: 'POST',
        headers: { 'apikey': env.SUPABASE_ANON_KEY, ...sbBearer(env.SUPABASE_ANON_KEY), 'Content-Type': 'application/json', 'Prefer': 'return=representation,resolution=merge-duplicates' },
        body: JSON.stringify(clean)
      })
      if (!upRes.ok) return err(`Upsert failed: ${(await upRes.text()).slice(0,400)}`, 400)
      const written = await upRes.json()
      return json({ written: written.length, skipped })
    }

    // ── Back-office admin: stores ─────────────────────────────────────────
    // All /admin/* endpoints require back-office mode.

    if (path === '/admin/stores' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const rows = await db.select('stores', {
        select: 'id,store_code,store_name,region,area_id,is_active,created_at',
        order:  'store_code.asc'
      })
      return json(rows)
    }

    if (path === '/admin/stores' && method === 'POST') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const { store_code, store_name, region, area_id, is_active } = await request.json()
      if (!store_code || !store_name) return err('store_code and store_name are required', 400)

      const inserted = await db.insert('stores', {
        store_code, store_name,
        region:    region || null,
        area_id:   area_id || null,
        is_active: is_active !== false
      })
      const s = inserted[0] ?? inserted
      return json({ id: s.id, store_code: s.store_code, store_name: s.store_name, region: s.region, area_id: s.area_id, is_active: s.is_active, created_at: s.created_at }, 201)
    }

    const adminStoreMatch = path.match(/^\/admin\/stores\/([a-f0-9-]+)$/)
    if (adminStoreMatch && method === 'PATCH') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const id = adminStoreMatch[1]
      const body = await request.json()
      // Whitelist editable fields (never let the client overwrite pin_hash directly here).
      const updates = {}
      if (body.store_code !== undefined) updates.store_code = body.store_code
      if (body.store_name !== undefined) updates.store_name = body.store_name
      if (body.region     !== undefined) updates.region     = body.region
      if (body.area_id    !== undefined) updates.area_id    = body.area_id || null
      if (body.is_active  !== undefined) updates.is_active  = !!body.is_active
      if (!Object.keys(updates).length) return err('No editable fields supplied', 400)
      const updated = await db.update('stores', { id: `eq.${id}` }, updates)
      if (!updated.length) return err('Store not found', 404)
      const s = updated[0]
      return json({ id: s.id, store_code: s.store_code, store_name: s.store_name, region: s.region, is_active: s.is_active })
    }

    // ── Back-office admin: suppliers ─────────────────────────────────────

    if (path === '/admin/suppliers' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const rows = await db.select('suppliers', {
        select: 'id,supplier_code,supplier_name,is_active,created_at,updated_at',
        order:  'supplier_name.asc'
      })
      return json(rows)
    }

    if (path === '/admin/suppliers' && method === 'POST') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const { supplier_code, supplier_name, is_active } = await request.json()
      if (!supplier_name) return err('supplier_name required', 400)
      const inserted = await db.insert('suppliers', {
        supplier_code: supplier_code || null,
        supplier_name,
        is_active:     is_active !== false
      })
      return json(inserted[0] ?? inserted, 201)
    }

    // Bulk insert from a client-parsed CSV: body is an array of rows.
    // Each row: { supplier_code?, supplier_name }
    // Duplicates by supplier_code are upserted; supplier_name-only rows are
    // inserted as new (no dedupe — that's the admin's job for now).
    if (path === '/admin/suppliers/bulk' && method === 'POST') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const rows = await request.json()
      if (!Array.isArray(rows) || !rows.length) return err('Empty payload', 400)
      const clean = rows
        .filter(r => r && typeof r.supplier_name === 'string' && r.supplier_name.trim())
        .map(r => ({
          supplier_code: r.supplier_code?.trim() || null,
          supplier_name: r.supplier_name.trim(),
          is_active: true
        }))
      if (!clean.length) return err('No valid rows', 400)
      const inserted = await db.insert('suppliers', clean)
      return json({ inserted: inserted.length }, 201)
    }

    const adminSupplierMatch = path.match(/^\/admin\/suppliers\/([a-f0-9-]+)$/)
    if (adminSupplierMatch && method === 'PATCH') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const id = adminSupplierMatch[1]
      const body = await request.json()
      const updates = {}
      if (body.supplier_code !== undefined) updates.supplier_code = body.supplier_code
      if (body.supplier_name !== undefined) updates.supplier_name = body.supplier_name
      if (body.is_active     !== undefined) updates.is_active     = !!body.is_active
      if (!Object.keys(updates).length) return err('No editable fields supplied', 400)
      updates.updated_at = new Date().toISOString()
      const updated = await db.update('suppliers', { id: `eq.${id}` }, updates)
      if (!updated.length) return err('Supplier not found', 404)
      return json(updated[0])
    }

    if (adminSupplierMatch && method === 'DELETE') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const id = adminSupplierMatch[1]
      const removed = await db.remove('suppliers', { id: `eq.${id}` })
      if (!removed.length) return err('Supplier not found', 404)
      return json({ ok: true })
    }

    // ── Space Plan ───────────────────────────────────────────────────────
    // Store equipment-count collection. Equipment is hidden by default; the
    // grid + report only surface is_active equipment. Planned counts live per
    // (store, equipment) (the de-duplicated Column C); audited counts per
    // (store, equipment, category), latest value only.

    // Resolve the single target store for a Space Plan request, honouring the
    // session's store scope. Returns { storeId } or { error: Response }.
    const resolveSpaceStore = async (requested) => {
      const scope = await scopedStoreIds(db, session)
      if (requested) {
        if (scope !== null && !scope.includes(requested)) return { error: err('Store not in your scope', 403) }
        return { storeId: requested }
      }
      if (scope !== null && scope.length === 1) return { storeId: scope[0] }
      return { storeId: null }  // back office / multi-store user hasn't picked one yet
    }

    // ── Stock Count Requests ─────────────────────────────────────────────
    // Buying office asks stores to count a product (or short list) across
    // shop floor + warehouse; the request appears at the top of the Stock
    // Count HO task (type H). Store counts per product; Buying pulls totals.
    // Requests stored in stock_count_requests (product list is a jsonb
    // snapshot); per-store counts in stock_count_lines.
    const scReqClamp = (v) => {
      if (v === '' || v === null || v === undefined) return null
      const n = Math.round(Number(v))
      return Number.isFinite(n) && n >= 0 ? n : null
    }
    // Does a request target this store? all / by area / specific stores.
    const scTargets = (r, store) =>
      r.applies_to === 'all'
      || (Array.isArray(r.store_ids) && r.store_ids.includes(store.id))
      || (store.area_id && Array.isArray(r.area_ids) && r.area_ids.includes(store.area_id))

    // Store side: active requests that target the given store, each with the
    // store's own count lines so far (for progress + prefilling).
    if (path === '/stock-count/active' && method === 'GET') {
      const sid = url.searchParams.get('storeId')
      if (!sid) return err('storeId required', 400)
      const scope = await scopedStoreIds(db, session)
      if (Array.isArray(scope) && !scope.includes(sid)) return err('Store not in your scope', 403)
      const [store] = await db.select('stores', { select: 'id,area_id', id: `eq.${sid}`, limit: '1' })
      if (!store) return err('Unknown store', 404)
      const reqs = await db.select('stock_count_requests', { select: '*', status: 'eq.active', order: 'created_at.desc' })
      const targeted = reqs.filter(r => scTargets(r, store))
      let lines = []
      if (targeted.length) {
        lines = await db.select('stock_count_lines', {
          select: '*', store_id: `eq.${sid}`,
          request_id: `in.(${targeted.map(r => r.id).join(',')})`
        })
      }
      const byReq = {}
      for (const l of lines) (byReq[l.request_id] ||= []).push(l)
      return json(targeted.map(r => ({ ...r, lines: byReq[r.id] || [] })))
    }

    // Store side: save (upsert) one product's count for this store.
    if (path === '/stock-count/lines' && method === 'POST') {
      const body = await request.json()
      const sid = body.store_id
      if (!sid || !body.request_id || (body.product_code === undefined || body.product_code === null || body.product_code === ''))
        return err('request_id, store_id and product_code are required', 400)
      const scope = await scopedStoreIds(db, session)
      if (Array.isArray(scope) && !scope.includes(sid)) return err('Store not in your scope', 403)
      const [req] = await db.select('stock_count_requests', { select: '*', id: `eq.${body.request_id}`, limit: '1' })
      if (!req || req.status !== 'active') return err('Request is not active', 400)
      const prod = (Array.isArray(req.products) ? req.products : []).find(p => String(p.code) === String(body.product_code))
      if (!prod) return err('Product is not part of this request', 400)
      const row = {
        request_id: body.request_id, store_id: sid, product_code: String(body.product_code),
        product_name: prod.name || body.product_name || null,
        floor_qty:     req.count_floor     ? scReqClamp(body.floor_qty)     : null,
        warehouse_qty: req.count_warehouse ? scReqClamp(body.warehouse_qty) : null,
        counted_by_name: session.display_name || session.username || 'unknown',
        counted_by_user_id: session.user_id || null,
        counted_at: new Date().toISOString()
      }
      const saved = await db.upsert('stock_count_lines', [row], 'request_id,store_id,product_code')
      return json(saved[0] ?? saved)
    }

    // Buying side: list requests with progress.
    if (path === '/stock-count/requests' && method === 'GET') {
      if (!canCreateTasks(session)) return err('Forbidden', 403)
      const includeClosed = url.searchParams.get('all') === '1'
      const params = { select: '*', order: 'created_at.desc' }
      if (!includeClosed) params.status = 'eq.active'
      const reqs = await db.select('stock_count_requests', params)
      const progress = {}
      if (reqs.length) {
        const lines = await db.select('stock_count_lines', {
          select: 'request_id,store_id,counted_at',
          request_id: `in.(${reqs.map(r => r.id).join(',')})`
        })
        for (const l of lines) {
          const p = (progress[l.request_id] ||= { stores: new Set(), lines: 0 })
          p.lines++; p.stores.add(l.store_id)
        }
      }
      const stores = await db.select('stores', { select: 'id,area_id,is_active' })
      const active = stores.filter(s => s.is_active)
      const targetCount = (r) => {
        if (r.applies_to === 'all') return active.length
        const set = new Set()
        for (const s of active) {
          if ((r.store_ids || []).includes(s.id)) set.add(s.id)
          else if (s.area_id && (r.area_ids || []).includes(s.area_id)) set.add(s.id)
        }
        return set.size
      }
      return json(reqs.map(r => ({
        ...r,
        stores_counted:  progress[r.id] ? progress[r.id].stores.size : 0,
        lines_counted:   progress[r.id] ? progress[r.id].lines : 0,
        stores_targeted: targetCount(r)
      })))
    }

    // Buying side: create a request.
    if (path === '/stock-count/requests' && method === 'POST') {
      if (!canCreateTasks(session)) return err('Forbidden', 403)
      const body = await request.json()
      const products = (Array.isArray(body.products) ? body.products : [])
        .map(p => ({ code: String(p.code || '').trim(), name: String(p.name || '').trim(), dept: String(p.dept || '').trim() || null }))
        .filter(p => p.code)
      if (!products.length) return err('Add at least one product', 400)
      const countFloor = body.count_floor !== false
      const countWare  = body.count_warehouse !== false
      if (!countFloor && !countWare) return err('Pick at least one count location', 400)
      const scope = body.scope || {}
      const allStores = !!scope.all_stores
      const areaIds   = Array.isArray(scope.area_ids)  ? scope.area_ids  : []
      const storeIds  = Array.isArray(scope.store_ids) ? scope.store_ids : []
      let appliesTo = 'all'
      if (!allStores) {
        if (areaIds.length)       appliesTo = 'area'
        else if (storeIds.length) appliesTo = 'stores'
        else return err('Choose which stores to send to', 400)
      }
      const ins = await db.insert('stock_count_requests', {
        title: String(body.title || '').trim() || null,
        products, applies_to: appliesTo,
        area_ids:  allStores ? [] : areaIds,
        store_ids: allStores ? [] : storeIds,
        count_floor: countFloor, count_warehouse: countWare, status: 'active',
        created_by_name: session.display_name || session.username || null,
        created_by_user_id: session.user_id || null,
        created_at: new Date().toISOString()
      })
      return json(ins[0] ?? ins, 201)
    }

    // Buying side: close / reopen a request.
    const scReqMatch = path.match(/^\/stock-count\/requests\/([a-f0-9-]{36})$/)
    if (scReqMatch && method === 'PATCH') {
      if (!canCreateTasks(session)) return err('Forbidden', 403)
      const body = await request.json()
      const status = body.status === 'closed' ? 'closed' : 'active'
      const upd = await db.update('stock_count_requests', { id: `eq.${scReqMatch[1]}` }, {
        status, closed_at: status === 'closed' ? new Date().toISOString() : null
      })
      return json(upd[0] ?? upd)
    }

    // Buying side: flat report for one request (on-page table + Excel export).
    if (path === '/stock-count/report' && method === 'GET') {
      if (!canCreateTasks(session)) return err('Forbidden', 403)
      const reqId = url.searchParams.get('request_id')
      if (!reqId) return err('request_id required', 400)
      const [req] = await db.select('stock_count_requests', { select: '*', id: `eq.${reqId}`, limit: '1' })
      if (!req) return err('Unknown request', 404)
      const scope = await scopedStoreIds(db, session)
      const allLines = await db.select('stock_count_lines', { select: '*', request_id: `eq.${reqId}` })
      const lines = Array.isArray(scope) ? allLines.filter(l => scope.includes(l.store_id)) : allLines
      const storeIds = [...new Set(lines.map(l => l.store_id))]
      const stores = storeIds.length
        ? await db.select('stores', { select: 'id,store_code,store_name', id: `in.(${storeIds.join(',')})` })
        : []
      const sMap = Object.fromEntries(stores.map(s => [s.id, s]))
      const COLS    = ['store_code','store_name','product_code','product_name','floor','warehouse','total','counted_by','counted_at']
      const HEADERS = ['Store Code','Store','Barcode','Product','Shop Floor','Warehouse','Total','Counted By','Counted At']
      const rows = lines.map(l => {
        const f = l.floor_qty, w = l.warehouse_qty
        const s = sMap[l.store_id] || {}
        return {
          store_code: s.store_code || '', store_name: s.store_name || '',
          product_code: l.product_code, product_name: l.product_name || '',
          floor: f == null ? '' : f, warehouse: w == null ? '' : w,
          total: (f == null && w == null) ? '' : (f || 0) + (w || 0),
          counted_by: l.counted_by_name || '',
          counted_at: l.counted_at ? fmtReportDate(l.counted_at) : ''
        }
      })
      rows.sort((a, b) => (a.store_code + '|' + a.product_name).localeCompare(b.store_code + '|' + b.product_name))
      return json({
        request: { id: req.id, title: req.title, products: req.products, count_floor: req.count_floor, count_warehouse: req.count_warehouse, status: req.status },
        cols: COLS, headers: HEADERS, rows
      })
    }

    if (path === '/space-plan/grid' && method === 'GET') {
      const r = await resolveSpaceStore(url.searchParams.get('storeId'))
      if (r.error) return r.error
      const equipment     = await db.select('space_plan_equipment',  { select: 'id,name,sort_order', is_active: 'eq.true', order: 'sort_order.asc' })
      const categories    = await db.select('space_plan_categories', { select: 'id,name,sort_order', is_active: 'eq.true', order: 'sort_order.asc' })
      const subcategories = await db.select('space_plan_equipment_subcategory', { select: 'id,equipment_id,name,sort_order', is_active: 'eq.true', order: 'sort_order.asc' })
      let planned = [], counts = []
      if (r.storeId) {
        planned = await db.select('space_plan_planned', { select: 'equipment_id,planned_count', store_id: `eq.${r.storeId}` })
        counts  = await db.select('space_plan_counts',  { select: 'equipment_id,subcategory_id,category_id,audited_count', store_id: `eq.${r.storeId}` })
      }
      return json({ store_id: r.storeId, equipment, categories, subcategories, planned, counts })
    }

    if (path === '/space-plan/counts' && method === 'POST') {
      const body = await request.json()
      const r = await resolveSpaceStore(body.store_id)
      if (r.error) return r.error
      if (!r.storeId) return err('store_id required', 400)
      const cells = Array.isArray(body.cells) ? body.cells : []
      const uuid = /^[a-f0-9-]{36}$/
      const now  = new Date().toISOString()
      const who  = session.display_name || session.username || 'unknown'
      const rows = []
      for (const c of cells) {
        if (!uuid.test(c.equipment_id || '') || !uuid.test(c.category_id || '')) continue
        const subId = uuid.test(c.subcategory_id || '') ? c.subcategory_id : null
        let v = c.audited_count
        if (v === '' || v === null || v === undefined) v = null
        else { v = Number(v); if (!Number.isFinite(v) || v < 0) continue; v = Math.round(v) }
        rows.push({ store_id: r.storeId, equipment_id: c.equipment_id, subcategory_id: subId, category_id: c.category_id, audited_count: v, updated_by_name: who, updated_at: now })
      }
      if (!rows.length) return json({ saved: 0 })
      const saved = await db.upsert('space_plan_counts', rows, 'store_id,equipment_id,subcategory_id,category_id')
      return json({ saved: saved.length })
    }

    // Flat-row report for Excel export (client-side downloadExcel consumes {cols,headers,rows}).
    if (path === '/space-plan/report' && method === 'GET') {
      const SP_COLS    = ['store_code','store_name','equipment','subcategory','planned_count','category','audited_count','equipment_audited_total','equipment_variance','last_count_date']
      const SP_HEADERS = ['Store Code','Store Name','Equipment','Subcategory','Planned Equipment Count','Category','Audited Department Equipment Count','Equipment Audited Total','Equipment Variance','Latest Count Date']
      const scope = await scopedStoreIds(db, session)
      const wanted = (url.searchParams.get('storeId') || '').split(',').map(s => s.trim()).filter(s => s && s !== 'all')
      let storeIds = null
      if (wanted.length) storeIds = scope === null ? wanted : wanted.filter(id => scope.includes(id))
      else               storeIds = scope                      // null = all, [...] = scoped, [] = none
      if (Array.isArray(storeIds) && !storeIds.length) return json({ cols: SP_COLS, headers: SP_HEADERS, rows: [] })

      const equipment     = await db.select('space_plan_equipment',  { select: 'id,name,sort_order', is_active: 'eq.true', order: 'sort_order.asc' })
      const categories    = await db.select('space_plan_categories', { select: 'id,name,sort_order', is_active: 'eq.true', order: 'sort_order.asc' })
      const subcategories = await db.select('space_plan_equipment_subcategory', { select: 'id,equipment_id,name,sort_order', is_active: 'eq.true', order: 'sort_order.asc' })
      const storeParams = { select: 'id,store_code,store_name', order: 'store_code.asc' }
      if (Array.isArray(storeIds)) storeParams['id'] = `in.(${storeIds.join(',')})`
      const stores = await db.select('stores', storeParams)
      const idList = stores.map(s => s.id)
      if (!idList.length || !equipment.length) return json({ cols: SP_COLS, headers: SP_HEADERS, rows: [] })

      // Subcategories grouped by equipment (empty list = no subcategory level).
      const subsByEq = new Map()
      for (const s of subcategories) {
        if (!subsByEq.has(s.equipment_id)) subsByEq.set(s.equipment_id, [])
        subsByEq.get(s.equipment_id).push(s)
      }

      const inStores = `in.(${idList.join(',')})`
      const planned = await db.select('space_plan_planned', { select: 'store_id,equipment_id,planned_count', store_id: inStores })
      const counts  = await db.select('space_plan_counts',  { select: 'store_id,equipment_id,subcategory_id,category_id,audited_count,updated_at', store_id: inStores })

      const plannedMap = new Map(planned.map(p => [`${p.store_id}|${p.equipment_id}`, p.planned_count]))
      const countMap = new Map()   // store|eq|sub|cat -> cell  (sub = '' when none)
      const totalMap = new Map()   // store|eq -> sum of all audited (across subcategories)
      for (const c of counts) {
        countMap.set(`${c.store_id}|${c.equipment_id}|${c.subcategory_id || ''}|${c.category_id}`, c)
        if (c.audited_count != null) {
          const k = `${c.store_id}|${c.equipment_id}`
          totalMap.set(k, (totalMap.get(k) || 0) + c.audited_count)
        }
      }
      const rows = []
      for (const st of stores) {
        for (const e of equipment) {
          const pc   = plannedMap.has(`${st.id}|${e.id}`) ? plannedMap.get(`${st.id}|${e.id}`) : null
          const tot  = totalMap.get(`${st.id}|${e.id}`) || 0
          const subs = subsByEq.get(e.id) || [null]   // [null] = equipment with no subcategory level
          for (const sub of subs) {
            for (const cat of categories) {
              const cell = countMap.get(`${st.id}|${e.id}|${sub ? sub.id : ''}|${cat.id}`)
              rows.push({
                store_code: st.store_code, store_name: st.store_name,
                equipment: e.name, subcategory: sub ? sub.name : '',
                planned_count: pc, category: cat.name,
                audited_count: cell?.audited_count ?? '',
                equipment_audited_total: tot,
                equipment_variance: pc == null ? '' : (tot - pc),
                last_count_date: cell?.updated_at ? fmtReportDate(cell.updated_at) : ''
              })
            }
          }
        }
      }
      return json({ cols: SP_COLS, headers: SP_HEADERS, rows })
    }

    // ── Competition capture ──────────────────────────────────────────────
    // Operations/store users record competitors around each store. One row per
    // competitor; store-scoped like Space Plan. Collected-by / updated-by are
    // taken from the session (never trusted from the client).
    const COMPETITOR_COLS =
      'id,store_id,retailer_name,retailer_type,size_vs_us,status,distance_band,' +
      'distance_value,distance_unit,travel,direct,price_vs_us,threat,setting,details,' +
      'collected_by_name,updated_by_name,created_at,updated_at'
    const COMP_EDITABLE = ['retailer_name','retailer_type','size_vs_us','status','distance_band','distance_unit','travel','direct','price_vs_us','threat','setting','details']
    const whoName = () => session.display_name || session.username || 'unknown'
    const numOrNull = (v) => {
      if (v === '' || v === null || v === undefined) return null
      const n = Number(v)
      return Number.isFinite(n) ? n : null
    }

    // Shared, user-extensible retailer master list for the dropdown.
    if (path === '/competitors/retailers' && method === 'GET') {
      const rows = await db.select('competitor_retailers', { select: 'id,name', is_active: 'eq.true', order: 'name.asc' })
      return json(rows)
    }
    if (path === '/competitors/retailers' && method === 'POST') {
      const body = await request.json()
      const name = String(body.name || '').trim()
      if (!name) return err('name required', 400)
      // Exact, case-insensitive match. ilike treated * and _ in a typed name as
      // wildcards, so a new retailer could resolve to some other existing one.
      const all = await db.select('competitor_retailers', { select: 'id,name' })
      const existing = all.find(r => String(r.name || '').trim().toLowerCase() === name.toLowerCase())
      if (existing) return json(existing)
      const inserted = await db.insert('competitor_retailers', { name, is_active: true, created_by_user_id: session.user_id || null, created_at: new Date().toISOString() })
      return json(inserted[0] ?? inserted, 201)
    }

    // Flat-row report for Excel export (client downloadExcel consumes {cols,headers,rows}).
    if (path === '/competitors/report' && method === 'GET') {
      const C_COLS    = ['store_code','store_name','region','retailer_name','retailer_type','size_vs_us','distance_band','distance_value','distance_unit','travel','status','direct','price_vs_us','threat','setting','details','collected_by','collected_at','updated_by','updated_at']
      const C_HEADERS = ['Store Code','Store Name','Region','Retailer','Type','Size vs Us','Distance Band','Distance','Unit','Travel','Status','Direct','Price vs Us','Threat','Setting','Details','Collected By','Collected At','Updated By','Last Updated']
      const scope = await scopedStoreIds(db, session)
      const wanted = (url.searchParams.get('storeId') || '').split(',').map(s => s.trim()).filter(s => s && s !== 'all')
      let storeIds = null
      if (wanted.length) storeIds = scope === null ? wanted : wanted.filter(id => scope.includes(id))
      else               storeIds = scope
      if (Array.isArray(storeIds) && !storeIds.length) return json({ cols: C_COLS, headers: C_HEADERS, rows: [] })

      const storeParams = { select: 'id,store_code,store_name,region', order: 'store_code.asc' }
      if (Array.isArray(storeIds)) storeParams['id'] = `in.(${storeIds.join(',')})`
      const stores = await db.select('stores', storeParams)
      const idList = stores.map(s => s.id)
      if (!idList.length) return json({ cols: C_COLS, headers: C_HEADERS, rows: [] })
      const storeMap = Object.fromEntries(stores.map(s => [s.id, s]))

      const comps = await db.select('store_competitors', {
        select: COMPETITOR_COLS,
        store_id: `in.(${idList.join(',')})`,
        is_active: 'eq.true',
        order: 'store_id.asc,updated_at.desc'
      })
      const rows = comps.map(c => ({
        store_code:     storeMap[c.store_id]?.store_code || '',
        store_name:     storeMap[c.store_id]?.store_name || '',
        region:         storeMap[c.store_id]?.region || '',
        retailer_name:  c.retailer_name || '',
        retailer_type:  c.retailer_type || '',
        size_vs_us:     c.size_vs_us || '',
        distance_band:  c.distance_band || '',
        distance_value: c.distance_value ?? '',
        distance_unit:  c.distance_unit || '',
        travel:         c.travel || '',
        status:         c.status || '',
        direct:         c.direct || '',
        price_vs_us:    c.price_vs_us || '',
        threat:         c.threat || '',
        setting:        c.setting || '',
        details:        c.details || '',
        collected_by:   c.collected_by_name || '',
        collected_at:   c.created_at ? fmtReportDate(c.created_at) : '',
        updated_by:     c.updated_by_name || '',
        updated_at:     c.updated_at ? fmtReportDate(c.updated_at) : ''
      }))
      return json({ cols: C_COLS, headers: C_HEADERS, rows })
    }

    // List competitors for the resolved store.
    if (path === '/competitors' && method === 'GET') {
      const r = await resolveSpaceStore(url.searchParams.get('storeId'))
      if (r.error) return r.error
      if (!r.storeId) return json({ store_id: null, competitors: [] })
      const competitors = await db.select('store_competitors', {
        select: COMPETITOR_COLS,
        store_id: `eq.${r.storeId}`,
        is_active: 'eq.true',
        order: 'updated_at.desc'
      })
      return json({ store_id: r.storeId, competitors })
    }

    // Create a competitor.
    if (path === '/competitors' && method === 'POST') {
      const body = await request.json()
      const r = await resolveSpaceStore(body.store_id)
      if (r.error) return r.error
      if (!r.storeId) return err('store_id required', 400)
      const name = String(body.retailer_name || '').trim()
      if (!name) return err('retailer_name required', 400)
      const now = new Date().toISOString()
      const rec = { store_id: r.storeId, retailer_name: name, is_active: true,
        distance_value: numOrNull(body.distance_value),
        collected_by_user_id: session.user_id || null, collected_by_name: whoName(),
        updated_by_user_id: session.user_id || null, updated_by_name: whoName(),
        created_at: now, updated_at: now }
      for (const f of COMP_EDITABLE) if (f !== 'retailer_name' && body[f] !== undefined) rec[f] = body[f] === '' ? null : body[f]
      const inserted = await db.insert('store_competitors', rec)
      return json(inserted[0] ?? inserted, 201)
    }

    // Update / delete a single competitor (scope-checked against its store).
    const compMatch = path.match(/^\/competitors\/([a-f0-9-]{36})$/)
    if (compMatch && (method === 'PATCH' || method === 'DELETE')) {
      const id = compMatch[1]
      const existing = await db.select('store_competitors', { select: 'id,store_id', id: `eq.${id}`, limit: '1' })
      if (!existing.length) return err('Not found', 404)
      const r = await resolveSpaceStore(existing[0].store_id)
      if (r.error) return r.error
      const now = new Date().toISOString()
      if (method === 'DELETE') {
        await db.update('store_competitors', { id: `eq.${id}` }, { is_active: false, updated_at: now, updated_by_user_id: session.user_id || null, updated_by_name: whoName() })
        return json({ deleted: true })
      }
      const body = await request.json()
      const updates = { updated_at: now, updated_by_user_id: session.user_id || null, updated_by_name: whoName() }
      for (const f of COMP_EDITABLE) if (body[f] !== undefined) updates[f] = body[f] === '' ? null : body[f]
      if (body.distance_value !== undefined) updates.distance_value = numOrNull(body.distance_value)
      const upd = await db.update('store_competitors', { id: `eq.${id}` }, updates)
      return json(upd[0] ?? upd)
    }

    // ── Pricing (back office only) ────────────────────────────────────────
    // Records selected in Reports are snapshot-copied into pricing_items and
    // priced on the Pricing page. Deleting there removes only the copy.
    const VAT_PCT = { standard: 23, reduced: 13.5, nine: 9, zero: 0, exempted: 0 }
    const vatPctOf = (code) => {
      if (code == null || String(code).trim() === '') return null
      const v = VAT_PCT[String(code).trim().toLowerCase()]
      return v === undefined ? 9999 : v   // sentinel: unrecognised Tax_Id value
    }
    const marginOf = (newSp, vatCode, cost) => {
      const sp = Number(newSp), c = Number(cost), pct = vatPctOf(vatCode)
      if (!Number.isFinite(sp) || sp <= 0 || !Number.isFinite(c) || pct == null || pct === 9999) return null
      const net = sp / (1 + pct / 100)
      return Math.round(((net - c) / net) * 1000) / 10   // 1 decimal
    }

    // POST /pricing/items { record_ids: [...] } — copy selected records in.
    if (path === '/pricing/items' && method === 'POST') {
      if (!isBackOffice(session)) return err('Forbidden', 403)
      const body = await request.json()
      const ids = (Array.isArray(body.record_ids) ? body.record_ids : []).filter(id => /^[a-f0-9-]{36}$/.test(id))
      if (!ids.length) return err('record_ids required', 400)

      const records = await db.select('task_records', { select: '*', id: `in.(${ids.join(',')})` })
      const already = await db.select('pricing_items', { select: 'task_record_id', task_record_id: `in.(${ids.join(',')})` })
      const seen = new Set(already.map(r => r.task_record_id))

      // Price-list join for cost / VAT / current price (chunked — EANs in batches).
      const eans = [...new Set(records.map(r => r.product_barcode).filter(Boolean))]
      const priceMap = {}
      for (let i = 0; i < eans.length; i += 200) {
        const chunk = eans.slice(i, i + 200)
        const rows = await db.select('prices', { select: 'ean_barcode,sale_rate,tax_id,cost', ean_barcode: `in.(${chunk.join(',')})` })
        for (const p of rows) priceMap[p.ean_barcode] = p
      }

      const now = new Date().toISOString()
      const who = session.display_name || session.username || 'unknown'
      const toInsert = []
      for (const rec of records) {
        if (seen.has(rec.id)) continue
        const pr = rec.product_barcode ? priceMap[rec.product_barcode] : null
        toInsert.push({
          task_record_id:        rec.id,
          store_id:              rec.store_id,
          product_code:          rec.product_code || null,
          product_barcode:       rec.product_barcode || null,
          record:                rec,                        // full snapshot — survives retention purge
          cost:                  pr?.cost ?? null,
          tax_id:                pr?.tax_id ?? null,
          current_selling_price: pr?.sale_rate ?? null,
          vat_rate:              pr?.tax_id ?? null,         // pre-fill the dropdown from Tax_Id
          pricing_status:        'to_price',
          added_by_name:         who,
          created_at:            now,
          updated_at:            now
        })
      }
      if (toInsert.length) {
        await db.insert('pricing_items', toInsert)
        const backIds = toInsert.map(t => t.task_record_id)
        // Stamp the original so the report can tell "in Pricing, not priced yet"
        // from "never sent". Nothing else records that: the pricing_items row is
        // HARD deleted on removal, so a join has nothing left to find, and
        // priced_at / pricing_removed_at only ever describe what happened AFTER
        // this point.
        //
        // Re-sending a previously-removed record puts it back in Pricing, so the
        // "removed" marker is cleared in the same write -- otherwise the row
        // would report itself as both currently in Pricing and removed from it.
        try {
          await db.update('task_records', { id: `in.(${backIds.join(',')})` },
                          { sent_to_pricing_at: now, pricing_removed_at: null })
        } catch { /* cosmetic — the record may already have been purged */ }
        // One insert for the batch, not one per record: a Worker is capped at 50
        // subrequests and a large send would otherwise lose most of its history
        // silently, exactly as the bulk-clear loop once did.
        await writeTaskEvents(db, backIds.map(rid => activityEventRow({
          record_id: rid, event_type: 'pricing_sent', session,
          note: 'Sent to Pricing'
        })))
      }
      return json({ added: toInsert.length, skipped: records.length - toInsert.length })
    }

    // POST /pricing/send-to-price-intelligence { record_ids: [...] }
    // Push selected records' PRODUCT CODES (the Homesavers item code) to the
    // Homesavers Price Intelligence app's Pricing console. Only the product code
    // is sent — nothing else. Each code is CHECKED AGAINST THE ITEM MASTER
    // (product_master.product_code) first; codes not in the master are skipped
    // and reported back, never sent. HPI runs its own Item-Master check too and
    // reports any it does not recognise.
    //
    // In task_records the Homesavers item code lives in `product_barcode`
    // (the field names are swapped there: product_code holds the scanned retail
    // barcode, product_barcode holds the item code). So the code sent is
    // rec.product_barcode.
    if (path === '/pricing/send-to-price-intelligence' && method === 'POST') {
      if (!isBackOffice(session)) return err('Forbidden', 403)
      if (!env.HPI_SCANNER_KEY)
        return err('Price Intelligence link is not configured yet (HPI_SCANNER_KEY).', 503)
      const body = await request.json()
      const ids = (Array.isArray(body.record_ids) ? body.record_ids : []).filter(id => /^[a-f0-9-]{36}$/.test(id))
      if (!ids.length) return err('record_ids required', 400)

      const records = await db.select('task_records', { select: 'id,product_barcode,notes,details', id: `in.(${ids.join(',')})` })
      // The item code is product_barcode; dedupe and drop blanks.
      const codes = [...new Set(records.map(r => (r.product_barcode || '').trim()).filter(Boolean))]
      if (!codes.length) return err('None of the selected records has a product code.', 400)

      // Item Master check — keep only codes that exist in product_master.
      const inMaster = new Set()
      for (let i = 0; i < codes.length; i += 200) {
        const chunk = codes.slice(i, i + 200)
        const rows = await db.select('product_master', { select: 'product_code', product_code: `in.(${chunk.map(c => `"${c}"`).join(',')})` })
        for (const r of rows) inMaster.add(String(r.product_code))
      }
      const valid   = codes.filter(c => inMaster.has(c))
      const notInMaster = codes.filter(c => !inMaster.has(c))
      // Batch name agreed with HPI: "Scanner DD-MM-YYYY HH:MM:SS" (Irish time),
      // used as the batch title exactly as sent. A new name = a new batch.
      const batchName = `Scanner ${fmtDublinStamp(new Date())}`
      if (!valid.length) return json({
        sent: 0, added: 0, already: 0, batch_id: null, url: null, batch_name: batchName,
        not_added: [], not_in_item_master: notInMaster
      })

      // Notes and Reason Code per product (owner, 9 Dec 2026). Notes = the
      // record's `notes`; Reason Code = details.reason_code (only Wrong Prices /
      // Wrong Was-Now tasks have one). Empty string when a record has none. When
      // several selected records share a product code, their distinct non-empty
      // values are joined with " | " so nothing is lost.
      const detailOf = new Map()   // code -> { notes:Set, reasons:Set }
      for (const r of records) {
        const code = (r.product_barcode || '').trim()
        if (!code) continue
        const d = detailOf.get(code) || { notes: new Set(), reasons: new Set() }
        const n = typeof r.notes === 'string' ? r.notes.trim() : ''
        const rc = r.details && typeof r.details.reason_code === 'string' ? r.details.reason_code.trim() : ''
        if (n) d.notes.add(n)
        if (rc) d.reasons.add(rc)
        detailOf.set(code, d)
      }
      const products = valid.map(c => {
        const d = detailOf.get(c) || { notes: new Set(), reasons: new Set() }
        return { product_code: c, notes: [...d.notes].join(' | '), reason_code: [...d.reasons].join(' | ') }
      })

      // Forward to HPI (server-to-server, Bearer = the shared key). Agreed body:
      // { batch_name, product_codes, sent_by } plus `products` (one entry per
      // code with notes + reason_code). product_codes stays so the send keeps
      // working on an HPI that does not read `products` yet.
      const base = String(env.HPI_API_URL || 'https://app.homesavers-priceintelligence.workers.dev/api').replace(/\/+$/, '')
      const endpoint = /\/machine\/pricing\/scanner$/.test(base) ? base : `${base}/machine/pricing/scanner`
      let piRes
      try {
        const resp = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${env.HPI_SCANNER_KEY}` },
          body: JSON.stringify({
            batch_name:    batchName,
            product_codes: valid,
            sent_by:       session.display_name || session.username || null,
            products
          })
        })
        const text = await resp.text()
        let data = null; try { data = text ? JSON.parse(text) : null } catch {}
        if (resp.status === 401) return err('Price Intelligence refused the key (401). The Scanner\'s HPI_SCANNER_KEY and Price Intelligence\'s SCANNER_SECRET must hold the same value.', 502)
        if (!resp.ok) return err(`Price Intelligence rejected the send (${resp.status})${data?.error?.message ? ': ' + data.error.message : ''}`, 502)
        piRes = data || {}
      } catch (e) {
        return err('Could not reach Price Intelligence: ' + (e?.message || 'network error'), 502)
      }

      return json({
        sent:       valid.length,
        added:      piRes.added ?? 0,
        already:    piRes.already ?? 0,
        batch_id:   piRes.batch_id ?? null,
        url:        piRes.url ?? null,
        batch_name: batchName,
        not_added:  Array.isArray(piRes.not_added) ? piRes.not_added : [],  // in our master, not HPI's
        not_in_item_master: notInMaster      // not in our master, never sent
      })
    }

    // GET /pricing/items?status=to_price|priced&task_type=B,G&from=&to= — the Pricing page grid.
    if (path === '/pricing/items' && method === 'GET') {
      if (!isBackOffice(session)) return err('Forbidden', 403)
      const status = url.searchParams.get('status')
      const params = { select: '*', order: 'created_at.desc' }
      if (status && status !== 'all') params['pricing_status'] = `eq.${status}`
      const [rawItems, stores, taskTypes] = await Promise.all([
        db.select('pricing_items', params),
        db.select('stores', { select: 'id,store_code,store_name' }),
        db.select('task_types', { select: 'code,name' })
      ])
      const items = filterPricingItems(rawItems, {
        task_type: url.searchParams.get('task_type'),
        from:      url.searchParams.get('from'),
        to:        url.searchParams.get('to')
      })
      const sMap  = Object.fromEntries(stores.map(s => [s.id, s]))
      const ttMap = Object.fromEntries(taskTypes.map(t => [t.code, t.name]))

      // Annotate each item with live message count and notes presence so the
      // Pricing grid can surface comment/message bubbles without a second fetch.
      let msgCountMap = {}
      const recordIds = items.map(it => it.task_record_id).filter(Boolean)
      if (recordIds.length) {
        const msgRows = await db.select('task_record_messages', {
          select:    'record_id',
          record_id: `in.(${recordIds.join(',')})`,
          limit:     '10000'
        }).catch(() => [])
        for (const m of msgRows) {
          msgCountMap[m.record_id] = (msgCountMap[m.record_id] || 0) + 1
        }
      }

      return json(items.map(it => ({
        ...it,
        store_code:     sMap[it.store_id]?.store_code || '',
        store_name:     sMap[it.store_id]?.store_name || '',
        task_type_name: ttMap[it.record?.task_type] || it.record?.task_type || '',
        details_fmt:    fmtDetails(it.record?.details),
        message_count:  msgCountMap[it.task_record_id] || 0,
        has_notes:      !!(it.record?.review_notes)
      })))
    }

    // GET /pricing/report?status=&task_type=&from=&to= — flat rows for the Excel export.
    if (path === '/pricing/report' && method === 'GET') {
      if (!isBackOffice(session)) return err('Forbidden', 403)
      const status = url.searchParams.get('status')
      const params = { select: '*', order: 'created_at.desc' }
      if (status && status !== 'all') params['pricing_status'] = `eq.${status}`
      const [rawItems, stores, taskTypes] = await Promise.all([
        db.select('pricing_items', params),
        db.select('stores', { select: 'id,store_code,store_name,region' }),
        db.select('task_types', { select: 'code,name' })
      ])
      const items = filterPricingItems(rawItems, {
        task_type: url.searchParams.get('task_type'),
        from:      url.searchParams.get('from'),
        to:        url.searchParams.get('to')
      })
      const sMap  = Object.fromEntries(stores.map(s => [s.id, s]))
      const ttMap = Object.fromEntries(taskTypes.map(t => [t.code, t.name]))
      // Column order mirrors the Pricing page grid (user-specified), with the
      // audit/meta fields appended at the end.
      const P_COLS    = ['barcode_no','product_barcode','description','details','record_notes','cost','current_selling_price','new_selling_price','vat_rate','vat_pct','margin_pct','pricing_notes','photo_product_url','photo_barcode_url','task_type','item_status','barcode_status','pricing_status','store_code','store_name','region','record_date','uom','quantity','supl_id','supplier_code','record_status','tax_id','added_by','added_at','priced_by','priced_at']
      const P_HEADERS = ['Product Barcode','Product Code','Product Description','Details','Record Notes','Cost','Current Selling Price','New Selling Price','VAT Rate','VAT %','Margin %','Pricing Notes','Product Photo','Barcode Photo','Task','Item Status','Barcode Status','Pricing Status','Store Code','Store Name','Region','Record Date','UOM','Quantity','Supplier','Supplier Code','Record Status','Tax Id','Added By','Added At','Priced By','Priced At']
      const rows = items.map(it => {
        const r = it.record || {}
        const st = sMap[it.store_id]
        const pct = vatPctOf(it.vat_rate)
        return {
          store_code:     st?.store_code || '',
          store_name:     st?.store_name || '',
          region:         st?.region || '',
          task_type:      ttMap[r.task_type] || r.task_type || '',
          record_date:    r.created_at ? fmtReportDate(r.created_at) : '',
          barcode_no:     r.barcode_no || r.product_code || '',
          product_barcode: it.product_barcode || '',
          product_code:   it.product_code || '',
          description:    r.item_name || r.description || r.product_name_label || '',
          uom:            r.uom || '',
          quantity:       r.quantity ?? '',
          supl_id:        r.supl_id || '',
          supplier_code:  r.supplier_code || '',
          item_status:    r.item_status || '',
          barcode_status: r.barcode_status || '',
          record_status:  r.status || '',
          record_notes:   r.notes || '',
          details:        fmtDetails(r.details),
          photo_product_url: r.photo_product_url || '',
          photo_barcode_url: r.photo_barcode_url || '',
          cost:           it.cost ?? '',
          tax_id:         it.tax_id || '',
          current_selling_price: it.current_selling_price ?? '',
          new_selling_price:     it.new_selling_price ?? '',
          vat_rate:       it.vat_rate || '',
          vat_pct:        pct == null ? '' : pct,
          margin_pct:     it.margin_pct ?? '',
          pricing_notes:  it.pricing_notes || '',
          pricing_status: it.pricing_status === 'priced' ? 'Priced' : 'To price',
          added_by:       it.added_by_name || '',
          added_at:       it.created_at ? fmtReportDate(it.created_at) : '',
          priced_by:      it.priced_by_name || '',
          priced_at:      it.priced_at ? fmtReportDate(it.priced_at) : ''
        }
      })
      // Same ordering as the grid: To price first, then Task.
      rows.sort((a, b) => {
        const pa = a.pricing_status === 'Priced' ? 1 : 0
        const pb = b.pricing_status === 'Priced' ? 1 : 0
        if (pa !== pb) return pa - pb
        return String(a.task_type).localeCompare(String(b.task_type))
      })
      return json({ cols: P_COLS, headers: P_HEADERS, rows })
    }

    // POST /pricing/items/bulk-delete { ids: [...] } — same effect per row as
    // DELETE /pricing/items/:id, but three subrequests per 100 ids instead of
    // three per row (Workers cap: 50).
    if (path === '/pricing/items/bulk-delete' && method === 'POST') {
      if (!isBackOffice(session)) return err('Forbidden', 403)
      const body = await request.json().catch(() => ({}))
      const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).filter(id => /^[a-f0-9-]{36}$/.test(id)))]
      if (!ids.length) return err('ids required', 400)
      if (ids.length > 500) return err('Delete at most 500 records per request', 400)
      const now = new Date().toISOString()
      let deleted = 0
      for (let i = 0; i < ids.length; i += 100) {
        const chunk = ids.slice(i, i + 100)
        const removed = await db.remove('pricing_items', { id: `in.(${chunk.join(',')})` })
        deleted += removed.length
        const recIds = [...new Set(removed.map(r => r.task_record_id).filter(Boolean))]
        if (!recIds.length) continue
        try { await db.update('task_records', { id: `in.(${recIds.join(',')})` }, { pricing_removed_at: now }) } catch { /* purged */ }
        await writeTaskEvents(db, recIds.map(rid => activityEventRow({
          record_id: rid, event_type: 'pricing_removed', session, note: 'Removed from Pricing'
        })))
      }
      return json({ deleted })
    }

    // PATCH (save → Priced) / DELETE (remove the copy only) a pricing item.
    const priceItemMatch = path.match(/^\/pricing\/items\/([a-f0-9-]{36})$/)
    if (priceItemMatch && (method === 'PATCH' || method === 'DELETE')) {
      if (!isBackOffice(session)) return err('Forbidden', 403)
      const id = priceItemMatch[1]
      const existing = await db.select('pricing_items', { select: 'id,task_record_id,cost', id: `eq.${id}`, limit: '1' })
      if (!existing.length) return err('Not found', 404)
      if (method === 'DELETE') {
        await db.remove('pricing_items', { id: `eq.${id}` })
        // Mark the original record so Reports shows the empty "was in pricing,
        // since removed" bubble (no €). Record may already be purged — ignore.
        if (existing[0].task_record_id) {
          try { await db.update('task_records', { id: `eq.${existing[0].task_record_id}` }, { pricing_removed_at: new Date().toISOString() }) } catch { /* purged */ }
          await writeActivityEvent(db, {
            record_id: existing[0].task_record_id, event_type: 'pricing_removed', session,
            note: 'Removed from Pricing'
          })
        }
        return json({ deleted: true })
      }
      const body = await request.json()
      const newSp = body.new_selling_price
      const vat   = body.vat_rate
      if (newSp === '' || newSp == null || isNaN(Number(newSp)) || Number(newSp) <= 0)
        return err('New Selling Price is required', 400)
      if (vat == null || String(vat).trim() === '')
        return err('VAT Rate is required', 400)
      const now = new Date().toISOString()
      const who = session.display_name || session.username || 'unknown'
      const upd = await db.update('pricing_items', { id: `eq.${id}` }, {
        new_selling_price: Number(newSp),
        vat_rate:          String(vat).trim(),
        margin_pct:        marginOf(newSp, vat, existing[0].cost),
        pricing_notes:     body.pricing_notes === undefined ? undefined : (body.pricing_notes || null),
        pricing_status:    'priced',
        priced_by_name:    who,
        priced_at:         now,
        updated_at:        now
      })
      // € flag in the Reports window — only while the original record exists.
      if (existing[0].task_record_id) {
        try { await db.update('task_records', { id: `eq.${existing[0].task_record_id}` }, { priced_at: now }) } catch { /* record may be purged */ }
        await writeActivityEvent(db, {
          record_id: existing[0].task_record_id, event_type: 'pricing_priced', session,
          field: 'new_selling_price', new_value: newSp, note: 'Priced'
        })
      }
      return json(upd[0] ?? upd)
    }

    // ── Admin: Space Plan equipment visibility + planned counts ──────────
    if (path === '/admin/space-plan/equipment' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const rows = await db.select('space_plan_equipment', { select: 'id,name,sort_order,is_active', order: 'sort_order.asc' })
      return json(rows)
    }
    const adminSpEqMatch = path.match(/^\/admin\/space-plan\/equipment\/([a-f0-9-]+)$/)
    if (adminSpEqMatch && method === 'PATCH') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const b = await request.json()
      const updates = {}
      if (b.is_active  !== undefined) updates.is_active  = !!b.is_active
      if (b.name       !== undefined) updates.name       = String(b.name).trim()
      if (b.sort_order !== undefined) updates.sort_order = Number(b.sort_order) || 0
      if (!Object.keys(updates).length) return err('No editable fields supplied', 400)
      updates.updated_at = new Date().toISOString()
      const upd = await db.update('space_plan_equipment', { id: `eq.${adminSpEqMatch[1]}` }, updates)
      if (!upd.length) return err('Equipment not found', 404)
      return json(upd[0])
    }

    if (path === '/admin/space-plan/planned' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const storeId = url.searchParams.get('storeId')
      if (!storeId) return err('storeId required', 400)
      const equipment = await db.select('space_plan_equipment', { select: 'id,name,sort_order,is_active', order: 'sort_order.asc' })
      const planned   = await db.select('space_plan_planned',   { select: 'equipment_id,planned_count', store_id: `eq.${storeId}` })
      return json({ equipment, planned })
    }
    if (path === '/admin/space-plan/planned' && method === 'PATCH') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const b = await request.json()
      const uuid = /^[a-f0-9-]{36}$/
      if (!uuid.test(b.store_id || '') || !uuid.test(b.equipment_id || '')) return err('store_id and equipment_id required', 400)
      let v = Number(b.planned_count); if (!Number.isFinite(v) || v < 0) v = 0; v = Math.round(v)
      const saved = await db.upsert('space_plan_planned',
        [{ store_id: b.store_id, equipment_id: b.equipment_id, planned_count: v, updated_at: new Date().toISOString() }],
        'store_id,equipment_id')
      return json(saved[0] ?? saved)
    }

    // ── Areas (read-only for any logged-in user — used in store forms) ───

    if (path === '/areas' && method === 'GET') {
      const rows = await db.select('areas', {
        select: 'id,area_code,area_name,is_active',
        is_active: 'eq.true',
        order: 'area_name.asc'
      })
      return json(rows)
    }

    // ── Back-office admin: users ─────────────────────────────────────────

    const USER_LIST_SELECT = 'id,username,display_name,role,store_id,store_ids,area_ids,all_stores,can_access_hq_tasks,can_access_store_tasks,email,phone,department,employee_code,start_date,notes,is_active,created_at,updated_at'

    if (path === '/admin/users' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const rows = await db.select('users', { select: USER_LIST_SELECT, order: 'role.asc,username.asc' })
      return json(rows)
    }

    // Employees view — all real people. Used to be HQ-only; in Phase 9J
    // every employee is managed in one place.
    if (path === '/admin/employees' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const rows = await db.select('users', {
        select: USER_LIST_SELECT,
        order: 'display_name.asc'
      })
      return json(rows)
    }

    if (path === '/admin/users' && method === 'POST') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const b = await request.json()
      if (!b.username || !b.display_name || !b.role) return err('username, display_name and role are required', 400)
      if (!b.pin || String(b.pin).length < 4) return err('PIN must be at least 4 characters', 400)
      if (![...STORE_ROLES, ...BO_ROLES].includes(b.role)) return err('Unknown role', 400)
      // buying_manager / buying_head pass isAdminRole too, but must not be able
      // to mint the strict admin role (see isOnlyAdmin).
      if (b.role === 'admin' && !isOnlyAdmin(session)) return err('Only an admin can create an admin account', 403)

      const [hashRow] = await db.rpc('hash_pin', { pin: String(b.pin) })
      if (!hashRow?.hash) return err('Could not hash PIN', 500)

      const safeStoreIds = Array.isArray(b.store_ids) ? b.store_ids.filter(x => /^[a-f0-9-]{36}$/.test(x)) : []
      const safeAreaIds  = Array.isArray(b.area_ids)  ? b.area_ids.filter(x  => /^[a-f0-9-]{36}$/.test(x))  : []

      const inserted = await db.insert('users', {
        username:               String(b.username).trim(),
        display_name:           String(b.display_name).trim(),
        role:                   b.role,
        // legacy store_id kept synced for backward compat (1st of store_ids)
        store_id:               safeStoreIds[0] || null,
        store_ids:              safeStoreIds,
        area_ids:               safeAreaIds,
        all_stores:             !!b.all_stores,
        can_access_hq_tasks:    b.can_access_hq_tasks    !== false,
        can_access_store_tasks: b.can_access_store_tasks !== false,
        email:                  b.email || null,
        phone:                  b.phone || null,
        department:             b.department || null,
        employee_code:          b.employee_code || null,
        start_date:             b.start_date || null,
        notes:                  b.notes || null,
        pin_hash:               hashRow.hash,
        is_active:              b.is_active !== false
      })
      const created = { ...(inserted[0] ?? {}) }
      delete created.pin_hash
      return json(created, 201)
    }

    const adminUserMatch = path.match(/^\/admin\/users\/([a-f0-9-]+)$/)
    if (adminUserMatch && method === 'PATCH') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const id = adminUserMatch[1]
      const b  = await request.json()
      if (!isOnlyAdmin(session)) {
        const [target] = await db.select('users', { select: 'role', id: `eq.${id}`, limit: '1' })
        if (target?.role === 'admin' || b.role === 'admin') return err('Only an admin can change an admin account', 403)
      }
      const updates = {}

      if (b.username     !== undefined) updates.username     = String(b.username).trim()
      if (b.display_name !== undefined) updates.display_name = String(b.display_name).trim()
      if (b.role         !== undefined) {
        if (![...STORE_ROLES, ...BO_ROLES].includes(b.role)) return err('Unknown role', 400)
        updates.role = b.role
      }
      if (b.email         !== undefined) updates.email         = b.email || null
      if (b.phone         !== undefined) updates.phone         = b.phone || null
      if (b.department    !== undefined) updates.department    = b.department || null
      if (b.employee_code !== undefined) updates.employee_code = b.employee_code || null
      if (b.start_date    !== undefined) updates.start_date    = b.start_date || null
      if (b.notes         !== undefined) updates.notes         = b.notes || null
      if (b.is_active     !== undefined) updates.is_active     = !!b.is_active
      if (b.all_stores             !== undefined) updates.all_stores             = !!b.all_stores
      if (b.can_access_hq_tasks    !== undefined) updates.can_access_hq_tasks    = !!b.can_access_hq_tasks
      if (b.can_access_store_tasks !== undefined) updates.can_access_store_tasks = !!b.can_access_store_tasks
      if (Array.isArray(b.store_ids)) {
        const safe = b.store_ids.filter(x => /^[a-f0-9-]{36}$/.test(x))
        updates.store_ids = safe
        // Keep legacy store_id in sync with the first one (or NULL).
        updates.store_id  = safe[0] || null
      }
      if (Array.isArray(b.area_ids)) {
        updates.area_ids = b.area_ids.filter(x => /^[a-f0-9-]{36}$/.test(x))
      }

      if (Object.keys(updates).length) {
        updates.updated_at = new Date().toISOString()
        const updated = await db.update('users', { id: `eq.${id}` }, updates)
        if (!updated.length) return err('User not found', 404)
      }
      return json({ ok: true })
    }

    const adminUserPinMatch = path.match(/^\/admin\/users\/([a-f0-9-]+)\/reset-pin$/)
    if (adminUserPinMatch && method === 'POST') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const id = adminUserPinMatch[1]
      const { pin } = await request.json()
      if (!pin || String(pin).length < 4) return err('PIN must be at least 4 characters', 400)
      if (!isOnlyAdmin(session)) {
        const [target] = await db.select('users', { select: 'role', id: `eq.${id}`, limit: '1' })
        if (target?.role === 'admin') return err("Only an admin can reset an admin's PIN", 403)
      }
      const [hashRow] = await db.rpc('hash_pin', { pin: String(pin) })
      const updated = await db.update('users', { id: `eq.${id}` }, { pin_hash: hashRow.hash, updated_at: new Date().toISOString() })
      if (!updated.length) return err('User not found', 404)
      return json({ ok: true })
    }

    // ── Back-office admin: areas ─────────────────────────────────────────

    if (path === '/admin/areas' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const rows = await db.select('areas', {
        select: 'id,area_code,area_name,is_active,created_at,updated_at',
        order:  'area_name.asc'
      })
      return json(rows)
    }

    if (path === '/admin/areas' && method === 'POST') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const { area_code, area_name, is_active } = await request.json()
      if (!area_name) return err('area_name is required', 400)
      const inserted = await db.insert('areas', {
        area_code: area_code || null,
        area_name,
        is_active: is_active !== false
      })
      return json(inserted[0] ?? inserted, 201)
    }

    const adminAreaMatch = path.match(/^\/admin\/areas\/([a-f0-9-]+)$/)
    if (adminAreaMatch && method === 'PATCH') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const id = adminAreaMatch[1]
      const body = await request.json()
      const updates = {}
      if (body.area_code !== undefined) updates.area_code = body.area_code
      if (body.area_name !== undefined) updates.area_name = body.area_name
      if (body.is_active !== undefined) updates.is_active = !!body.is_active
      if (!Object.keys(updates).length) return err('No editable fields supplied', 400)
      updates.updated_at = new Date().toISOString()
      const updated = await db.update('areas', { id: `eq.${id}` }, updates)
      if (!updated.length) return err('Area not found', 404)
      return json(updated[0])
    }

    // ── Back-office admin: lookup_options (reason codes, DRS sizes) ──────

    if (path === '/admin/lookup-options' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const kind = url.searchParams.get('kind')
      const params = {
        select: 'id,kind,label,task_types,sort_order,is_active,created_at',
        order:  'kind.asc,sort_order.asc,label.asc'
      }
      if (kind) params.kind = `eq.${kind}`
      return json(await db.select('lookup_options', params))
    }

    if (path === '/admin/lookup-options' && method === 'POST') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const { kind, label, task_types = [], sort_order = 0 } = await request.json()
      if (!kind || !label) return err('kind and label required', 400)
      const inserted = await db.insert('lookup_options', {
        kind, label, task_types, sort_order, is_active: true
      })
      return json(inserted[0] ?? inserted, 201)
    }

    const adminLookupMatch = path.match(/^\/admin\/lookup-options\/([a-f0-9-]+)$/)
    if (adminLookupMatch && method === 'PATCH') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const id   = adminLookupMatch[1]
      const body = await request.json()
      const updates = {}
      if (body.label       !== undefined) updates.label       = body.label
      if (body.task_types  !== undefined) updates.task_types  = body.task_types
      if (body.sort_order  !== undefined) updates.sort_order  = Number(body.sort_order) || 0
      if (body.is_active   !== undefined) updates.is_active   = !!body.is_active
      if (!Object.keys(updates).length) return err('No editable fields supplied', 400)
      const updated = await db.update('lookup_options', { id: `eq.${id}` }, updates)
      if (!updated.length) return err('Option not found', 404)
      return json(updated[0])
    }

    if (adminLookupMatch && method === 'DELETE') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      await db.remove('lookup_options', { id: `eq.${adminLookupMatch[1]}` })
      return json({ ok: true })
    }

    // ── Back-office admin: products master ───────────────────────────────

    // Products admin page now reads the imported Alternate Barcode table.
    // Read-only: the data is owned by the daily sync, not edited by hand.
    if (path === '/admin/alt-barcodes' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const limit = String(Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 1000))
      // A comma or bracket in the search box would otherwise break the or=(...) filter.
      const q     = (url.searchParams.get('q') || '').replace(/[%,()*]/g, ' ').trim()
      const params = {
        select: 'id,barcode_no,ean_barcode,item_name,supl_id,supplier_code,item_status,barcode_status,updated_at',
        order:  'updated_at.desc',
        limit
      }
      if (q) params['or'] = `(barcode_no.ilike.*${q}*,ean_barcode.ilike.*${q}*,item_name.ilike.*${q}*,supl_id.ilike.*${q}*)`
      const rows = await db.select('alt_barcodes', params)
      return json(rows)
    }

    if (path === '/admin/alt-barcodes/count' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const headRes = await fetch(`${env.SUPABASE_URL}/rest/v1/alt_barcodes?select=id`, {
        method: 'HEAD',
        headers: {
          'apikey':         env.SUPABASE_ANON_KEY,
          ...sbBearer(env.SUPABASE_ANON_KEY),
          'Prefer':         'count=exact',
          'Range-Unit':     'items',
          'Range':          '0-0'
        }
      })
      const cr = headRes.headers.get('content-range') || ''
      const total = Number(cr.split('/')[1]) || 0
      return json({ count: total })
    }

    // ── Back-office admin: prices master ────────────────────────────────

    // Read-only view of the imported prices table. Supports ?q= search on
    // ean_barcode and ?limit= (default 200, max 1000).
    if (path === '/admin/prices' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 200, 1), 1000)
      const q     = (url.searchParams.get('q') || '').replace(/[%,()*]/g, ' ').trim()
      const params = {
        select: 'ean_barcode,item_group,item_subgrp_id,product_type,sale_rate,updated_at',
        order:  'ean_barcode.asc',
        limit:  String(limit)
      }
      if (q) params['or'] = `(ean_barcode.ilike.*${q}*,item_group.ilike.*${q}*,product_type.ilike.*${q}*)`
      const rows = await db.select('prices', params)
      return json(rows)
    }

    if (path === '/admin/prices/count' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const headRes = await fetch(`${env.SUPABASE_URL}/rest/v1/prices?select=ean_barcode`, {
        method: 'HEAD',
        headers: {
          'apikey':         env.SUPABASE_ANON_KEY,
          ...sbBearer(env.SUPABASE_ANON_KEY),
          'Prefer':         'count=exact',
          'Range-Unit':     'items',
          'Range':          '0-0'
        }
      })
      const cr = headRes.headers.get('content-range') || ''
      const total = Number(cr.split('/')[1]) || 0
      return json({ count: total })
    }

    // ── Back-office admin: settings ──────────────────────────────────────

    // GET /admin/sync-runs — recent sync/generation history for the status
    // panel in Admin → Settings (alt_barcodes, prices and manifest kinds
    // share the list, so the window is wide enough for all three).
    if (path === '/admin/sync-runs' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const rows = await db.select('sync_runs', {
        select: 'id,kind,file_name,file_size_bytes,records_imported,records_skipped,status,message,started_at,finished_at',
        order:  'finished_at.desc',
        limit:  '40'
      })
      // The nightly app backup runs once a day, so busy kinds could push it out
      // of the 40-row window: always include its latest few.
      // Same for the daily promotions sync.
      const daily = (await Promise.all(['backup', 'promotions'].map(k => db.select('sync_runs', {
        select: 'id,kind,file_name,file_size_bytes,records_imported,records_skipped,status,message,started_at,finished_at',
        kind:   `eq.${k}`,
        order:  'finished_at.desc',
        limit:  '5'
      }).catch(() => [])))).flat()
      const seen = new Set(rows.map(r => r.id))
      return json(rows.concat(daily.filter(r => !seen.has(r.id))))
    }

    // GET /admin/capacity — DB + storage usage, restricted to the strict
    // 'admin' role only. Limits are pulled from app_settings so they can be
    // edited if the Supabase plan is upgraded.
    if (path === '/admin/capacity' && method === 'GET') {
      if (!isOnlyAdmin(session)) return err('Forbidden', 403)
      const fresh = url.searchParams.get('fresh') === '1'
      const cached = usageCacheGet('capacity', fresh)
      if (cached) return json(cached)

      const settings = await db.select('app_settings', {
        select: 'key,value',
        key: 'in.(capacity_db_limit_bytes,capacity_storage_limit_bytes,capacity_d1_limit_bytes)'
      })
      const byKey = Object.fromEntries(settings.map(r => [r.key, Number(r.value) || 0]))
      const DB_LIMIT      = byKey.capacity_db_limit_bytes      || 524288000      // 500 MB
      const STORAGE_LIMIT = byKey.capacity_storage_limit_bytes || 1073741824     // 1 GB
      const D1_DB_LIMIT   = 524288000                                            // 500 MB per D1 database (Cloudflare free)
      const D1_ACCT_LIMIT = byKey.capacity_d1_limit_bytes      || 5368709120     // 5 GB per account

      // ── Supabase: db size + per-table breakdown (usage_stats) and storage
      //    (get_capacity_stats). Each is isolated — one failing leaves the other,
      //    and the reason rides on that part only (never a silent 0).
      const rpc = (fn) => fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
        method: 'POST',
        headers: { 'apikey': env.SUPABASE_ANON_KEY, ...sbBearer(env.SUPABASE_ANON_KEY), 'Content-Type': 'application/json' },
        body: '{}'
      })
      const supabase = { db: null, storage: null, tables: null, rows_about: null, error: null, storage_error: null }
      try {
        const r = await rpc('usage_stats')
        if (!r.ok) throw new Error((await r.text()).slice(0, 200))
        const u = await r.json()
        const tables = (u.tables || []).map(t => ({ name: t.name, rows: Number(t.rows) || 0, bytes: Number(t.total_bytes) || 0 }))
        supabase.db = { used_bytes: Number(u.db_size_bytes) || 0, limit_bytes: DB_LIMIT }
        supabase.tables = tables
        supabase.rows_about = tables.reduce((s, t) => s + t.rows, 0)
      } catch (e) { supabase.error = `usage_stats failed: ${String(e?.message || e).slice(0, 200)}` }
      try {
        const r = await rpc('get_capacity_stats')
        if (!r.ok) throw new Error((await r.text()).slice(0, 200))
        const s = await r.json()
        supabase.storage = { used_bytes: Number(s.storage_bytes) || 0, limit_bytes: STORAGE_LIMIT, object_count: Number(s.storage_object_count) || 0 }
        if (!supabase.db) supabase.db = { used_bytes: Number(s.db_size_bytes) || 0, limit_bytes: DB_LIMIT }
      } catch (e) { supabase.storage_error = `storage stats failed: ${String(e?.message || e).slice(0, 200)}` }

      // ── D1: every database in THIS account (the 5 GB total, and the 5M read /
      //    100k write per-day ceilings, are per account — not per database).
      //    list -> get-each (size + table count) -> table names. Per-card errors.
      const d1 = { databases: [], total_used_bytes: 0, total_limit_bytes: D1_ACCT_LIMIT, db_limit_bytes: D1_DB_LIMIT, error: null }
      if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) {
        d1.error = 'CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID not configured'
      } else {
        try {
          const list = await cfRest(env, '/d1/database?per_page=100')
          if (!list.ok) throw new Error(cfErrDetail(list.json, list.status))
          const dbs = list.json.result || []

          // Today's rows read/written per database — one analytics call, best-effort.
          const todayPerDb = {}
          try {
            const t0 = new Date(); t0.setUTCHours(0, 0, 0, 0)
            const g = await cfGraphQL(env, `
              query($acct:string,$since:string,$until:string){viewer{accounts(filter:{accountTag:$acct}){
                d1AnalyticsAdaptiveGroups(limit:1000, filter:{datetime_geq:$since, datetime_leq:$until}){
                  dimensions{databaseId} sum{rowsRead rowsWritten}}}}}`,
              { acct: env.CLOUDFLARE_ACCOUNT_ID, since: t0.toISOString(), until: new Date(t0.getTime() + 86400000).toISOString() })
            if (g.ok) for (const row of (g.json.data.viewer.accounts?.[0]?.d1AnalyticsAdaptiveGroups || [])) {
              const id = row.dimensions.databaseId
              todayPerDb[id] = { read: (todayPerDb[id]?.read || 0) + (row.sum?.rowsRead || 0),
                                 written: (todayPerDb[id]?.written || 0) + (row.sum?.rowsWritten || 0) }
            }
          } catch { /* per-db today figures are best-effort */ }

          for (const d of dbs) {
            const entry = {
              id: d.uuid, name: d.name, used_bytes: null, limit_bytes: D1_DB_LIMIT,
              num_tables: null, table_names: null, table_names_error: null,
              today_rows_read:    todayPerDb[d.uuid]?.read    ?? null,
              today_rows_written: todayPerDb[d.uuid]?.written ?? null,
              description: d1Description(d.name), error: null
            }
            try {
              const got = await cfRest(env, `/d1/database/${d.uuid}`)
              if (!got.ok) throw new Error(cfErrDetail(got.json, got.status))
              entry.used_bytes = Number(got.json.result.file_size) || 0
              entry.num_tables = Number(got.json.result.num_tables) || 0
              d1.total_used_bytes += entry.used_bytes
            } catch (e) { entry.error = `get database failed: ${String(e?.message || e).slice(0, 160)}` }
            try { entry.table_names = await cfD1TableNames(env, d.uuid) }
            catch (e) { entry.table_names_error = String(e?.message || e).slice(0, 160) }
            d1.databases.push(entry)
          }
        } catch (e) {
          d1.error = `Cloudflare D1 unavailable: ${String(e?.message || e).slice(0, 200)}`
        }
      }

      const payload = { computed_at: new Date().toISOString(), supabase, d1 }
      return json(usageCacheSet('capacity', payload))
    }

    // GET /admin/cloudflare-usage — the 7-day daily charts: total requests
    // (Pages Functions + standalone Workers, 100k/day), D1 rows written
    // (100k/day) and D1 rows read (5M/day). Account-wide, from Cloudflare's own
    // GraphQL Analytics API. Admin-only, on demand (not polled), 5-min cached.
    if (path === '/admin/cloudflare-usage' && method === 'GET') {
      if (!isOnlyAdmin(session)) return err('Forbidden', 403)
      if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) {
        return err('CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID not configured', 501)
      }
      const fresh = url.searchParams.get('fresh') === '1'
      const cached = usageCacheGet('cfUsage', fresh)
      if (cached) return json(cached)

      const today = new Date(); today.setUTCHours(0, 0, 0, 0)
      const since = new Date(today.getTime() - 6 * 86400000).toISOString()   // 7 days inclusive of today
      const until = new Date(today.getTime() + 86400000).toISOString()       // exclusive upper bound
      const dayList = () => { const a = []; for (let i = 6; i >= 0; i--) a.push(new Date(today.getTime() - i * 86400000).toISOString().slice(0, 10)); return a }

      // Requests = Pages Functions + standalone Workers (the 100k/day free limit
      // is shared by both). Two isolated queries; the Workers one failing drops
      // only the Workers share and notes it — the chart never breaks on it.
      let requests_error = null
      const reqByDate = {}
      const addReq = (rows) => { for (const r of rows) { const d = String(r.dimensions.date).slice(0, 10); reqByDate[d] = (reqByDate[d] || 0) + (r.sum?.requests || 0) } }
      const pg = await cfGraphQL(env, `
        query($acct:string,$since:string,$until:string){viewer{accounts(filter:{accountTag:$acct}){
          pagesFunctionsInvocationsAdaptiveGroups(limit:1000, filter:{datetime_geq:$since, datetime_leq:$until}){
            dimensions{date} sum{requests}}}}}`, { acct: env.CLOUDFLARE_ACCOUNT_ID, since, until })
      if (!pg.ok) return err(`Cloudflare Analytics API failed: ${JSON.stringify(pg.json?.errors || pg.json || '').slice(0, 300)}`, 502)
      addReq(pg.json.data.viewer.accounts?.[0]?.pagesFunctionsInvocationsAdaptiveGroups || [])
      try {
        const wk = await cfGraphQL(env, `
          query($acct:string,$since:string,$until:string){viewer{accounts(filter:{accountTag:$acct}){
            workersInvocationsAdaptiveGroups(limit:1000, filter:{datetime_geq:$since, datetime_leq:$until}){
              dimensions{date} sum{requests}}}}}`, { acct: env.CLOUDFLARE_ACCOUNT_ID, since, until })
        if (wk.ok) addReq(wk.json.data.viewer.accounts?.[0]?.workersInvocationsAdaptiveGroups || [])
        else requests_error = `Workers requests unavailable: ${JSON.stringify(wk.json?.errors || '').slice(0, 200)}`
      } catch (e) { requests_error = `Workers requests error: ${String(e?.message || e).slice(0, 160)}` }
      const days = dayList().map(d => ({ date: d, requests: reqByDate[d] || 0 }))

      // D1 rows read + written, ACCOUNT-WIDE: no databaseId filter, grouped by
      // date and databaseId, then summed per date. Both the 100k write and the
      // 5M read ceilings are per account, so every database must add up.
      let d1 = null, d1_error = null
      try {
        const g = await cfGraphQL(env, `
          query($acct:string,$since:string,$until:string){viewer{accounts(filter:{accountTag:$acct}){
            d1AnalyticsAdaptiveGroups(limit:10000, filter:{datetime_geq:$since, datetime_leq:$until}){
              dimensions{date databaseId} sum{rowsRead rowsWritten}}}}}`, { acct: env.CLOUDFLARE_ACCOUNT_ID, since, until })
        if (!g.ok) { d1_error = `D1 analytics failed: ${JSON.stringify(g.json?.errors || g.json || '').slice(0, 300)}` }
        else {
          const wByDate = {}, rByDate = {}
          for (const row of (g.json.data.viewer.accounts?.[0]?.d1AnalyticsAdaptiveGroups || [])) {
            const d = String(row.dimensions.date).slice(0, 10)
            wByDate[d] = (wByDate[d] || 0) + (row.sum?.rowsWritten || 0)
            rByDate[d] = (rByDate[d] || 0) + (row.sum?.rowsRead || 0)
          }
          d1 = { days: dayList().map(d => ({ date: d, rows_written: wByDate[d] || 0, rows_read: rByDate[d] || 0 })),
                 write_limit: 100000, read_limit: 5000000 }
        }
      } catch (e) { d1_error = `D1 analytics error: ${String(e?.message || e).slice(0, 200)}` }

      const payload = { days, daily_limit: 100000, requests_error, d1, d1_error, computed_at: new Date().toISOString() }
      return json(usageCacheSet('cfUsage', payload))
    }

    if (path === '/admin/settings' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const rows = await db.select('app_settings', { select: 'key,value,updated_at', order: 'key.asc' })
      // Hide the back-office PIN hash — it's a secret.
      return json(rows.filter(r => r.key !== 'backoffice_pin_hash'))
    }

    if (path === '/admin/settings' && method === 'PATCH') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const updates = await request.json()  // { key: value, ... }
      const now = new Date().toISOString()

      // Range-check the settings that decide what gets DELETED. This endpoint is
      // otherwise deliberately generic -- any key, value stored as String(value)
      // verbatim -- and every consumer validates at read time with
      // `Math.max(1, Number(v) || 21)`. That pattern silently swallows a bad
      // value and substitutes a default, so an admin who typed a retention of
      // "" or "abc" would be told it saved, see it on the page, and get the
      // hardcoded 21 forever. Failing the write is the honest outcome.
      //
      // The floor of 10 on scan_record_retention_days is load-bearing, not
      // cosmetic: rollup_task_stats_daily() clamps its recompute window to
      // (retention - 3), so below 10 it can no longer recompute a full week and
      // the 180-day dashboard quietly starts losing late status changes.
      const NUM_LIMITS = {
        scan_record_retention_days:  { min: 10, max: 365 },
        // Department Check's own live window. Floor of 7 is load-bearing: the
        // stats rollup re-reads a 7-day window (stats_rollup_window_days), and
        // it runs before the purge, so 7 days still captures J's full life --
        // but below 7 the rollup would recompute J days already purged and
        // undercount them. Lowering J past 7 means lowering the rollup window too.
        dept_check_retention_days:   { min: 7,  max: 365 },
        archive_retention_days:      { min: 1,  max: 365 },
        photo_retention_days:        { min: 1,  max: 365 },
        product_query_retention_days:{ min: 1,  max: 365 },
        stats_rollup_retention_days: { min: 1,  max: 1095 },
        stats_rollup_window_days:    { min: 1,  max: 60 },
        device_log_retention_days:   { min: 1,  max: 365 },
      }
      for (const [k, v] of Object.entries(updates)) {
        const lim = NUM_LIMITS[k]
        if (!lim) continue
        const s = String(v ?? '').trim()
        if (!/^\d+$/.test(s)) return err(`${k} must be a whole number of days`, 400)
        const n = Number(s)
        if (n < lim.min || n > lim.max) {
          return err(`${k} must be between ${lim.min} and ${lim.max}`, 400)
        }
      }

      const rows = Object.entries(updates)
        .filter(([k]) => k !== 'backoffice_pin_hash')
        .map(([key, value]) => ({ key, value: String(value), updated_at: now }))
      if (!rows.length) return err('Nothing to update', 400)
      const upsertRes = await fetch(`${env.SUPABASE_URL}/rest/v1/app_settings?on_conflict=key`, {
        method: 'POST',
        headers: {
          'apikey':        env.SUPABASE_ANON_KEY,
          ...sbBearer(env.SUPABASE_ANON_KEY),
          'Content-Type':  'application/json',
          'Prefer':        'return=representation,resolution=merge-duplicates'
        },
        body: JSON.stringify(rows)
      })
      if (!upsertRes.ok) throw new Error(await upsertRes.text())
      return json(await upsertRes.json())
    }

    // POST /admin/cleanup/task-records — delete cleared/store_completed task
    // records older than scan_record_retention_days. The records stay in the
    // DB forever otherwise; this is the hatch the admin pulls when storage
    // pressure is high.
    // GET /admin/activity?from=&to=&user=&limit= — paginated audit ledger
    // view for the Admin Reports page. Returns chronological events with
    // store + record details for context.
    if (path === '/admin/activity' && method === 'GET') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const p = url.searchParams
      const from   = p.get('from')
      const to     = p.get('to')
      const userId = p.get('user_id')
      const limit  = Math.min(Math.max(1, Number(p.get('limit')) || 200), 1000)
      const offset = Math.max(0, Number(p.get('offset')) || 0)

      const params = {
        select: 'id,record_id,event_type,field,old_value,new_value,from_status,to_status,by_user_id,by_user_name,at,note',
        order:  'at.desc',
        limit:  String(limit),
        offset: String(offset)
      }
      const range = []
      if (from) range.push(`gte.${new Date(from).toISOString()}`)
      if (to)   range.push(`lte.${new Date(to).toISOString()}`)
      if (range.length) params['at'] = range
      if (userId) params['by_user_id'] = `eq.${userId}`

      const { rows, total } = await db.selectPage('task_record_events', params)
      return json({ events: rows, total, limit, offset, has_more: offset + rows.length < total })
    }

    if (path === '/admin/cleanup/task-records' && method === 'POST') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const [setting] = await db.select('app_settings', { select: 'value', key: 'eq.scan_record_retention_days' })
      const days   = Math.max(1, Number(setting?.value || 21))
      const cutoff = new Date(Date.now() - days * 86400000).toISOString()
      // M19: delete attached photos before removing records so nothing is orphaned.
      const storBase = `${env.SUPABASE_URL}/storage/v1/object/public/task-photos/`
      // Same archive guard as purge_old_task_records() and runAutoCleanup: a
      // record is only removable once the archiver has confirmed D1 holds it.
      // This is the admin's manual pull of the same lever, so it must obey the
      // same rule -- an admin pressing a maintenance button is not a decision
      // to destroy records that have not been archived yet.
      const doomedRecs = await db.select('task_records', {
        select:      'photo_product_url,photo_barcode_url',
        status:      'in.(cleared,store_completed)',
        updated_at:  `lt.${cutoff}`,
        d1_copied_at: 'not.is.null'
      })
      await deleteStoragePaths(env, doomedRecs
        .flatMap(r => [r.photo_product_url, r.photo_barcode_url])
        .filter(u => u && u.startsWith(storBase))
        .map(u => u.slice(storBase.length)))
      const removed = await db.remove('task_records', {
        status:      `in.(cleared,store_completed)`,
        updated_at:  `lt.${cutoff}`,
        d1_copied_at: 'not.is.null'
      })
      return json({ deleted: removed.length, days, cutoff })
    }

    // POST /admin/cleanup/photos — delete photos older than photo_retention_days.
    if (path === '/admin/cleanup/photos' && method === 'POST') {
      if (!isAdminRole(session)) return err('Forbidden', 403)
      const [setting] = await db.select('app_settings', { select: 'value', key: 'eq.photo_retention_days' })
      const days = Math.max(1, Number(setting?.value || 21))

      const old = await db.rpc('list_old_photos', { days })
      const { deleted, failed } = await deleteStoragePaths(env, (old || []).map(o => o.name))
      return json({ deleted, failed, days, scanned: (old || []).length })
    }

    // /admin/stores/:id/reset-pin removed in Phase 9J — stores no longer
    // have their own PIN. Manage employee PINs under /admin/employees.

    // ── Store task templates (Phase 9D) ──────────────────────────────────

    if (path === '/admin/task-templates' && method === 'GET') {
      if (!canCreateTasks(session) && !isAdminRole(session)) return err('Forbidden', 403)
      const rows = await db.select('store_task_templates', {
        // Explicit column list -- avoids shipping audit columns or future
        // additions unintentionally, and lets PostgREST plan a narrower scan.
        select: 'id,title,description,instructions,category,frequency,due_window,priority,requires_photo,requires_notes,applies_to,area_ids,store_ids,assigned_to_role,assigned_to_roles,assigned_to_user_ids,blocks,start_at,end_at,is_active,sort_order,created_at,updated_at',
        order: 'sort_order.asc,title.asc',
        limit: '1000'
      })
      // Store managers (and other store roles) see only templates that apply to
      // their own store — not the whole chain's templates.
      if (STORE_ROLES.includes(session.role)) {
        const scope   = await scopedStoreIds(db, session)
        const storeId = (scope && scope[0]) || null
        if (!storeId) return json([])
        const [store] = await db.select('stores', { select: 'id,area_id', id: `eq.${storeId}` })
        const areaId  = store?.area_id || null
        const applies = (t) =>
          t.applies_to === 'all'  ? true
          : t.applies_to === 'area' ? (Array.isArray(t.area_ids)  && t.area_ids.includes(areaId))
          : (Array.isArray(t.store_ids) && t.store_ids.includes(storeId))
        return json(rows.filter(applies))
      }
      return json(rows)
    }

    if (path === '/admin/task-templates' && method === 'POST') {
      if (!canCreateTasks(session)) return err('Forbidden', 403)
      const b = await request.json()
      if (!b.title || !b.title.trim()) return err('Title is required', 400)
      if (!['daily','weekly','monthly','yearly','once_off'].includes(b.frequency || 'daily'))
        return err('Invalid frequency', 400)
      if (!['all','area','stores','one'].includes(b.applies_to || 'all'))
        return err('Invalid applies_to', 400)

      // Store managers can only create templates for their own store — force
      // the scope server-side regardless of what the client sends.
      let appliesTo = b.applies_to || 'all'
      let areaIds   = Array.isArray(b.area_ids)  ? b.area_ids.filter(x => /^[a-f0-9-]{36}$/.test(x))  : []
      let storeIds  = Array.isArray(b.store_ids) ? b.store_ids.filter(x => /^[a-f0-9-]{36}$/.test(x)) : []
      if (STORE_ROLES.includes(session.role)) {
        const scope = await scopedStoreIds(db, session)
        const sid   = scope && scope[0]
        if (!sid) return err('No store assigned to this account', 403)
        appliesTo = 'one'; storeIds = [sid]; areaIds = []
      }

      const inserted = await db.insert('store_task_templates', {
        title:                b.title.trim(),
        description:          b.description || null,
        instructions:         b.instructions || null,
        category:             b.category || null,
        frequency:            b.frequency || 'daily',
        due_window:           b.due_window || null,
        requires_photo:       !!b.requires_photo,
        requires_notes:       !!b.requires_notes,
        applies_to:           appliesTo,
        area_ids:             areaIds,
        store_ids:            storeIds,
        assigned_to_role:     b.assigned_to_role || 'all',
        assigned_to_roles:    Array.isArray(b.assigned_to_roles)    ? b.assigned_to_roles    : [],
        assigned_to_user_ids: Array.isArray(b.assigned_to_user_ids) ? b.assigned_to_user_ids.filter(x => /^[a-f0-9-]{36}$/.test(x)) : [],
        start_at:             b.start_at || null,
        end_at:               b.end_at || null,
        blocks:               Array.isArray(b.blocks) ? b.blocks : [],
        priority:             b.priority || null,
        is_active:            b.is_active !== false,
        sort_order:           Number(b.sort_order) || 0,
        created_by:           session.user_id || null
      })
      return json(inserted[0] ?? inserted, 201)
    }

    const adminTemplateMatch = path.match(/^\/admin\/task-templates\/([a-f0-9-]+)$/)
    if (adminTemplateMatch && method === 'PATCH') {
      if (!canCreateTasks(session)) return err('Forbidden', 403)
      const id = adminTemplateMatch[1]
      const b  = await request.json()
      const u  = { updated_at: new Date().toISOString() }
      for (const k of ['title','description','instructions','category','frequency','due_window','applies_to','assigned_to_role','priority','start_at','end_at']) {
        if (b[k] !== undefined) u[k] = b[k]
      }
      if (b.requires_photo !== undefined) u.requires_photo = !!b.requires_photo
      if (b.requires_notes !== undefined) u.requires_notes = !!b.requires_notes
      if (b.is_active      !== undefined) u.is_active      = !!b.is_active
      if (b.sort_order     !== undefined) u.sort_order     = Number(b.sort_order) || 0
      if (Array.isArray(b.area_ids))             u.area_ids             = b.area_ids.filter(x => /^[a-f0-9-]{36}$/.test(x))
      if (Array.isArray(b.store_ids))            u.store_ids            = b.store_ids.filter(x => /^[a-f0-9-]{36}$/.test(x))
      if (Array.isArray(b.assigned_to_roles))    u.assigned_to_roles    = b.assigned_to_roles
      if (Array.isArray(b.assigned_to_user_ids)) u.assigned_to_user_ids = b.assigned_to_user_ids.filter(x => /^[a-f0-9-]{36}$/.test(x))
      if (Array.isArray(b.blocks))               u.blocks               = b.blocks
      const updated = await db.update('store_task_templates', { id: `eq.${id}` }, u)
      if (!updated.length) return err('Template not found', 404)
      return json(updated[0])
    }

    if (adminTemplateMatch && method === 'DELETE') {
      if (!canCreateTasks(session)) return err('Forbidden', 403)
      // Soft delete — keep instance history intact.
      const updated = await db.update('store_task_templates', { id: `eq.${adminTemplateMatch[1]}` }, { is_active: false, updated_at: new Date().toISOString() })
      if (!updated.length) return err('Template not found', 404)
      return json({ ok: true })
    }

    // ── Store task instances (Phase 9E) ──────────────────────────────────

    // Read-only catalogue of templates for the picker (lighter than admin view).
    if (path === '/task-templates' && method === 'GET') {
      const rows = await db.select('store_task_templates', {
        select: 'id,title,frequency,category,applies_to,assigned_to_role,is_active,sort_order',
        is_active: 'eq.true',
        order: 'sort_order.asc,title.asc'
      })
      return json(rows)
    }

    if (path === '/store-tasks/today' && method === 'GET') {
      if (!userCanAccessStoreTasks(session)) return err('Store tasks disabled for this account', 403)
      const today    = new Date()
      const todayIso = today.toISOString().slice(0, 10)
      const explicit = url.searchParams.get('storeId')

      // completed_by is an existing column — it drives the client's "can I
      // reopen this?" check. Deliberately does NOT include the reopen_* columns,
      // which are new: a column missing here would 400 the entire task list.
      const SELECT = 'id,template_id,store_id,period_key,due_date,status,created_at,completed_at,completed_by,photo_url,notes,answers,' +
        'store_task_templates(title,description,instructions,category,frequency,due_window,requires_photo,requires_notes,assigned_to_role,assigned_to_roles,assigned_to_user_ids,blocks,priority)'

      const scope = await scopedStoreIds(db, session)
      // Single-store path: generate today's instances lazily.
      if (explicit && explicit !== 'all') {
        if (scope !== null && !scope.includes(explicit)) return json([])

        // M17: only run ensureInstancesExist if no instances exist yet today.
        // Prevents N redundant template+store DB queries on every page load.
        // This one IS keyed on due_date deliberately — due_date records the day
        // an instance was generated, so it answers "has the generator run for
        // this store today?". It is not a visibility check; that is
        // openTodayFilter() below, which works off the period instead.
        const existing = await db.select('store_task_instances', {
          select: 'id', store_id: `eq.${explicit}`, due_date: `eq.${todayIso}`, limit: '1'
        })
        if (!existing.length) {
          await ensureInstancesExist(db, env, explicit, today)
        }

        // M7: mark pending instances whose period has ENDED as 'missed' so
        // compliance stats are accurate. Keyed on the period, not due_date —
        // due_date is only the day the instance was generated, so a weekly task
        // raised on Monday must not be called missed on Tuesday.
        //
        // NB: this used to also set updated_at, a column store_task_instances
        // does not have. PostgREST rejected the whole PATCH and the error was
        // swallowed by the catch below, so nothing was EVER marked missed and
        // compliance always read 0% missed. Do not reintroduce that field
        // without adding the column first.
        //
        // Still best-effort — the task list must render even if this fails —
        // but failures are logged now rather than vanishing silently.
        //
        // Bounded to the recent past on purpose. Because the update above never
        // actually ran, every uncompleted instance ever created is still
        // 'pending', and store_task_instances has no retention purge — so an
        // unbounded PATCH on the first load after deploy could touch a very
        // large backlog inside a live request. A 90-day window covers any
        // daily/weekly/monthly period that has realistically just ended, while
        // keeping this update small and predictable. Older rows simply stay
        // 'pending', exactly as they are today.
        const missedFloor = new Date(today.getTime() - 90 * 86400000).toISOString().slice(0, 10)
        await db.update('store_task_instances',
          {
            store_id: `eq.${explicit}`,
            status:   'eq.pending',
            due_date: `gte.${missedFloor}`,
            and:      endedPeriodFilter(today)
          },
          { status: 'missed' }
        ).catch(e => console.error('mark-missed failed:', e?.message || e))

        const rows = await db.select('store_task_instances', {
          select: SELECT,
          store_id: `eq.${explicit}`,
          or: openTodayFilter(today),
          order: 'created_at.asc'
        })
        // Store staff see only what is assigned to them. A supervising role
        // looking at one of their stores needs that store's WHOLE checklist —
        // filtering by assignment would hide every template aimed at, say,
        // sales assistants and make the store look like it had less to do than
        // it does. Scope is already enforced above: `explicit` must be inside
        // scopedStoreIds(), so this cannot widen which stores are reachable.
        const isStoreStaff = hasRole(session, STORE_ROLES)
        const visible = isStoreStaff
          ? rows.filter(r => templateTargetsUser(r.store_task_templates || {}, session))
          : rows
        return json(visible)
      }

      // Multi-store (aggregate) view.
      const params = { select: SELECT, or: openTodayFilter(today), order: 'created_at.asc', limit: '500' }
      if (scope !== null) {
        if (!scope.length) return json([])
        params['store_id'] = `in.(${scope.join(',')})`
      }
      const rows = await db.select('store_task_instances', params)
      return json(rows)
    }

    // POST /store-tasks/generate — manual trigger (BO / task creators).
    // A specific store still goes through the JS lazy-generator path (bounded,
    // a few subrequests). "all"/omitted used to loop ensureInstancesExist()
    // over every active store — 3+ subrequests each, ~180 for 59 stores,
    // comfortably over the Worker's 50-subrequest cap — so that case now
    // calls the same generate_store_task_instances() RPC the nightly pg_cron
    // job uses: one call, runs inside Postgres, no cap to hit.
    if (path === '/store-tasks/generate' && method === 'POST') {
      if (!canCreateTasks(session)) return err('Forbidden', 403)
      const b   = await request.json().catch(() => ({}))
      const day = b.date ? new Date(b.date) : new Date()
      const targetStoreId = b.storeId

      if (targetStoreId && targetStoreId !== 'all') {
        const created = await ensureInstancesExist(db, env, targetStoreId, day)
        return json({ created, day: day.toISOString().slice(0, 10), stores: 1 })
      }
      const created = await db.rpc('generate_store_task_instances', { p_date: day.toISOString().slice(0, 10) })
      const storeCount = await db.select('stores', { select: 'id', is_active: 'eq.true' })
      return json({ created: created ?? 0, day: day.toISOString().slice(0, 10), stores: storeCount.length })
    }

    // PATCH /store-tasks/:id/complete  body: { photo_url?, notes?, answers? }
    const instCompleteMatch = path.match(/^\/store-tasks\/([a-f0-9-]+)\/complete$/)
    if (instCompleteMatch && method === 'PATCH') {
      const id   = instCompleteMatch[1]
      const body = await request.json().catch(() => ({}))

      if (!userCanAccessStoreTasks(session)) return err('Store tasks disabled for this account', 403)
      const [inst] = await db.select('store_task_instances', {
        select: 'id,store_id,template_id,status,store_task_templates(requires_photo,requires_notes,blocks)',
        id: `eq.${id}`,
        limit: '1'
      })
      if (!inst) return err('Instance not found', 404)
      const scope = await scopedStoreIds(db, session)
      if (scope !== null && !scope.includes(inst.store_id)) return err('Forbidden', 403)

      const t      = inst.store_task_templates || {}
      const blocks = Array.isArray(t.blocks) ? t.blocks : []
      const answers = body.answers && typeof body.answers === 'object' ? body.answers : {}

      // Legacy mode (no blocks): enforce the simple requires_photo / notes flags.
      if (!blocks.length) {
        if (t.requires_photo && !body.photo_url) return err('A photo is required for this task.', 400)
        if (t.requires_notes && !(body.notes && String(body.notes).trim())) return err('Notes are required for this task.', 400)
      } else {
        // Block-builder mode: validate required answers per block type.
        for (const b of blocks) {
          if (!b.required) continue
          const v = answers[b.id]
          const empty =
            v === undefined || v === null || v === '' ||
            (Array.isArray(v) && v.length === 0)
          if (empty) return err(`"${b.label || b.type}" is required.`, 400)
        }
      }

      const updated = await db.update('store_task_instances', { id: `eq.${id}` }, {
        status:       'completed',
        photo_url:    body.photo_url || null,
        notes:        body.notes ? String(body.notes).trim() : null,
        answers,
        completed_by: session.user_id || null,
        completed_at: new Date().toISOString()
      })
      if (!updated.length) return err('Instance not found', 404)
      return json(updated[0])
    }

    // PATCH /store-tasks/:id/reopen  body: { reason? }
    // Undo a mis-tapped "Mark complete". There is otherwise no way back: the
    // instance cannot be regenerated either, because UNIQUE (template_id,
    // store_id, period_key) means the period's row already exists — so one early
    // tap locks that period for everyone, and on an expiry sweep it discards a
    // part-finished aisle.
    //
    // Keeps answers / notes / photo_url on purpose: preserving the part-finished
    // work is the entire point. Only the completion is undone.
    //
    // NOTE: writes reopened_at / reopened_by / reopen_count / reopen_reason,
    // added by supabase-migration-store-task-reopen.sql. If that migration has
    // not been run this endpoint fails — deliberately the only thing that
    // breaks, which is why those columns are NOT in the /store-tasks/today
    // select (a missing column there would 400 the whole task list).
    const instReopenMatch = path.match(/^\/store-tasks\/([a-f0-9-]+)\/reopen$/)
    if (instReopenMatch && method === 'PATCH') {
      const id   = instReopenMatch[1]
      const body = await request.json().catch(() => ({}))

      if (!userCanAccessStoreTasks(session)) return err('Store tasks disabled for this account', 403)
      const [inst] = await db.select('store_task_instances', {
        select: 'id,store_id,status,period_key,completed_by',
        id: `eq.${id}`,
        limit: '1'
      })
      if (!inst) return err('Instance not found', 404)
      const scope = await scopedStoreIds(db, session)
      if (scope !== null && !scope.includes(inst.store_id)) return err('Forbidden', 403)

      if (inst.status !== 'completed') return err('Only a completed task can be reopened.', 400)

      // A manager, or whoever completed it — a lone sales assistant on shift
      // must not be stranded by their own mis-tap.
      const isOwnCompletion = !!session.user_id && session.user_id === inst.completed_by
      if (!isManagerRole(session) && !isOwnCompletion) {
        return err('Only a manager, or the person who completed it, can reopen this task.', 403)
      }

      // Once the period has closed, reopening would strand the row: it drops out
      // of openTodayFilter() and the mark-missed sweep then flips it to 'missed'
      // where nobody can reach it.
      const stillOpen = currentPeriodKeys(new Date()).includes(inst.period_key) ||
                        String(inst.period_key || '').startsWith('once')
      if (!stillOpen) return err('This task’s period has closed and can no longer be reopened.', 400)

      const [existing] = await db.select('store_task_instances', {
        select: 'reopen_count', id: `eq.${id}`, limit: '1'
      }).catch(() => [null])

      const updated = await db.update('store_task_instances', { id: `eq.${id}` }, {
        status:        'pending',
        completed_at:  null,
        completed_by:  null,
        reopened_at:   new Date().toISOString(),
        reopened_by:   session.user_id || null,
        reopen_count:  (Number(existing?.reopen_count) || 0) + 1,
        reopen_reason: body.reason ? String(body.reason).trim().slice(0, 500) : null
      })
      if (!updated.length) return err('Instance not found', 404)
      return json(updated[0])
    }

    // GET /reports/bm-reductions — B&M Reductions report (back office only).
    // Distinct (store, product) from Department Check scans of supplier 510001,
    // limited to the 4 clearance/dropped product types and present in Item_Master,
    // minus anything in (B&M Daily File − CN Code Master). See report_bm_reductions().
    if (path === '/reports/bm-reductions' && method === 'GET') {
      if (!isBO) return err('Back office only', 403)
      const from = url.searchParams.get('from')
      const to   = url.searchParams.get('to')
      const rows = await db.rpc('report_bm_reductions', {
        p_from: from ? new Date(from).toISOString() : null,
        p_to:   to   ? new Date(to).toISOString()   : null
      })
      return json({ rows: Array.isArray(rows) ? rows : [] })
    }

    // GET /reports/promotions — today's promotions (about 2-3k rows) joined to
    // the product master. Filtered in the browser. See report_promotions().
    if (path === '/reports/promotions' && method === 'GET') {
      const rows = await db.rpc('report_promotions', {})
      return json({ rows: Array.isArray(rows) ? rows : [] })
    }

    // GET /reports/store-tasks?from=&to=&storeId=&template_id=
    // CSV of completed/pending store task instances with answers flattened
    // (one column per defined block, plus the raw JSON for safety).
    if (path === '/reports/store-tasks' && method === 'GET') {
      if (!userCanAccessStoreTasks(session)) return err('Store tasks disabled for this account', 403)
      const p          = url.searchParams
      const from       = p.get('from')
      const to         = p.get('to')
      const explicit   = p.get('storeId')
      const templateId = p.get('template_id')
      const scope      = await scopedStoreIds(db, session)

      const range = []
      if (from) range.push(`gte.${new Date(from).toISOString().slice(0,10)}`)
      if (to)   range.push(`lte.${new Date(to).toISOString().slice(0,10)}`)

      const params = {
        select: 'id,template_id,store_id,period_key,due_date,status,completed_at,answers,notes,photo_url,store_task_templates(title,category,blocks)',
        order:  'due_date.asc,created_at.asc',
        limit:  '5000'
      }
      const csvList = (s) => (s || '').split(',').map(x => x.trim()).filter(x => x && x !== 'all')
      const emptyCsv = () => new Response('template,store_name,due_date,status,completed_at\n', {
        headers: { 'Content-Type': 'text/csv;charset=utf-8', 'Content-Disposition': 'attachment; filename="store-tasks-empty.csv"' }
      })

      if (range.length) params['due_date'] = range
      const tplWanted = csvList(templateId)
      if (tplWanted.length) {
        params['template_id'] = tplWanted.length === 1 ? `eq.${tplWanted[0]}` : `in.(${tplWanted.join(',')})`
      }
      const storesWanted = csvList(explicit)
      if (storesWanted.length) {
        const allowed = scope === null ? storesWanted : storesWanted.filter(id => scope.includes(id))
        if (!allowed.length) return emptyCsv()
        params['store_id'] = allowed.length === 1 ? `eq.${allowed[0]}` : `in.(${allowed.join(',')})`
      } else if (scope !== null) {
        if (!scope.length) return emptyCsv()
        params['store_id'] = `in.(${scope.join(',')})`
      }

      const [rows, stores, users] = await Promise.all([
        db.select('store_task_instances', params),
        db.select('stores', { select: 'id,store_name' }),
        db.select('users', { select: 'id,display_name' })
      ])
      const storeName = Object.fromEntries(stores.map(s => [s.id, s.store_name]))
      const userName  = Object.fromEntries(users.map(u => [u.id, u.display_name]))

      // Build the union of all block labels across the matching templates
      // so the CSV has stable columns.
      const blockCols = new Set()
      for (const r of rows) {
        const blocks = r.store_task_templates?.blocks
        if (!Array.isArray(blocks)) continue
        for (const b of blocks) if (b?.label) blockCols.add(b.label)
      }
      const blockLabels = [...blockCols]

      const baseCols = ['template','store_name','due_date','period_key','status','completed_at','completed_by','notes','photo_url']
      const cols     = [...baseCols, ...blockLabels, 'answers_json']
      const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`

      const flat = rows.map(r => {
        const t       = r.store_task_templates || {}
        const blocks  = Array.isArray(t.blocks) ? t.blocks : []
        const ans     = r.answers && typeof r.answers === 'object' ? r.answers : {}
        // Format an answer value for a flat cell. Object values (e.g. an
        // expiry-sweep line) become a space-joined summary; arrays (repeatable
        // blocks) become one summary per line separated by ' | '.
        const fmtOne = x => (x && typeof x === 'object' && !Array.isArray(x))
          ? Object.values(x).filter(z => z !== null && z !== undefined && z !== '').join(' ')
          : String(x ?? '')
        const labelTo = {}
        for (const b of blocks) {
          if (!b?.label) continue
          const v = ans[b.id]
          labelTo[b.label] = Array.isArray(v)
            ? v.map(fmtOne).join(' | ')
            : (v === null || v === undefined ? '' : (typeof v === 'object' ? fmtOne(v) : String(v)))
        }
        return {
          template:     t.title || '',
          store_name:   storeName[r.store_id] || '',
          due_date:     periodEnd(r.period_key),
          period_key:   r.period_key || '',
          status:       r.status || '',
          completed_at: r.completed_at || '',
          completed_by: r.completed_by ? (userName[r.completed_by] || '') : '',
          notes:        r.notes || '',
          photo_url:    r.photo_url || '',
          answers_json: JSON.stringify(ans),
          ...labelTo
        }
      })

      // ?format=json returns flat rows + column metadata for client-side xlsx
      if (p.get('format') === 'json') {
        const humanHeaders = [
          'Task Template', 'Store', 'Due Date', 'Period', 'Status',
          'Completed At', 'Completed By', 'Notes', 'Photo', ...blockLabels, 'Answers (JSON)'
        ]
        return new Response(JSON.stringify({ cols, headers: humanHeaders, rows: flat }), {
          headers: { 'Content-Type': 'application/json' }
        })
      }

      const header = cols.join(',')
      const lines  = flat.map(r => cols.map(c => esc(r[c])).join(','))
      const csv    = [header, ...lines].join('\n') + '\n'
      const filename = `store-tasks-${(from || 'start').slice(0,10)}-to-${(to || 'now').slice(0,10)}.csv`
      return new Response(csv, {
        headers: {
          'Content-Type':        'text/csv;charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`
        }
      })
    }

    // GET /reports/store-tasks/json?from=&to=&storeId=&template_id=
    // Same filter shape, returns JSON for on-screen rendering.
    if (path === '/reports/store-tasks/json' && method === 'GET') {
      if (!userCanAccessStoreTasks(session)) return err('Store tasks disabled for this account', 403)
      const p          = url.searchParams
      const from       = p.get('from')
      const to         = p.get('to')
      const explicit   = p.get('storeId')
      const templateId = p.get('template_id')
      const scope      = await scopedStoreIds(db, session)

      const range = []
      if (from) range.push(`gte.${new Date(from).toISOString().slice(0,10)}`)
      if (to)   range.push(`lte.${new Date(to).toISOString().slice(0,10)}`)

      const params = {
        select: 'id,template_id,store_id,period_key,due_date,status,created_at,completed_at,completed_by,answers,notes,photo_url,store_task_templates(title,category,blocks)',
        order:  'due_date.desc',
        limit:  '500'
      }
      const csvJson = (s) => (s || '').split(',').map(x => x.trim()).filter(x => x && x !== 'all')

      if (range.length) params['due_date'] = range
      const tplWantedJ = csvJson(templateId)
      if (tplWantedJ.length) {
        params['template_id'] = tplWantedJ.length === 1 ? `eq.${tplWantedJ[0]}` : `in.(${tplWantedJ.join(',')})`
      }
      const storesWantedJ = csvJson(explicit)
      if (storesWantedJ.length) {
        const allowed = scope === null ? storesWantedJ : storesWantedJ.filter(id => scope.includes(id))
        if (!allowed.length) return json([])
        params['store_id'] = allowed.length === 1 ? `eq.${allowed[0]}` : `in.(${allowed.join(',')})`
      } else if (scope !== null) {
        if (!scope.length) return json([])
        params['store_id'] = `in.(${scope.join(',')})`
      }
      const rows = await db.select('store_task_instances', params)
      return json(rows.map(r => ({ ...r, deadline: periodEnd(r.period_key) })))
    }

    // GET /reports/expiry-overview?from=&to=&storeId=
    // Unified expiry / Reduce-to-Clear activity across BOTH data sources:
    //  - HO Task M (Routine Expiry Sweep) records in task_records
    //  - Store-Task "expiry_sweep" block lines in store_task_instances.answers
    // Returns { rows, cols, headers } for on-screen render + client xlsx.
    if (path === '/reports/expiry-overview' && method === 'GET') {
      if (!isBO) return err('Back office only', 403)

      const EXPIRY_COLS    = ['source','store_name','date','category','barcode','description','expiry_date','days_to_expiry','units','action','markdown_pct']
      const EXPIRY_HEADERS = ['Source','Store','Date','Category','Product Barcode','Description','Expiry Date','Days to Expiry','Units','Action','Markdown %']

      const p        = url.searchParams
      const from     = p.get('from')
      const to       = p.get('to')
      const explicit = p.get('storeId')
      const scope    = await scopedStoreIds(db, session)

      const csvL = (s) => (s || '').split(',').map(x => x.trim()).filter(x => x && x !== 'all')
      const storesWanted = csvL(explicit)
      let storeFilter = null   // array of ids, or null = no restriction
      if (storesWanted.length) {
        const allowed = scope === null ? storesWanted : storesWanted.filter(id => scope.includes(id))
        if (!allowed.length) return json({ rows: [], cols: EXPIRY_COLS, headers: EXPIRY_HEADERS })
        storeFilter = allowed
      } else if (scope !== null) {
        if (!scope.length) return json({ rows: [], cols: EXPIRY_COLS, headers: EXPIRY_HEADERS })
        storeFilter = scope
      }

      const stores    = await db.select('stores', { select: 'id,store_name' })
      const storeName = Object.fromEntries(stores.map(s => [s.id, s.store_name]))

      // Days between an expiry date and when it was logged (as-of-entry).
      const dnum = (exp, whenIso) => {
        if (!exp || !/^\d{4}-\d{2}-\d{2}$/.test(exp)) return ''
        const e = Date.parse(exp + 'T00:00:00Z')
        const w = Date.parse(String(whenIso || '').slice(0, 10) + 'T00:00:00Z')
        return (isNaN(e) || isNaN(w)) ? '' : Math.round((e - w) / 86400000)
      }

      const rows = []
      // Row cap per source. We ask for CAP rows and report truncation honestly
      // rather than silently clipping the dataset — a clipped set would make the
      // summary totals under-report with nothing on screen to say so.
      const CAP = 20000
      const truncated = { ho: false, store: false }

      // ── Source 1: HO Task M records ──
      const trParams = {
        select:    'store_id,barcode_no,product_code,item_name,description,quantity,details,created_at',
        task_type: 'eq.M',
        order:     'created_at.desc',
        limit:     String(CAP)
      }
      const trRange = []
      if (from) trRange.push(`gte.${new Date(from).toISOString()}`)
      if (to)   trRange.push(`lte.${new Date(new Date(to).getTime() + 86399000).toISOString()}`)
      if (trRange.length) trParams.created_at = trRange
      if (storeFilter) trParams.store_id = storeFilter.length === 1 ? `eq.${storeFilter[0]}` : `in.(${storeFilter.join(',')})`
      const mRows = await db.select('task_records', trParams)
      if (mRows.length >= CAP) truncated.ho = true
      for (const r of mRows) {
        const d = r.details && typeof r.details === 'object' ? r.details : {}
        rows.push({
          source:         'HO sweep',
          store_name:     storeName[r.store_id] || '',
          date:           String(r.created_at || '').slice(0, 10),
          category:       d.category || '',
          barcode:        r.barcode_no || r.product_code || '',
          description:    r.item_name || r.description || '',
          expiry_date:    d.expiry_date || '',
          days_to_expiry: d.days_to_expiry ?? dnum(d.expiry_date, r.created_at),
          units:          r.quantity ?? '',
          action:         d.action_taken || '',
          markdown_pct:   d.markdown_pct ?? ''
        })
      }

      // ── Source 2: Store-Task expiry_sweep block lines ──
      // Narrow to templates that actually contain an expiry_sweep block first.
      // Without this the query pulls every completed instance of every template
      // (each carrying its answers jsonb), which is mostly rows we then throw
      // away — and it burns the row cap on irrelevant data.
      const allTemplates  = await db.select('store_task_templates', { select: 'id,blocks' })
      const sweepTplIds   = allTemplates
        .filter(t => Array.isArray(t.blocks) && t.blocks.some(b => b?.type === 'expiry_sweep'))
        .map(t => t.id)

      const sRows = sweepTplIds.length ? await (async () => {
        const siParams = {
          select: 'store_id,due_date,completed_at,status,answers,store_task_templates(category,blocks)',
          status: 'eq.completed',
          order:  'due_date.desc',
          limit:  String(CAP)
        }
        siParams.template_id = sweepTplIds.length === 1 ? `eq.${sweepTplIds[0]}` : `in.(${sweepTplIds.join(',')})`
        const siRange = []
        if (from) siRange.push(`gte.${new Date(from).toISOString().slice(0, 10)}`)
        if (to)   siRange.push(`lte.${new Date(to).toISOString().slice(0, 10)}`)
        if (siRange.length) siParams.due_date = siRange
        if (storeFilter) siParams.store_id = storeFilter.length === 1 ? `eq.${storeFilter[0]}` : `in.(${storeFilter.join(',')})`
        return db.select('store_task_instances', siParams)
      })() : []
      if (sRows.length >= CAP) truncated.store = true

      for (const inst of sRows) {
        const t      = inst.store_task_templates || {}
        const blocks = Array.isArray(t.blocks) ? t.blocks : []
        const ans    = inst.answers && typeof inst.answers === 'object' ? inst.answers : {}
        for (const b of blocks) {
          if (b.type !== 'expiry_sweep') continue
          const lines = Array.isArray(ans[b.id]) ? ans[b.id] : []
          const when  = inst.completed_at || inst.due_date
          for (const ln of lines) {
            if (!ln || typeof ln !== 'object') continue
            rows.push({
              source:         'Store sweep',
              store_name:     storeName[inst.store_id] || '',
              date:           String(when || '').slice(0, 10),
              category:       ln.category || b.category || t.category || '',
              barcode:        ln.barcode || '',
              description:    ln.description || '',
              expiry_date:    ln.expiry_date || '',
              days_to_expiry: ln.days_to_expiry ?? dnum(ln.expiry_date, when),
              units:          ln.units ?? '',
              action:         ln.action || '',
              markdown_pct:   ln.markdown_pct ?? ''
            })
          }
        }
      }

      // No summary is computed here on purpose. The report recomputes the
      // totals client-side so they follow the on-screen category/action
      // filters; a second server-side copy could only drift from it.
      return json({
        rows, cols: EXPIRY_COLS, headers: EXPIRY_HEADERS,
        // true when a source hit the row cap — the client warns that the
        // dataset (and therefore the totals) is incomplete.
        truncated: truncated.ho || truncated.store,
        truncated_detail: truncated,
        row_cap: CAP
      })
    }

    // GET /store-tasks/stats?storeId=&from=&to=
    if (path === '/store-tasks/stats' && method === 'GET') {
      if (!userCanAccessStoreTasks(session)) return err('Store tasks disabled for this account', 403)
      const p = url.searchParams
      const from = p.get('from') || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10)
      const to   = p.get('to')   || new Date().toISOString().slice(0, 10)
      const explicit = p.get('storeId')
      const scope = await scopedStoreIds(db, session)

      const empty = () => json({ per_store: [], overall: { total: 0, completed: 0, pending: 0, missed: 0, completion_pct: 0 } })
      let storeIds = null
      if (explicit && explicit !== 'all') {
        if (scope !== null && !scope.includes(explicit)) return empty()
        storeIds = [explicit]
      } else if (scope !== null) {
        if (!scope.length) return empty()
        storeIds = scope
      }

      // Aggregated server-side in Postgres (store_task_stats_agg) rather than
      // fetched with limit:5000 and reduced in JS -- that cap silently
      // truncated any wide-scope view once volume passed it. Verified live:
      // the 30-day default alone is ~15,800 rows chain-wide.
      const stats = await db.rpc('store_task_stats_agg', {
        p_store_ids: storeIds, p_from: from, p_to: to
      })
      return json(stats || { per_store: [], overall: { total: 0, completed: 0, pending: 0, missed: 0, completion_pct: 0 } })
    }

    // GET /dashboard/stats?from=&to=&storeId=&storeIds=a,b,c
    if (path === '/dashboard/stats' && method === 'GET') {
      const p = url.searchParams
      const from = p.get('from')
      const to   = p.get('to')
      const bucket = p.get('bucket') || 'auto'   // day | week | month | auto
      const explicit = p.get('storeId')
      const multi    = (p.get('storeIds') || '').split(',').map(s => s.trim()).filter(Boolean)
      const scope = await scopedStoreIds(db, session)
      const empty = () => json({ totals: { all: 0, pending: 0, completed: 0, no_change_needed: 0, store_completed: 0 }, ho_totals: { all: 0, pending: 0, completed: 0, no_change_needed: 0, store_completed: 0 }, ops_totals: { all: 0, pending: 0, store_completed: 0 }, by_task_type: [], by_store: [], by_day: [], recent: [], bucket: 'day', stats_from: null, data_from: null, data_to: null, dept_check_range: { days: 7, from: null, to: null, store_ids: [] } })

      // Resolve which store_ids the SQL should see (null = no scope filter,
      // [] = nothing accessible, [...] = explicit set).
      let storeIds = null
      if (multi.length) {
        storeIds = scope === null ? multi : multi.filter(id => scope.includes(id))
        if (!storeIds.length) return empty()
      } else if (explicit && explicit !== 'all') {
        if (scope !== null && !scope.includes(explicit)) return empty()
        storeIds = [explicit]
      } else if (scope !== null) {
        if (!scope.length) return empty()
        storeIds = scope
      }

      // If the resolved scope happens to cover every active store (an
      // area/store list that adds up to "everything" rather than a true
      // admin/all_stores session), normalize to null. dashboard_stats scans
      // store_id = ANY(array) via a (store_id, created_at) index as one
      // small range scan per array value merged together -- ~13x more page
      // reads than the single unscoped scan for the same rows, and was the
      // real cause behind this RPC's statement timeouts on "all stores"
      // views for non-admin sessions.
      if (storeIds !== null) {
        const activeStores = await db.select('stores', { select: 'id', is_active: 'eq.true' })
        const storeIdSet = new Set(storeIds)
        if (activeStores.length && activeStores.every(s => storeIdSet.has(s.id))) {
          storeIds = null
        }
      }

      // Push all the heavy aggregation into Postgres -- the RPC returns a
      // single JSON blob with totals, by_task_type, by_store, by_day, recent.
      // Saves a 5000-row Worker fetch on every dashboard load.
      //
      // v2 reads task_stats_daily for every day before today and live
      // task_records for today, so the numbers survive the nightly purge that
      // deletes J/K after scan_record_retention_days regardless of status.
      // See supabase-migration-dashboard-stats-v2.sql. v1 is still deployed
      // untouched -- reverting is this one string.
      const rpcRes = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/dashboard_stats_v2`, {
        method: 'POST',
        headers: {
          'apikey':        env.SUPABASE_ANON_KEY,
          ...sbBearer(env.SUPABASE_ANON_KEY),
          'Content-Type':  'application/json'
        },
        body: JSON.stringify({
          p_from:      from ? new Date(from).toISOString() : null,
          p_to:        to   ? new Date(to).toISOString()   : null,
          p_store_ids: storeIds,
          p_bucket:    bucket
        })
      })
      if (!rpcRes.ok) {
        return err(`Dashboard RPC failed: ${await rpcRes.text()}`, 502)
      }
      const stats = await rpcRes.json()

      // by_day arrives already bucketed (day/week/month by range length) and
      // gap-filled by the RPC. The old 14-day fill loop that used to live here
      // was a hard cap: it silently discarded days 15-30 of a 30-day range and
      // made any longer range impossible to chart.
      // Hide by_store for non-BO -- only HO needs the per-store split.
      if (!isBO) stats.by_store = []
      return json(stats)
    }

    // GET /manager/overview — phone-friendly rollup for store/area managers.
    // Returns:
    //   - totals: chain-wide-but-scoped KPI numbers for today
    //   - per_store: rollup row per store the user can see
    //   - by_day_7: each store's last-7-days completion % for the heatmap
    if (path === '/manager/overview' && method === 'GET') {
      if (!isManagerRole(session)) return err('Forbidden', 403)
      const scope = await scopedStoreIds(db, session)
      const empty = () => json({ totals: { ho_today:0, ho_pending:0, ho_to_clear:0, store_completion_pct:0, photos_today:0 }, per_store: [], by_day_7: [] })
      if (scope !== null && !scope.length) return empty()

      // Aggregated server-side (manager_overview RPC) instead of pulling up to
      // 5000 task_records + 5000 store_task_instances into the Worker and
      // reducing in JS. That cap silently truncated every KPI on this page for
      // any multi-store view once volume passed it -- verified live: 7-day
      // task_records volume alone is 56,235 rows chain-wide, over 11x the cap.
      const overview = await db.rpc('manager_overview', { p_store_ids: scope })
      return overview ? json(overview) : empty()
    }

    // GET /app-config — small set of client-facing flags any signed-in user
    // can read (e.g. whether the camera scan button is enabled chain-wide).
    if (path === '/app-config' && method === 'GET') {
      const rows = await db.select('app_settings', {
        select: 'key,value',
        key: 'in.(scanner_camera_enabled,competition_enabled,scan_record_retention_days,archive_retention_days)'
      })
      const byKey = Object.fromEntries(rows.map(r => [r.key, r.value]))
      // Retention is surfaced here because the Archive confirmation tells the
      // user how long the record will be kept, and that promise has to come
      // from the settings rather than a number typed into the UI -- otherwise
      // changing retention silently makes the dialog lie. Read by every signed-in
      // user, store logins included, so it cannot live behind /admin/settings.
      const posInt = (v, dflt) => {
        const n = Number(String(v ?? '').trim())
        return Number.isFinite(n) && n >= 1 ? Math.floor(n) : dflt
      }
      const liveDays    = posInt(byKey.scan_record_retention_days, 21)
      const archiveDays = posInt(byKey.archive_retention_days, 35)
      return json({
        scanner_camera_enabled: byKey.scanner_camera_enabled === 'true',
        // Default ON when the row is absent, so a fresh deploy shows the module.
        competition_enabled: byKey.competition_enabled !== 'false',
        // Whether the "Send to Price Intelligence" button in Reports is live —
        // true once the shared key HPI_SCANNER_KEY is set as a Worker env var
        // (the HPI address is fixed; HPI_API_URL may override it). Hides a dead
        // button until it's configured.
        hpi_pricing_enabled: !!env.HPI_SCANNER_KEY,
        retention: {
          live_days:    liveDays,
          archive_days: archiveDays,
          total_days:   liveDays + archiveDays,
        },
      })
    }

    // GET /task-types
    if (path === '/task-types' && method === 'GET') {
      const rows = await db.select('task_types', {
        select: 'code,name,frequency,sort_order,display_order,is_active',
        is_active: 'eq.true',
        order: 'display_order.asc,sort_order.asc'
      })
      return json(rows)
    }

    // GET /lookup-options?kind=reason_code&task_type=C
    if (path === '/lookup-options' && method === 'GET') {
      const kind     = url.searchParams.get('kind')
      const taskType = url.searchParams.get('task_type')
      if (!kind) return err('kind required', 400)
      // Every other kind here is a shared pick-list (reason codes, categories)
      // that store users legitimately need. canned_reply is different: it is
      // head-office reply text, so it follows the same rule as the picker that
      // renders it and hiding the button is not the only thing guarding it.
      if (kind === 'canned_reply' && !isReviewerRole(session)) return err('Forbidden', 403)
      const params = { select: 'id,kind,label,task_types,sort_order,is_active', kind: `eq.${kind}`, is_active: 'eq.true', order: 'sort_order.asc' }
      if (taskType) params['task_types'] = `cs.{${taskType}}`  // array contains
      const rows = await db.select('lookup_options', params)
      return json(rows)
    }

    // GET /suppliers
    if (path === '/suppliers' && method === 'GET') {
      const rows = await db.select('suppliers', {
        select: 'id,supplier_code,supplier_name,is_active',
        is_active: 'eq.true',
        order: 'supplier_name.asc'
      })
      return json(rows)
    }

    // ── Photos ────────────────────────────────────────────────────────────
    // POST /photos/upload   multipart/form-data: file, slot, tempId
    if (path === '/photos/upload' && method === 'POST') {
      const form   = await request.formData()
      const file   = form.get('file')
      const slot   = String(form.get('slot') || '')
      const tempId = String(form.get('tempId') || '')

      if (!file || !slot || !tempId) return err('file, slot, tempId required', 400)
      if (!['product', 'barcode', 'store_task', 'message'].includes(slot)) return err('Invalid slot', 400)
      if (!/^[a-zA-Z0-9-]{8,64}$/.test(tempId))   return err('Invalid tempId', 400)
      // Hard cap so a giant phone-camera upload can't blow the Worker memory
      // budget. 25 MB is comfortably above a 4K JPEG / a normal PDF receipt.
      const MAX_UPLOAD_BYTES = 25 * 1024 * 1024
      if (file.size && file.size > MAX_UPLOAD_BYTES) {
        return err(`File too large (${Math.round(file.size / 1024 / 1024)} MB) — max is ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`, 413)
      }

      // Derive an extension. Photos always end up as .jpg (client compresses
      // to JPEG before sending). For store_task uploads we keep whatever the
      // browser told us so PDFs / CSVs / docs stay viewable. Fallback: .bin.
      const extFromMime = (mime) => {
        const m = String(mime || '').toLowerCase()
        if (m.startsWith('image/jpeg') || m.startsWith('image/jpg')) return 'jpg'
        if (m.startsWith('image/png'))  return 'png'
        if (m.startsWith('image/webp')) return 'webp'
        if (m.startsWith('image/'))     return 'jpg'
        if (m === 'application/pdf')    return 'pdf'
        if (m === 'text/csv')           return 'csv'
        if (m === 'text/plain')         return 'txt'
        if (m === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') return 'xlsx'
        if (m === 'application/vnd.ms-excel') return 'xls'
        if (m === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx'
        if (m === 'application/msword') return 'doc'
        return 'bin'
      }
      const ext = (slot === 'product' || slot === 'barcode' || slot === 'message')
        ? 'jpg'                                   // these are always compressed images
        : extFromMime(file.type)                  // store_task — keep the actual format

      // store_task and message photos live under their own prefix so retention
      // rules can target each kind separately if needed.
      const objectPath =
        slot === 'store_task' ? `store-tasks/${tempId}.${ext}` :
        slot === 'message'    ? `messages/${tempId}.${ext}`    :
        `${tempId}/${slot}.${ext}`
      const uploadUrl  = `${env.SUPABASE_URL}/storage/v1/object/task-photos/${objectPath}`

      const upRes = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          'apikey':        env.SUPABASE_ANON_KEY,
          ...sbBearer(env.SUPABASE_ANON_KEY),
          'Content-Type':  file.type || 'application/octet-stream',
          'x-upsert':      'true'
        },
        body: await file.arrayBuffer()
      })
      if (!upRes.ok) return err(`Storage upload failed: ${await upRes.text()}`, 500)

      return json({
        url:  `${env.SUPABASE_URL}/storage/v1/object/public/task-photos/${objectPath}`,
        path: objectPath
      })
    }

    // DELETE /photos?path=<objectPath>   — cleanup on cancel / save failure
    if (path === '/photos' && method === 'DELETE') {
      const objectPath = url.searchParams.get('path') || ''
      const isProductPhoto = /^[a-zA-Z0-9-]{8,64}\/(product|barcode)\.(jpg|png|webp)$/.test(objectPath)
      const isStorePhoto   = /^store-tasks\/[a-zA-Z0-9-]{8,64}\.[a-z0-9]{2,5}$/.test(objectPath)
      if (!isProductPhoto && !isStorePhoto) return err('Invalid path', 400)
      const delUrl = `${env.SUPABASE_URL}/storage/v1/object/task-photos/${objectPath}`
      const dRes   = await fetch(delUrl, {
        method:  'DELETE',
        headers: { 'apikey': env.SUPABASE_ANON_KEY, ...sbBearer(env.SUPABASE_ANON_KEY) }
      })
      if (!dRes.ok && dRes.status !== 404) return err(`Storage delete failed: ${await dRes.text()}`, 500)
      return json({ ok: true })
    }

    // GET /products/lookup
    // Joins suppliers so the scan-result UI can show "Supplier: X" subtly.
    // GET /alt-barcodes/lookup?barcode=  — scan lookup by barcode_no.
    // Returns the item details to show in the task body after a scan.
    // GET /scan/lookup?barcode=… — both halves of a scan lookup in one request.
    //
    // A caller otherwise hits /alt-barcodes/lookup, waits for the EAN to come
    // back to the device, then calls /prices/lookup with it — two round trips
    // over shop wifi, strictly sequential because the second needs the first's
    // answer. Done here, both Supabase queries stay inside the edge Worker and
    // the slow device link is crossed once.
    //
    // Also halves the Worker requests for the caller, which matters on its own:
    // the account is on the 100k/day free plan and Department Check alone is
    // ~20k/day.
    //
    // Returns the alt_barcodes row with the price row nested under `price`, so
    // the shape is a superset of what the two endpoints return separately. Both
    // of those remain in place and unchanged — every existing task form still
    // uses them.
    if (path === '/scan/lookup' && method === 'GET') {
      const barcode = url.searchParams.get('barcode')
      if (!barcode) return json(null)
      // The three-step resolution lives in resolveScan() so this endpoint and
      // the merged POST /task-records enrichment cannot drift apart.
      return json(await resolveScan(db, barcode))
    }

    if (path === '/alt-barcodes/lookup' && method === 'GET') {
      const barcode = url.searchParams.get('barcode')
      if (!barcode) return json(null)
      // A barcode can belong to more than one product (273 in the current
      // master), so this is no longer guaranteed to be a single row. Order so
      // the ACTIVE one wins: 'Active' sorts before 'Inactive', and PostgREST
      // leaves nulls last. Checked against the whole master -- every shared
      // barcode is exactly one Active + one Inactive, so this never has to
      // break a genuine tie. item_status is the tiebreaker if that ever
      // changes; without the ordering, `limit 1` would return whichever row
      // Postgres happened to hand back and a scan could resolve to a
      // discontinued product.
      const scanned = String(barcode).trim()
      const selectAlt = (code) => db.select('alt_barcodes', {
        select: 'barcode_no,ean_barcode,item_name,supl_id,supplier_code,item_status,barcode_status',
        barcode_no: `eq.${code}`,
        order: 'barcode_status.asc,item_status.asc',
        limit: '1'
      })

      const rows = await selectAlt(scanned)
      if (rows[0]) return json(rows[0])

      // Several handhelds are configured not to transmit the UPC-A check
      // digit, so a 12-digit US barcode arrives as 11 digits and never
      // matches. Measured 2026-09-21: 73 such scans in 60 days across six
      // stores (Tallaght, Athy, Ennis Ballymaley, Crumlin, Longford Axis,
      // Milford). 49 of 55 stores are unaffected, so it is a per-device
      // setting rather than the hardware.
      //
      // An 11-digit code is never a valid retail barcode (UPC-A is 12,
      // EAN-13 is 13, EAN-8 is 8), so the length alone is the signature, and
      // the check digit is arithmetically determined by the other eleven —
      // exactly ONE candidate, not a guess among ten.
      //
      // The guard against inventing a product: the candidate is only returned
      // if it actually exists in alt_barcodes. A miss falls through to null,
      // exactly as before. recovered_from reports the correction so it is
      // visible rather than silent; older clients simply ignore the field.
      if (/^[0-9]{11}$/.test(scanned)) {
        const recovered = await selectAlt(scanned + upcaCheckDigit(scanned))
        if (recovered[0]) return json({ ...recovered[0], recovered_from: scanned })
      }

      // Some products have no real barcode and are keyed on the shelf ticket
      // by their ean_barcode instead of alt_barcodes.barcode_no. Tried last,
      // so a genuine barcode_no match always wins. No recovered_from here --
      // the scanned/typed value is correct as-is and belongs in the saved
      // record's barcode_no unchanged; this only attaches the product info a
      // barcode_no-only lookup would otherwise miss entirely. Found via a
      // backfill of ~1,400 "No Department" Department Check records that all
      // resolved cleanly against ean_barcode (2026-09-28).
      const byEan = await db.select('alt_barcodes', {
        select: 'barcode_no,ean_barcode,item_name,supl_id,supplier_code,item_status,barcode_status',
        ean_barcode: `eq.${scanned}`,
        order: 'barcode_status.asc,item_status.asc',
        limit: '1'
      })
      if (byEan[0]) return json(byEan[0])

      return json(null)
    }

    // GET /product-master/filters — distinct values for the dropdown filters.
    if (path === '/product-master/filters' && method === 'GET') {
      const opts = await db.rpc('product_master_filters', {})
      return json(opts || {})
    }

    // GET /product-master?q=&page=&category=&subcategory=&product_type=&supplier=
    //   &product_status=  — paginated Product Master for ALL users.
    // Plain join view over alt_barcodes + prices (no stored copy). Search across
    // description/barcode/code + exact-match dropdown filters. 100 rows/page.
    if (path === '/product-master' && method === 'GET') {
      const q     = (url.searchParams.get('q') || '').trim()
      const limit = 100
      const page  = Math.max(1, Number(url.searchParams.get('page')) || 1)
      const params = {
        select: 'product_code,product_description,selling_price,category,subcategory,product_barcode,product_status,barcode_status,product_type,supplier',
        order:  'product_description.asc',
        limit:  String(limit),
        offset: String((page - 1) * limit)
      }
      if (q.length >= 2) {
        const safe = q.replace(/[%,()*]/g, ' ').trim()
        // The view shows one barcode per product, so an exact barcode search
        // could miss a product's other barcodes. Resolve the typed value
        // against ALL barcodes/codes first, then match the product(s) it maps to.
        const ors = [`product_description.ilike.*${safe}*`]
        try {
          const hits = await db.select('alt_barcodes', {
            select: 'ean_barcode',
            or:     `(barcode_no.eq.${safe},ean_barcode.eq.${safe})`,
            limit:  '50'
          })
          const eans = [...new Set(hits.map(h => h.ean_barcode).filter(Boolean))]
          if (eans.length) ors.push(`product_code.in.(${eans.join(',')})`)
        } catch (_) { /* fall back to description-only search */ }
        params['or'] = `(${ors.join(',')})`
      }
      // Active-supplier filtering now lives IN the product_master view itself
      // (WHERE NOT EXISTS(suppliers) OR EXISTS(active supplier match)) --
      // previously this ran two unbounded db.select() calls against
      // alt_barcodes (96,971 distinct products, no default row limit) on
      // EVERY page load just to build an IN-list. Same behaviour, computed
      // once per query as a JOIN instead of two round trips into the Worker.
      // Exact-match dropdown filters (AND-combined). A specific supplier selection
      // overrides the active-suppliers default set above.
      for (const f of ['category', 'subcategory', 'product_type', 'supplier', 'product_status']) {
        const v = (url.searchParams.get(f) || '').trim()
        if (v) params[f] = `eq.${v}`
      }
      const { rows, total } = await db.selectPage('product_master', params)
      return json({ rows, total, page, limit, pages: Math.max(1, Math.ceil(total / limit)) })
    }

    // ── Task records ──────────────────────────────────────────────────────

    if (path === '/task-records' && method === 'GET') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const p = url.searchParams
      const taskType  = p.get('task_type')
      const status    = p.get('status')
      const from      = p.get('from')
      const to        = p.get('to')
      const explicit  = p.get('storeId')
      // Alt-barcode snapshot columns captured at scan time: whether the product
      // and its barcode were Active/Inactive in the master when it was scanned.
      const itemStatus    = p.get('item_status')
      const barcodeStatus = p.get('barcode_status')

      // Pagination -- caps mean a single request can never blow the Worker
      // budget even at 55-store scale. Default 200 rows / max 1000.
      const MAX_LIMIT     = 1000
      const DEFAULT_LIMIT = 200
      const reqLimit  = Number(p.get('limit'))  || DEFAULT_LIMIT
      const limit     = Math.min(Math.max(1, reqLimit), MAX_LIMIT)
      const offset    = Math.max(0, Number(p.get('offset')) || 0)

      const empty = () => json({ records: [], total: 0, limit, offset, has_more: false })

      const includeCleared = p.get('includeCleared') === '1'
      const scope = await scopedStoreIds(db, session)
      // null = unrestricted; otherwise filter to the scope's stores.
      const params = {
        select: 'id,task_type,store_id,supplier_name_text,product_code,product_barcode,product_name_label,actual_product_name,description,uom,quantity,notes,photo_product_url,photo_barcode_url,details,status,review_notes,reviewed_at,marked_for_deletion,completed_at,store_completed_at,cleared_at,created_at,updated_at,barcode_no,item_name,supl_id,supplier_code,item_status,barcode_status,priced_at,pricing_removed_at,sent_to_pricing_at,messages_resolved_at,messages_resolved_by_name,assigned_to,assigned_to_name,assigned_by_name,assigned_at',
        order:  'created_at.desc',
        limit:  String(limit),
        offset: String(offset)
      }
      const csv = (s) => (s || '').split(',').map(x => x.trim()).filter(x => x && x !== 'all')
      const storesWanted = csv(explicit)
      if (storesWanted.length) {
        const allowed = scope === null ? storesWanted : storesWanted.filter(id => scope.includes(id))
        if (!allowed.length) return empty()
        params['store_id'] = allowed.length === 1 ? `eq.${allowed[0]}` : `in.(${allowed.join(',')})`
      } else if (scope !== null) {
        if (!scope.length) return empty()
        params['store_id'] = `in.(${scope.join(',')})`
      }
      const tt = csv(taskType)
      if (tt.length) params['task_type'] = tt.length === 1 ? `eq.${tt[0]}` : `in.(${tt.join(',')})`
      const ss = csv(status)
      if (ss.length)                       params['status'] = ss.length === 1 ? `eq.${ss[0]}` : `in.(${ss.join(',')})`
      else if (!includeCleared)            params['status'] = `neq.cleared`
      // Product / Barcode status (Active | Inactive), matched case-insensitively
      // because the sync has historically written both cases.
      const isv = csv(itemStatus)
      if (isv.length) params['item_status'] = isv.length === 1
        ? `ilike.${isv[0]}` : `in.(${isv.join(',')})`
      const bsv = csv(barcodeStatus)
      if (bsv.length) params['barcode_status'] = bsv.length === 1
        ? `ilike.${bsv[0]}` : `in.(${bsv.join(',')})`

      // Pricing state — the four states the report bubble shows, expressed as
      // PostgREST predicates over the three timestamps that define them. Kept in
      // step with pricingStateId() in client/src/lib/pricingState.js and the
      // CASE in task_record_duplicate_keys().
      //
      // Multiple selections OR together, which is why this uses `or=` rather
      // than stacking column filters: each state is a CONJUNCTION of three
      // column tests, so several states cannot be expressed as one flat AND.
      const PRICING_PREDICATE = {
        in_pricing:       'and(sent_to_pricing_at.not.is.null,priced_at.is.null,pricing_removed_at.is.null)',
        priced:           'and(priced_at.not.is.null,pricing_removed_at.is.null)',
        priced_removed:   'and(priced_at.not.is.null,pricing_removed_at.not.is.null)',
        removed_unpriced: 'and(priced_at.is.null,pricing_removed_at.not.is.null)',
      }
      const wantPricing = csv(p.get('pricing_state')).filter(x => PRICING_PREDICATE[x])
      if (wantPricing.length) {
        params['or'] = `(${wantPricing.map(x => PRICING_PREDICATE[x]).join(',')})`
      }

      // C7: hide store-confirmed records that are pending deletion from all
      // task list views. They remain in the DB until the retention cleanup runs.
      params['marked_for_deletion'] = 'neq.true'

      // ?assignedTo=me | <user_id> — records handed to a colleague, so the
      // grid's "Assigned to me" toggle and the nav badge's count can both ask
      // the same question. 'me' resolves to the caller rather than trusting a
      // client-supplied id, since that id would otherwise let one back-office
      // login read another's assignment queue by guessing their user_id.
      const assignedTo = p.get('assignedTo')
      if (assignedTo) params['assigned_to'] = `eq.${assignedTo === 'me' ? session.user_id : assignedTo}`

      const range = []
      if (from) range.push(`gte.${new Date(from).toISOString()}`)
      if (to)   range.push(`lte.${new Date(to).toISOString()}`)
      if (range.length) params['created_at'] = range

      // Use an ESTIMATED count here — an exact COUNT(*) over this large, growing
      // table (all stores × high-volume J/K over a wide date range) scans every
      // matching row and hit the Postgres statement timeout (57014). 'estimated'
      // stays exact for small result sets and uses the planner estimate for huge
      // ones, so the report always returns quickly.
      const { rows, total } = await db.selectPage('task_records', params, 'estimated')

      // Annotate each record with how many messages are attached (any state).
      let msgCountMap = {}
      if (rows.length) {
        const msgRows = await db.select('task_record_messages', {
          select:    'record_id',
          record_id: `in.(${rows.map(r => r.id).join(',')})`,
          limit:     '10000'
        }).catch(() => [])
        for (const m of msgRows) {
          msgCountMap[m.record_id] = (msgCountMap[m.record_id] || 0) + 1
        }
      }

      const flat = rows.map(r => ({
        ...r,
        // Supplier now comes from the Alternate Barcode snapshot (supl_id /
        // supplier_code). Old free-text supplier kept as a fallback for rows
        // created before Phase 3.
        supplier_name:  r.supl_id || r.supplier_name_text || null,
        message_count:  msgCountMap[r.id] || 0,
        // Backoffice Comments — strip from the payload itself for a store
        // login, not just from what the UI chooses to render. select: '...'
        // above still asks Postgres for it (removing it there would need two
        // parallel queries for no real benefit at this row count), so this is
        // the actual enforcement point on the read side.
        ...(isBO ? {} : { review_notes: undefined })
      }))
      return json({
        records:  flat,
        total,
        limit,
        offset,
        // Base "Load more" on page fullness, not the (now estimated) total, so
        // pagination is always correct even when total is approximate.
        has_more: flat.length === limit
      })
    }

    // POST /task-records/duplicate-keys — which of these barcodes appear more
    // than once under the SAME task type, within the same filter the grid is
    // showing.
    //
    // Deliberately its own endpoint rather than a field on GET /task-records.
    // That list is served by PostgREST, which cannot express GROUP BY/HAVING,
    // and the Excel path is a CPU-tuned RPC that has already tripped the Worker
    // budget once. Here the aggregate is isolated: if it is slow or fails, the
    // grid still renders and the rows simply are not highlighted.
    //
    // POST, not GET, because the body carries one barcode per row on screen --
    // up to 1,000 of them, which is past what belongs in a URL.
    //
    // ACROSS ALL STORES, by the owner's decision, so store scope is deliberately
    // NOT applied to the count. A store therefore sees a row highlighted whose
    // twin is in another store and not visible to them -- that is what "across
    // all stores" means here. The caller only ever learns about barcodes it
    // already supplied from its own visible rows, so nothing is enumerable.
    if (path === '/task-records/duplicate-keys' && method === 'POST') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const b = await request.json().catch(() => ({}))
      // Refuse a body that is not an object, loudly. A double-JSON-encoded body
      // parses to a STRING, every field then reads as undefined, and this
      // endpoint would answer {keys:[]} with a 200 -- a wrong answer that looks
      // exactly like a correct one, so the rows just never highlight and nothing
      // anywhere reports a problem. That is precisely how the client's own
      // JSON.stringify bug got as far as production.
      if (!b || typeof b !== 'object' || Array.isArray(b)) {
        return err('Body must be a JSON object', 400)
      }

      const arr = (v) => {
        const a = Array.isArray(v) ? v : String(v || '').split(',')
        const out = [...new Set(a.map(x => String(x).trim()).filter(x => x && x !== 'all'))]
        return out.length ? out : null
      }
      // Only ever asked about the barcodes actually on screen. Without this the
      // reply for "Department Check, 30 days" is 19,197 keys (~290 KB) every
      // time; with it, ~49. The COUNT still runs over the whole filtered set, so
      // a row whose twin is on an unloaded page is still flagged.
      const barcodes = arr(b.barcodes)
      if (!barcodes) return json({ keys: [], counts: {} })
      if (barcodes.length > 1000) return err('Too many barcodes in one request', 400)

      const iso = (v) => { if (!v) return null; const d = new Date(v); return isNaN(d) ? null : d.toISOString() }

      let keys = []
      try {
        // Parameters mirror GET /task-records above. If a filter is added there
        // it must be added here too, or the highlight stops matching the rows.
        const rows = await db.rpc('task_record_duplicate_keys', {
          p_store_ids:       null,                    // see "ACROSS ALL STORES" above
          p_task_types:      arr(b.task_type),
          p_statuses:        arr(b.status),
          p_include_cleared: b.includeCleared === '1' || b.includeCleared === true,
          p_item_status:     arr(b.item_status),
          p_barcode_status:  arr(b.barcode_status),
          p_from:            iso(b.from),
          p_to:              iso(b.to),
          p_limit:           20000,
          p_barcodes:        barcodes,
          p_pricing_states:  arr(b.pricing_state),
        })
        // {key: count}, not just a list. "Duplicate x16" tells the reader
        // something "Duplicate" does not, and the count is already computed by
        // the HAVING, so it is free.
        keys = (rows || [])
          .map(r => (typeof r === 'string' ? { k: r, n: 2 } : r))
          .filter(r => r && r.k)
      } catch (e) {
        // Highlighting is an aid, not the report. A failure here must never take
        // the grid down with it.
        return json({ keys: [], counts: {}, error: String(e?.message || e).slice(0, 200) })
      }
      // `keys` stays for any caller that only needs membership; `counts` carries
      // how many records share each key.
      return json({
        keys:   keys.map(r => r.k),
        counts: Object.fromEntries(keys.map(r => [r.k, Number(r.n) || 2])),
      })
    }

    // Bulk review (back office) — mark many records as completed or
    // no_change_needed, with an optional shared review note.
    if (path === '/task-records/bulk-review' && method === 'POST') {
      if (!isBackOffice(session)) return err('Forbidden', 403)
      const { ids, status, review_notes } = await request.json()
      if (!Array.isArray(ids) || !ids.length)        return err('ids required', 400)
      if (!['completed', 'no_change_needed'].includes(status))
                                                     return err('Invalid status', 400)
      // PostgREST allows only safe-looking UUIDs in filter values.
      const safeIds = ids.filter(i => /^[a-f0-9-]{36}$/.test(i))
      if (!safeIds.length) return err('No valid ids', 400)

      const now     = new Date().toISOString()
      const updates = { status, reviewed_at: now, updated_at: now }
      if (status === 'completed') updates.completed_at = now
      if (review_notes !== undefined) updates.review_notes = review_notes || null

      // Capture pre-update statuses so the audit ledger gets accurate
      // from_status values per record.
      const pre = await db.select('task_records', {
        select: 'id,status',
        id: `in.(${safeIds.join(',')})`
      })
      const preMap = Object.fromEntries(pre.map(r => [r.id, r.status]))

      const updated = await db.update('task_records', { id: `in.(${safeIds.join(',')})` }, updates)

      await writeTaskEvents(db, updated
        .filter(r => preMap[r.id] !== status)
        .map(r => taskEventRow({
          record_id:   r.id,
          from_status: preMap[r.id] || null,
          to_status:   status,
          session,
          note:        review_notes || null
        })))
      return json({ updated: updated.length })
    }

    // Bulk clear (store users) — mark many pending store-task records as cleared.
    // Store users may only clear their own records, and only the task types the
    // store owns on the floor: J/K/M/H. H (Stock Count) was added with J/K/M —
    // it is the store's own record, not a query awaiting an HO answer.
    // Back office can bulk-clear any records (no task_type restriction).
    if (path === '/task-records/bulk-clear' && method === 'POST') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled', 403)
      const { ids } = await request.json()
      if (!Array.isArray(ids) || !ids.length) return err('ids required', 400)
      const safeIds = ids.filter(i => /^[a-f0-9-]{36}$/.test(i))
      if (!safeIds.length) return err('No valid ids', 400)

      const scope = await scopedStoreIds(db, session)
      const now = new Date().toISOString()

      const filter = { id: `in.(${safeIds.join(',')})` }
      if (scope !== null) {
        if (!scope.length) return json({ cleared: 0 })
        filter['store_id'] = `in.(${scope.join(',')})`
        // Store users (and area managers) may clear the same records they can
        // clear individually: J/K/M still pending, plus anything HO has already
        // reviewed (completed / no_change_needed). M (Routine Expiry Sweep) is
        // included because a sweep writes one record per product and raises no
        // query for HO — keep this in step with STORE_CLEARABLE in
        // client/src/lib/taskTypes.js. Clearing only archives the row; the
        // permanent-delete filters below stay J/K-only on purpose.
        // Archive now has to cover everywhere Clear OR Delete used to appear,
        // because Delete has become admin-only. Clear allowed J/K/M/H still
        // pending plus anything HO had reviewed; Delete additionally allowed a
        // store's own store_completed records. Without that last clause a store
        // would be left with a record it can neither tidy away nor delete.
        // Keep in step with STORE_ARCHIVABLE in client/src/lib/taskTypes.js.
        if (!isBO) {
          filter['or'] = '(and(task_type.in.(J,K,M,H),status.eq.pending),status.in.(completed,no_change_needed,store_completed))'
        }
      }

      // Capture pre-update statuses for audit trail.
      const pre = await db.select('task_records', { select: 'id,status', id: `in.(${safeIds.join(',')})` })
      const preMap = Object.fromEntries(pre.map(r => [r.id, r.status]))

      const updated = await db.update('task_records', filter, { status: 'cleared', cleared_at: now, updated_at: now })

      await writeTaskEvents(db, updated
        .filter(r => preMap[r.id] !== 'cleared')
        .map(r => taskEventRow({
          record_id: r.id, from_status: preMap[r.id] || null, to_status: 'cleared', session, note: null
        })))
      return json({ cleared: updated.length })
    }

    // GET /task-records/:id/events -- immutable history for one record.
    const recEventsMatch = path.match(/^\/task-records\/([a-f0-9-]+)\/events$/)
    if (recEventsMatch && method === 'GET') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const recId = recEventsMatch[1]
      // Scope: a non-BO user can only read events for records in their own stores.
      const scope = await scopedStoreIds(db, session)
      if (scope !== null) {
        const [own] = await db.select('task_records', {
          select: 'store_id', id: `eq.${recId}`, limit: '1'
        })
        if (!own || !scope.includes(own.store_id)) return err('Record not found or not allowed', 404)
      }
      const rows = await db.select('task_record_events', {
        select: 'id,record_id,event_type,field,old_value,new_value,from_status,to_status,by_user_id,by_user_name,at,note',
        record_id: `eq.${recId}`,
        order: 'at.asc'
      })
      return json(rows)
    }

    // POST /task-records/:id/reverse-status — undo the record's current
    // status back to 'pending' (e.g. "Completed by HO" -> Pending, or
    // "Cleared" -> Pending). Who may do it:
    //   - admin (strictly the `admin` role, not the wider ADMIN_ROLES/
    //     buying_manager+buying_head set) -- any record, unconditionally.
    //   - everyone else (store roles, area_manager, support_admin,
    //     buying_manager, buying_head) -- ONLY if they personally are the
    //     one who set the record's CURRENT status, checked against
    //     task_record_events (the most recent row whose to_status matches).
    //     Store scope still applies on top, same as every other record
    //     action -- this is an extra restriction, not a replacement for it.
    const recReverseMatch = path.match(/^\/task-records\/([a-f0-9-]+)\/reverse-status$/)
    if (recReverseMatch && method === 'POST') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const id = recReverseMatch[1]
      const filter = { id: `eq.${id}` }
      const scope = await scopedStoreIds(db, session)
      if (scope !== null) {
        if (!scope.length) return err('Record not found or not allowed', 404)
        filter['store_id'] = `in.(${scope.join(',')})`
      }
      const [rec] = await db.select('task_records', { select: 'id,status', ...filter, limit: '1' })
      if (!rec) return err('Record not found or not allowed', 404)
      if (rec.status === 'pending') return err('This record is already Pending', 400)

      if (!isOnlyAdmin(session)) {
        // event_type=eq.status is LOAD-BEARING, not tidiness. This picks "the
        // last event whose to_status equals the record's current status" to
        // decide who may reverse it. Now that the ledger also carries pricing,
        // note and message events, a non-status row matching here would hand the
        // reverse right to whoever priced the record instead of the reviewer who
        // set its status. Narrowed BEFORE any new writer existed, deliberately.
        const [lastEvent] = await db.select('task_record_events', {
          select:     'by_user_id',
          record_id:  `eq.${id}`,
          event_type: 'eq.status',
          to_status:  `eq.${rec.status}`,
          order:      'at.desc',
          limit:      '1'
        })
        if (!session.user_id || !lastEvent || lastEvent.by_user_id !== session.user_id) {
          return err('You can only reverse a status change you made yourself', 403)
        }
      }

      const updated = await db.update('task_records', filter, {
        status:              'pending',
        reviewed_at:         null,
        completed_at:        null,
        store_completed_at:  null,
        cleared_at:          null,
        // A store_completed record also carries marked_for_deletion=true
        // (set by the "Store confirm" action -- TaskRecordList.jsx), which
        // hides it from every task-list view regardless of status
        // (GET /task-records: params.marked_for_deletion = 'neq.true').
        // Without resetting it here, a reversed record would say Pending
        // but stay invisible everywhere.
        marked_for_deletion: false,
        updated_at:          new Date().toISOString()
      })
      if (!updated.length) return err('Record not found or not allowed', 404)
      await writeTaskEvent(db, {
        record_id:   id,
        from_status: rec.status,
        to_status:   'pending',
        session,
        note:        'Reversed'
      })
      return json(updated[0] ?? updated)
    }

    // ── Per-record message threads ─────────────────────────────────────────
    // Both store and back-office users can read/write threads. Unread flags
    // are separate per side so each side knows what they haven't seen yet.

    // GET /task-messages/unread-count — number of records that have at least
    // one message the current user hasn't read yet. Used for nav badge.
    if (path === '/task-messages/unread-count' && method === 'GET') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const scope = await scopedStoreIds(db, session)
      // Coarse prefilter: any side still unread. The per-audience side flag +
      // visibility check happens in JS (volumes are tiny).
      const rows = await db.select('task_record_messages', {
        select: 'record_id,audience,author_id,recipient_id,is_read_by_store,is_read_by_bo,is_read_by_am',
        or:     '(is_read_by_store.eq.false,is_read_by_bo.eq.false,is_read_by_am.eq.false)'
      })
      const unread = rows.filter(m => {
        if (!msgVisibleTo(session, m)) return false
        const side = msgSide(session, m.audience || 'all')
        return m[`is_read_by_${side}`] === false
      })
      if (!unread.length) return json({ count: 0 })
      // 'all' rows are still store-scoped; restricted rows are role-scoped only.
      const openRecIds = [...new Set(unread.filter(m => (m.audience || 'all') === 'all').map(m => m.record_id))]
      const hitRecIds  = new Set(unread.filter(m => (m.audience || 'all') !== 'all').map(m => m.record_id))
      if (scope !== null) {
        if (openRecIds.length) {
          const recs = await db.select('task_records', {
            select:   'id',
            id:       `in.(${openRecIds.join(',')})`,
            store_id: `in.(${scope.join(',')})`
          })
          for (const r of recs) hitRecIds.add(r.id)
        }
      } else {
        for (const id of openRecIds) hitRecIds.add(id)
      }
      return json({ count: hitRecIds.size })
    }

    // GET /task-messages/threads — all active (not-dismissed) message threads for
    // the current user, newest first. Powers the header message dropdown.
    // Threads only disappear when explicitly dismissed via the Clear button.
    if (path === '/task-messages/threads' && method === 'GET') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const scope = await scopedStoreIds(db, session)

      // Coarse prefilter: still active on some side. The per-audience side +
      // visibility check is applied in JS below.
      const rawMsgs = await db.select('task_record_messages', {
        select: 'record_id,body,priority,created_at,audience,author_id,recipient_id,is_read_by_store,is_read_by_bo,is_read_by_am,is_dismissed_by_store,is_dismissed_by_bo,is_dismissed_by_am',
        or:     '(is_dismissed_by_store.eq.false,is_dismissed_by_bo.eq.false,is_dismissed_by_am.eq.false)',
        order:  'created_at.desc'
      })
      // Visible to me AND not dismissed for my side (per the row's audience).
      const mine = rawMsgs.filter(m => {
        if (!msgVisibleTo(session, m)) return false
        const side = msgSide(session, m.audience || 'all')
        return m[`is_dismissed_by_${side}`] === false
      })
      if (!mine.length) return json({ threads: [], unread_total: 0 })

      const restrictSet = new Set(mine.filter(m => (m.audience || 'all') !== 'all').map(m => m.record_id))
      const wantIds     = [...new Set(mine.map(m => m.record_id))]
      const records = await db.select('task_records', {
        select: 'id,task_type,store_id,product_code,product_barcode,item_name,description,product_name_label',
        id:     `in.(${wantIds.join(',')})`
      })
      // 'all' threads still need store scope; restricted threads are role-scoped.
      let allowed = records
      if (scope !== null) {
        const inScope = new Set(scope)
        allowed = records.filter(r => restrictSet.has(r.id) || inScope.has(r.store_id))
      }
      if (!allowed.length) return json({ threads: [], unread_total: 0 })
      const recById    = Object.fromEntries(allowed.map(r => [r.id, r]))
      const allowedIds = new Set(allowed.map(r => r.id))

      const acc = {}
      for (const m of mine) {
        if (!allowedIds.has(m.record_id)) continue
        const side = msgSide(session, m.audience || 'all')
        const t = acc[m.record_id] || (acc[m.record_id] = { record_id: m.record_id, unread: 0, preview: '', latest_at: m.created_at, has_high_priority: false })
        if (m[`is_read_by_${side}`] === false) t.unread++
        if (m.priority === 'high') t.has_high_priority = true
        if (!t.preview) { t.preview = String(m.body || '').replace(/\s+/g, ' ').trim().slice(0, 90); t.latest_at = m.created_at }
      }
      const threads = Object.keys(acc)
        .map(id => {
          const r = recById[id], t = acc[id]
          if (!r || !t) return null
          return {
            record_id:        id,
            store_id:         r.store_id,
            task_type:        r.task_type,
            label:            r.item_name || r.description || r.product_name_label || r.product_code || r.product_barcode || 'Record',
            preview:          t.preview,
            unread:           t.unread,
            latest_at:        t.latest_at,
            has_high_priority: t.has_high_priority
          }
        })
        .filter(Boolean)
        .sort((a, b) => String(b.latest_at || '').localeCompare(String(a.latest_at || '')))
      const unread_total = threads.reduce((n, t) => n + t.unread, 0)
      return json({ threads, unread_total })
    }

    // GET /task-messages/awaiting-reply — every unresolved thread (whole
    // scope, not just non-dismissed ones — dismiss only hides a thread from
    // one side's own dropdown, it says nothing about whether the other side
    // still owes a reply), each tagged with whose turn it is. Powers the
    // Awaiting Reply queue for both HQ and store views.
    if (path === '/task-messages/awaiting-reply' && method === 'GET') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const scope = await scopedStoreIds(db, session)
      if (scope !== null && !scope.length) return json({ threads: [] })
      const threads = await db.rpc('awaiting_reply_threads', { p_store_ids: scope })
      return json({ threads: threads || [] })
    }

    // GET /message-recipients — HQ people a back-office user can name as the
    // "To:" of a restricted message. Names + roles of colleagues only; any
    // back-office login may read it (area managers included, for both-direction
    // messaging). Grouped client-side by role → audience.
    if (path === '/message-recipients' && method === 'GET') {
      if (!isBackOffice(session)) return err('Forbidden', 403)
      const rows = await db.select('users', {
        select:    'id,display_name,role',
        role:      `in.(${BO_ROLES.join(',')})`,
        is_active: 'eq.true',
        order:     'display_name.asc'
      })
      return json(rows)
    }

    // POST /task-messages/threads/:recordId/dismiss — marks all messages in a
    // thread as dismissed (and read) for the current user's side, removing it
    // from the dropdown. New messages in the same thread will un-dismiss it.
    // Helper: return the store_id of a record if the session can reach it by
    // store scope, else null. Restricted-audience messages are role-scoped and
    // may sit on records outside that scope.
    async function recordInStoreScope(recId) {
      const scope = await scopedStoreIds(db, session)
      if (scope === null) return true
      const [own] = await db.select('task_records', { select: 'store_id', id: `eq.${recId}`, limit: '1' })
      return !!(own && scope.includes(own.store_id))
    }
    // Helper: split a record's message rows into per-side id buckets for the
    // rows the session can actually see (store scope for 'all', role for
    // restricted). Used by mark-read and dismiss.
    async function visibleMsgIdsBySide(recId, inStoreScope) {
      const rows = await db.select('task_record_messages', {
        select:    'id,audience,author_id,recipient_id',
        record_id: `eq.${recId}`
      })
      const bySide = { store: [], bo: [], am: [] }
      for (const m of rows) {
        const aud = m.audience || 'all'
        const canSee = aud === 'all' ? inStoreScope : msgVisibleTo(session, m)
        if (canSee) bySide[msgSide(session, aud)].push(m.id)
      }
      return bySide
    }

    const threadDismissMatch = path.match(/^\/task-messages\/threads\/([a-f0-9-]+)\/dismiss$/)
    if (threadDismissMatch && method === 'POST') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const recId = threadDismissMatch[1]
      const inStoreScope = await recordInStoreScope(recId)
      const bySide = await visibleMsgIdsBySide(recId, inStoreScope)
      for (const side of ['store', 'bo', 'am']) {
        if (bySide[side].length) {
          await db.update('task_record_messages',
            { id: `in.(${bySide[side].join(',')})` },
            { [`is_dismissed_by_${side}`]: true, [`is_read_by_${side}`]: true })
        }
      }
      return json({ ok: true })
    }

    const recMsgMarkReadMatch = path.match(/^\/task-records\/([a-f0-9-]+)\/messages\/mark-read$/)
    if (recMsgMarkReadMatch && method === 'POST') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const recId = recMsgMarkReadMatch[1]
      const inStoreScope = await recordInStoreScope(recId)
      const bySide = await visibleMsgIdsBySide(recId, inStoreScope)
      for (const side of ['store', 'bo', 'am']) {
        if (bySide[side].length) {
          await db.update('task_record_messages',
            { id: `in.(${bySide[side].join(',')})`, [`is_read_by_${side}`]: 'eq.false' },
            { [`is_read_by_${side}`]: true })
        }
      }
      return json({ ok: true })
    }

    // POST /task-records/:id/messages/resolve  body: { resolved?: boolean }
    // Either side can mark a thread resolved once no further reply is
    // needed — this is what actually removes it from the Awaiting Reply
    // queue (dismiss only hides it from one side's own dropdown). Posting a
    // new message on an already-resolved thread reopens it automatically
    // (see the message POST handler below), so this is mainly for "we're
    // done here" without one more back-and-forth message.
    const recMsgResolveMatch = path.match(/^\/task-records\/([a-f0-9-]+)\/messages\/resolve$/)
    if (recMsgResolveMatch && method === 'POST') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const recId = recMsgResolveMatch[1]
      const scope = await scopedStoreIds(db, session)
      if (scope !== null) {
        const [own] = await db.select('task_records', { select: 'store_id', id: `eq.${recId}`, limit: '1' })
        if (!own || !scope.includes(own.store_id)) return err('Record not found or not allowed', 404)
      }
      const body    = await request.json().catch(() => ({}))
      const resolve = body.resolved !== false // default true
      const who     = session.display_name || session.username || 'Unknown'
      await db.update('task_records', { id: `eq.${recId}` }, resolve
        ? { messages_resolved_at: new Date().toISOString(), messages_resolved_by_name: who }
        : { messages_resolved_at: null, messages_resolved_by_name: null })
      await writeActivityEvent(db, {
        record_id: recId, event_type: 'message_resolved', session,
        field: 'messages_resolved_at', new_value: resolve ? 'resolved' : 'reopened',
        note: resolve ? 'Message thread resolved' : 'Message thread reopened'
      })
      return json({ ok: true, resolved: resolve })
    }

    // POST /task-records/:id/assign   body: { user_id }
    // Hands a record to a colleague — any back-office role to any other, same
    // flat "back office" grouping /message-recipients already uses (this is a
    // "look at this" between colleagues, not a role hierarchy). The assignee
    // sees it pinned to the top of their grid via GET /task-records?assignedTo=me.
    const recAssignMatch = path.match(/^\/task-records\/([a-f0-9-]+)\/assign$/)
    if (recAssignMatch && method === 'POST') {
      if (!isBackOffice(session)) return err('Forbidden', 403)
      const recId = recAssignMatch[1]
      const scope = await scopedStoreIds(db, session)
      if (scope !== null) {
        const [own] = await db.select('task_records', { select: 'store_id', id: `eq.${recId}`, limit: '1' })
        if (!own || !scope.includes(own.store_id)) return err('Record not found or not allowed', 404)
      }
      const body   = await request.json().catch(() => ({}))
      const userId = body.user_id
      if (!userId) return err('user_id required', 400)
      const [target] = await db.select('users', {
        select: 'id,display_name,role', id: `eq.${userId}`, is_active: 'eq.true', limit: '1'
      })
      if (!target || !BO_ROLES.includes(target.role)) return err('Unknown or non-back-office user', 400)

      const now = new Date().toISOString()
      const by  = session.display_name || session.username || 'Unknown'
      await db.update('task_records', { id: `eq.${recId}` }, {
        assigned_to:      target.id,
        assigned_to_name: target.display_name,
        assigned_by:      session.user_id,
        assigned_by_name: by,
        assigned_at:      now
      })
      await writeActivityEvent(db, {
        record_id: recId, event_type: 'assigned', session,
        field: 'assigned_to', new_value: target.display_name,
        note: `Assigned to ${target.display_name}`
      })
      return json({ ok: true, assigned_to: target.id, assigned_to_name: target.display_name, assigned_by_name: by, assigned_at: now })
    }

    // POST /task-records/:id/unassign
    const recUnassignMatch = path.match(/^\/task-records\/([a-f0-9-]+)\/unassign$/)
    if (recUnassignMatch && method === 'POST') {
      if (!isBackOffice(session)) return err('Forbidden', 403)
      const recId = recUnassignMatch[1]
      const scope = await scopedStoreIds(db, session)
      const [own] = await db.select('task_records', {
        select: 'store_id,assigned_to_name', id: `eq.${recId}`, limit: '1'
      })
      if (!own) return err('Record not found', 404)
      if (scope !== null && !scope.includes(own.store_id)) return err('Record not found or not allowed', 404)

      await db.update('task_records', { id: `eq.${recId}` }, {
        assigned_to: null, assigned_to_name: null, assigned_by: null, assigned_by_name: null, assigned_at: null
      })
      await writeActivityEvent(db, {
        record_id: recId, event_type: 'assigned',
        session, field: 'assigned_to', old_value: own.assigned_to_name, new_value: null,
        note: 'Unassigned'
      })
      return json({ ok: true })
    }

    const recMsgMatch = path.match(/^\/task-records\/([a-f0-9-]+)\/messages$/)
    if (recMsgMatch && method === 'GET') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const recId = recMsgMatch[1]
      const inStoreScope = await recordInStoreScope(recId)
      const msgs = await db.select('task_record_messages', {
        select:    'id,record_id,author_id,author_name,author_role,body,priority,msg_type,photo_urls,audience,recipient_id,recipient_name,is_read_by_store,is_read_by_bo,is_read_by_am,created_at',
        record_id: `eq.${recId}`,
        order:     'created_at.asc'
      })
      // 'all' messages need store access to the record; restricted messages are
      // visible by role / author / named recipient regardless of store scope.
      const visible = msgs.filter(m => (m.audience || 'all') === 'all' ? inStoreScope : msgVisibleTo(session, m))
      // Don't leak a record's existence to someone with no access to it at all.
      if (!visible.length && !inStoreScope) return err('Record not found or not allowed', 404)
      return json(visible)
    }

    if (recMsgMatch && method === 'POST') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const recId = recMsgMatch[1]
      const inStoreScope = await recordInStoreScope(recId)
      const body = await request.json()

      const audience = MSG_AUDIENCES.includes(body.audience) ? body.audience : 'all'
      if (!canPostAudience(session, audience)) return err('Not allowed to post to that audience', 403)
      // 'all' messages require store access to the record. Restricted messages
      // are internal HQ notes, role-scoped, and can be added on any record a
      // back-office user reached (reports / awaiting-reply / dropdown).
      if (audience === 'all' && !inStoreScope) return err('Record not found or not allowed', 404)

      // recipient is a display + visibility hint; it must belong to the chosen
      // audience's role group or it's dropped.
      let recipientId = null, recipientName = null
      if (audience !== 'all' && body.recipient_id) {
        const [rcpt] = await db.select('users', { select: 'id,display_name,role', id: `eq.${body.recipient_id}`, limit: '1' })
        const grp = audienceGroupRoles(audience) || []
        if (rcpt && grp.includes(rcpt.role)) { recipientId = rcpt.id; recipientName = rcpt.display_name || null }
      }

      const hasText   = body.body && String(body.body).trim()
      // Only keep valid public URLs from our own task-photos bucket, cap at 3.
      const photoBase = `${env.SUPABASE_URL}/storage/v1/object/public/task-photos/messages/`
      const photoUrls = (Array.isArray(body.photo_urls) ? body.photo_urls : [])
        .filter(u => typeof u === 'string' && u.startsWith(photoBase))
        .slice(0, 3)
      if (!hasText && !photoUrls.length) return err('Message body or a photo required', 400)
      const VALID_PRIORITY = ['high', 'normal']
      const VALID_TYPE     = ['information', 'query', 'action']

      // Per-side read/dismiss seed:
      //  - 'all': unchanged — author's side read+dismissed, other side unread+active.
      //  - restricted: the store side is force-hidden (read+dismissed); the target
      //    group's side (bo for 'backoffice', am for 'area_managers') starts
      //    UNREAD+active for the WHOLE group incl. the author, so the "you've got
      //    a message" badge fires for everyone in the group. Trade-off of the
      //    shared-per-side read model — the author's own badge also counts it
      //    until they next open the thread. Acceptable for low-volume internal
      //    notes; a per-user read table is the real fix (out of scope).
      const authorSide = msgSide(session, audience)
      const seed = {
        is_read_by_store:      audience !== 'all'          ? true  : (authorSide === 'store'),
        is_dismissed_by_store: audience !== 'all'          ? true  : (authorSide === 'store'),
        is_read_by_bo:         audience === 'backoffice'   ? false : (audience === 'all' ? authorSide === 'bo' : true),
        is_dismissed_by_bo:    audience === 'backoffice'   ? false : (audience === 'all' ? authorSide === 'bo' : true),
        is_read_by_am:         audience === 'area_managers'? false : true,
        is_dismissed_by_am:    audience === 'area_managers'? false : true,
      }

      const inserted = await db.insert('task_record_messages', {
        record_id:   recId,
        author_id:   session.user_id || null,
        author_name: session.display_name || session.username || 'Unknown',
        author_role: session.role || 'unknown',
        body:        hasText ? String(body.body).trim() : '',
        photo_urls:  photoUrls,
        priority:    VALID_PRIORITY.includes(body.priority) ? body.priority : 'normal',
        msg_type:    VALID_TYPE.includes(body.msg_type) ? body.msg_type : 'query',
        audience,
        recipient_id:   recipientId,
        recipient_name: recipientName,
        ...seed
      })
      // A reply on a resolved thread means it wasn't actually done — reopen
      // it. Filtered on messages_resolved_at already being set so this is a
      // no-op write on the (usual) still-open case. Restricted internal notes
      // don't touch the record's HO↔store resolved state.
      if (audience === 'all') {
        await db.update('task_records',
          { id: `eq.${recId}`, messages_resolved_at: 'not.is.null' },
          { messages_resolved_at: null, messages_resolved_by_name: null }
        ).catch(() => {})
      }
      // The message BODY is deliberately not copied into the event. The thread
      // is already readable on the record, restricted audiences exist
      // (backoffice / area_managers), and the history panel has no audience
      // filter -- copying the text would leak a restricted note to everyone who
      // can see the record. The event records only that a message happened.
      await writeActivityEvent(db, {
        record_id: recId, event_type: 'message', session,
        field: 'audience', new_value: audience,
        note: audience === 'all' ? 'Message posted' : `Internal note posted (${audience})`
      })
      return json(inserted[0] ?? inserted, 201)
    }

    // DELETE /task-records/:recordId/messages/:messageId — permanently
    // remove one message. Admin only (the strict role) — a moderation/
    // cleanup action, not something an author gets for their own messages;
    // there is no dismiss-vs-delete nuance here, the row is gone. Scope is
    // moot: isOnlyAdmin already implies scopedStoreIds() returns null
    // (unrestricted), so no store_id filter is needed beyond confirming the
    // message actually belongs to the record named in the URL.
    const msgDeleteMatch = path.match(/^\/task-records\/([a-f0-9-]+)\/messages\/([a-f0-9-]+)$/)
    if (msgDeleteMatch && method === 'DELETE') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      if (!isOnlyAdmin(session)) return err('Only an admin can delete a message', 403)
      const [recId, msgId] = [msgDeleteMatch[1], msgDeleteMatch[2]]
      const [msg] = await db.select('task_record_messages', {
        select: 'id,photo_urls', id: `eq.${msgId}`, record_id: `eq.${recId}`, limit: '1'
      })
      if (!msg) return err('Message not found', 404)
      const removed = await db.remove('task_record_messages', { id: `eq.${msgId}` })
      if (!removed.length) return err('Message not found', 404)
      // Best-effort photo cleanup — never fail the delete just because a
      // photo file is already gone (same pattern as the record hard-delete).
      const storageBase = `${env.SUPABASE_URL}/storage/v1/object/public/task-photos/`
      const urls = Array.isArray(msg.photo_urls) ? msg.photo_urls : []
      for (const u of urls) {
        if (typeof u !== 'string' || !u.startsWith(storageBase)) continue
        await fetch(`${env.SUPABASE_URL}/storage/v1/object/task-photos/${u.slice(storageBase.length)}`, {
          method:  'DELETE',
          headers: { 'apikey': env.SUPABASE_ANON_KEY, ...sbBearer(env.SUPABASE_ANON_KEY) }
        }).catch(() => {})
      }
      return json({ ok: true })
    }

    if (path === '/task-records' && method === 'POST') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const body = await request.json()
      if (!body.task_type) return err('task_type required', 400)

      // M11: validate task_type against the task_types table.
      const validTypes = await db.select('task_types', { select: 'code' })
      const validCodes = new Set(validTypes.map(t => t.code))
      if (!validCodes.has(body.task_type)) return err(`Unknown task_type: ${body.task_type}`, 400)

      // M13: details must be a plain object if provided.
      if (body.details !== undefined && body.details !== null &&
          (typeof body.details !== 'object' || Array.isArray(body.details))) {
        return err('details must be a JSON object', 400)
      }

      // PO to Order (O): a Department Check scan plus the number of cases to
      // order. Whole cases only -- no decimals, no zero.
      if (body.task_type === 'O') {
        const q = Number(body.quantity)
        if (!Number.isInteger(q) || q < 1 || q > 99999) {
          return err('Cases to order must be a whole number from 1 to 99999', 400)
        }
        body.quantity = q
      }

      const now = new Date().toISOString()

      // Department Check safety net: the client already resolves item_group
      // via /scan/lookup before saving (DeptScan.jsx), but that lookup is
      // bounded to 10s and shop wifi can time out on it independently of
      // whether the save itself then succeeds -- baking in a null department
      // permanently even though the product's real department was already
      // correct and resolvable at that moment. Confirmed via a live audit
      // (2026-09-28): records with a plain, direct alt_barcodes.barcode_no
      // match and a valid prices.item_group already in place still arrived
      // here with item_group null. The server's own Supabase connection
      // doesn't share that failure mode, so it re-resolves here whenever the
      // client didn't manage to -- this only runs for the minority of Task J
      // saves that need it.
      let details = body.details || {}
      // Skipped for resolve_barcode saves (Department Scan): the enrichment
      // block below re-resolves item_group in full via resolveScan(), so running
      // this net too would repeat the same Supabase lookup. It still covers the
      // manual TaskJForm, whose own client lookup can time out.
      if (body.task_type === 'J' && body.resolve_barcode !== true &&
          (!details.item_group || !String(details.item_group).trim())) {
        const code = String(body.barcode_no || body.product_code || '').trim()
        if (code) {
          const selectAlt = (col) => db.select('alt_barcodes', {
            select: 'ean_barcode',
            [col]: `eq.${code}`,
            order: 'barcode_status.asc,item_status.asc',
            limit: '1'
          })
          let [alt] = await selectAlt('barcode_no')
          if (!alt) [alt] = await selectAlt('ean_barcode')
          if (alt?.ean_barcode) {
            const [p] = await db.select('prices', {
              select: 'item_group',
              ean_barcode: `eq.${String(alt.ean_barcode).trim()}`,
              limit: '1'
            })
            if (p?.item_group) details = { ...details, item_group: String(p.item_group).trim() }
          }
        }
      }

      // Determine which store this record belongs to.
      // - Admin / all_stores users: take body.store_id verbatim (or null).
      // - Single-store users: snap to their one store.
      // - Multi-store users: body.store_id required, must be in scope.
      const scope = await scopedStoreIds(db, session)
      let store_id
      if (scope === null) {
        store_id = body.store_id || null
      } else if (scope.length === 1) {
        store_id = scope[0]
      } else if (scope.length === 0) {
        return err('No stores assigned to this account', 403)
      } else {
        if (!body.store_id) return err('store_id required — pick one of your stores', 400)
        if (!scope.includes(body.store_id)) return err('store_id is not in your scope', 403)
        store_id = body.store_id
      }

      // Server-side barcode enrichment, opt-in via body.resolve_barcode.
      //
      // Without it a scan is TWO Worker requests: the client calls /scan/lookup,
      // waits for the answer to cross shop wifi, then calls this endpoint with
      // the resolved fields in the body. With it, the client sends only the raw
      // scanned code in product_code and the Worker does the lookup here, inline
      // with the insert -- one request instead of two. On the free plan's
      // 100k/day ceiling that halves the dominant load (Department Check is
      // ~99% of it, and each scan was costing two requests).
      //
      // This replicates altFields() + DeptScan's mapping EXACTLY so a record
      // saved this way is byte-for-byte what the two-call path produced:
      //   - product_code keeps the RAW scan (set from body below), even when a
      //     UPC-A check digit was recovered -- that is what makes a mis-set gun
      //     detectable later.
      //   - barcode_no gets the CORRECTED code on a UPC-A recovery, otherwise
      //     the scanned value as-is (incl. the ean_barcode-keyed fallback).
      //   - a miss (not in the master) still saves, with barcode_no = the raw
      //     scan and no item/department -- identical to a null /scan/lookup.
      // Only the Department Scan page (DeptScan.jsx, task_type J) sets this flag
      // today -- it is the high-volume scan loop. Every other task form (A-M,
      // including the manual TaskJForm/TaskKForm/TaskHForm) still does its own
      // /scan/lookup and sends the resolved fields in the body, so this block is
      // skipped and their behaviour is untouched. `lookup` is returned to the
      // caller for display (below).
      let lookup = null
      let enrich = null
      if (body.resolve_barcode === true) {
        // Resolve (and store as barcode_no) the NORMALIZED code: resolve_code
        // when the client sent one -- a reduced "RB1" sticker strips its prefix
        // there while product_code keeps the raw sticker scan -- otherwise the
        // raw product_code, which is the same value for an ordinary scan.
        const scanned = String(body.resolve_code || body.product_code || '').trim()
        lookup = scanned ? await resolveScan(db, scanned) : null
        const recovered = lookup?.recovered_from && lookup.barcode_no ? lookup.barcode_no : null
        // Not a product as scanned: try it without a reduced-sticker prefix or
        // text typed in front of it. Uses the RAW scan, since the client's own
        // "RB1" strip is wrong for two-digit tiers (RB12166871 is RB12 + 166871).
        let normalized = null
        if (!lookup) {
          const p = await resolvePrefixedScan(db, body.product_code)
          if (p) {
            lookup = p.lookup
            normalized = p.code
            if (/^RB[0-9]/i.test(String(body.product_code).trim())) {
              details = { ...details, reduced_barcode: String(body.product_code).trim() }
            }
          }
        }
        enrich = {
          barcode_no:      recovered || normalized || scanned || null,
          product_barcode: lookup?.ean_barcode   || null,
          item_name:       lookup?.item_name     || null,
          supl_id:         lookup?.supl_id       || null,
          supplier_code:   lookup?.supplier_code || null,
          item_status:     lookup?.item_status   || null,
          barcode_status:  lookup?.barcode_status || null,
          item_group:      lookup?.price?.item_group ?? null,
        }
      }
      // details: on a resolve_barcode save, overlay the looked-up item_group
      // onto whatever the client sent; otherwise use `details` as computed above
      // (which already carries the Task J safety-net item_group when needed).
      const finalDetails = enrich ? { ...details, item_group: enrich.item_group } : details

      const inserted = await db.insert('task_records', {
        task_type:           body.task_type,
        store_id,
        supplier_id:         body.supplier_id || null,
        supplier_name_text:  body.supplier_name_text || null,
        product_code:        body.product_code || null,
        product_barcode:     enrich ? enrich.product_barcode : (body.product_barcode || null),
        product_name_label:  body.product_name_label || null,
        actual_product_name: body.actual_product_name || null,
        description:         body.description || null,
        uom:                 body.uom || null,
        quantity:            body.quantity ?? null,
        notes:               body.notes || null,
        photo_product_url:   body.photo_product_url || null,
        photo_barcode_url:   body.photo_barcode_url || null,
        details:             finalDetails,
        // Phase 3 — Alternate Barcode snapshot captured at scan time so reports
        // show item/supplier/status without a second lookup.
        barcode_no:          enrich ? enrich.barcode_no     : (body.barcode_no || null),
        item_name:           enrich ? enrich.item_name      : (body.item_name || null),
        supl_id:             enrich ? enrich.supl_id        : (body.supl_id || null),
        supplier_code:       enrich ? enrich.supplier_code  : (body.supplier_code || null),
        item_status:         enrich ? enrich.item_status    : (body.item_status || null),
        barcode_status:      enrich ? enrich.barcode_status : (body.barcode_status || null),
        // Always 'pending' on creation, regardless of anything the client
        // sends — every task form already only ever creates pending records;
        // this just stops a direct API call from creating one pre-completed/
        // pre-cleared (bypassing the STATUS_SETTERS role gate on PATCH
        // entirely, since nothing then needs to *change* the status).
        status:              'pending',
        marked_for_deletion: false,
        // Origin tag: records saved on the test/preview site (test.* or a
        // preview deployment) are marked 'test' so they can be identified and
        // kept out of the real data; live-site records stay null.
        source:              url.hostname === 'homesaversscanner.pages.dev' ? null : 'test',
        created_at:          resolveScanTime(body.scanned_at, now),
        updated_at:          now
      })
      const created = Array.isArray(inserted) ? inserted[0] : inserted
      if (created?.id) {
        await writeTaskEvent(db, {
          record_id:   created.id,
          from_status: null,
          to_status:   created.status || 'pending',
          session,
          note:        'Created'
        })
      }
      // When we enriched, hand the caller the same lookup shape /scan/lookup
      // returns (alt row + nested price + recovered_from), so DeptScan renders
      // its full detail table -- price, product type, +chk flag, status pills --
      // from this single response instead of a second lookup call. `lookup` is
      // null on a miss or when enrichment was not requested.
      const payload = created ?? inserted
      if (body.resolve_barcode === true && payload && typeof payload === 'object') {
        return json({ ...payload, lookup }, 201)
      }
      return json(payload, 201)
    }

    // POST /device-log   body: { device_id, events: [{t, type, d}, ...] }
    //
    // Server-side mirror of client/src/lib/deviceLog.js — see
    // d1-migration-device-log.sql for the why. Best-effort by design: a
    // store's actual save/queue/duplicate activity has already happened by
    // the time this fires (deviceLog.js writes to localStorage first, this is
    // a follow-up upload), so a failure here costs a diagnostic data point,
    // never a scan. Never gate this behind anything stricter than "logged
    // in" — the whole point is to see what a device did even when something
    // else about that session is going wrong.
    //
    // Writes to D1 (env.ARCHIVE), not Supabase — moved 2026-09-30. This table
    // is write-only from the app's side (nothing here ever reads it back; the
    // only reader is a human running a query by hand), so it never touches
    // anything a store is waiting on, and moving it costs the device zero
    // extra requests: still the same one POST either way, just a different
    // backend behind it. Best-effort exactly as before: a D1 write failure
    // costs a diagnostic data point, never a scan.
    if (path === '/device-log' && method === 'POST') {
      const body   = await request.json().catch(() => ({}))
      const events = Array.isArray(body.events) ? body.events.slice(0, 200) : []
      const deviceId = String(body.device_id || '').trim()
      if (!deviceId || !events.length) return json({ ok: true, inserted: 0 })

      const scope = await scopedStoreIds(db, session)
      // Single-store sessions always mean that store; a multi-store/admin
      // session doesn't name one here (device-log events aren't scoped to a
      // page that picked a current store), so store_id is left null rather
      // than guessed.
      const storeId = scope && scope.length === 1 ? scope[0] : null

      // 'save-ok' is ~90% of all events and every one is a save that already
      // exists as its task_record. One row each (written, then deleted three
      // weeks later) pushed D1 past the free plan's 100,000 rows written/day.
      // Keep 1 in SAVE_OK_SAMPLE, marked, so a device's activity and save
      // timings stay visible; multiply counts by sampled_1_in to estimate.
      const SAVE_OK_SAMPLE = 20
      const rows = events
        .filter(e => e && typeof e.type === 'string' && e.t)
        .filter(e => e.type !== 'save-ok' || Math.random() < 1 / SAVE_OK_SAMPLE)
        .map(e => {
          const d = e.type === 'save-ok'
            ? { ...(e.d && typeof e.d === 'object' ? e.d : { value: e.d ?? null }), sampled_1_in: SAVE_OK_SAMPLE }
            : e.d
          return {
            device_id:    deviceId,
            user_id:      session.user_id || null,
            store_id:     storeId,
            event_type:   String(e.type).slice(0, 40),
            detail_json:  d != null ? JSON.stringify(d) : null,
            client_at_ms: Number(e.t) || Date.now(),
          }
        })
      if (!rows.length) return json({ ok: true, inserted: 0 })

      try {
        const receivedAtMs = Date.now()
        const stmt = env.ARCHIVE.prepare(
          `INSERT INTO device_log_events
             (device_id, user_id, store_id, event_type, detail_json, client_at_ms, received_at_ms)
           VALUES (?,?,?,?,?,?,?)`)
        await env.ARCHIVE.batch(rows.map(r => stmt.bind(
          r.device_id, r.user_id, r.store_id, r.event_type, r.detail_json, r.client_at_ms, receivedAtMs
        )))
      } catch (e) {
        // Diagnostics must never fail louder than the thing they're
        // diagnosing — swallow and report 0 rather than surface a 500 that
        // would show up as its own "something's broken" signal.
        console.warn('[device-log] D1 insert failed:', e?.message || e)
        return json({ ok: false, inserted: 0 })
      }
      return json({ ok: true, inserted: rows.length })
    }

    const recMatch = path.match(/^\/task-records\/([a-f0-9-]+)$/)
    if (recMatch && method === 'PATCH') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const id      = recMatch[1]
      const updates = await request.json()
      const filter  = { id: `eq.${id}` }
      const scope = await scopedStoreIds(db, session)
      if (scope !== null) {
        if (!scope.length) return err('Record not found or not allowed', 404)
        filter['store_id'] = `in.(${scope.join(',')})`
      }
      // Backoffice Comments (review_notes) — internal-only, never visible to a
      // store login (RecordDetailModal's showInternal already hides it client
      // side). Enforced here too: this endpoint takes an unfiltered `updates`
      // body, so without this a store session could still write it with a
      // direct API call even though no button ever offers one.
      if (!isBO) delete updates.review_notes
      // No screen sends these; accepting them let any session in scope move a
      // record to another store or re-date it.
      delete updates.id
      delete updates.store_id
      delete updates.created_at

      // task_type retype — back-office only. Stores submit to the wrong task
      // type sometimes; this lets back office move the record without losing
      // any data (details JSON is kept as-is, pricer / reviewer can note
      // what changed). Writes an activity event for the audit trail.
      if (Object.prototype.hasOwnProperty.call(updates, 'task_type')) {
        if (!isBO) return err('Not allowed to change task type', 403)
        const VALID_TYPES = ['A','B','C','D','E','F','G','H','I','J','K','M','N','O']
        if (!VALID_TYPES.includes(updates.task_type)) return err('Invalid task type', 400)
        // Read the current type before the update so we can write a precise event.
        const [existing] = await db.select('task_records', { select: 'task_type', id: `eq.${id}`, limit: '1' })
        const fromType = existing?.task_type || null
        if (fromType && fromType !== updates.task_type) {
          // Apply the retype first, then write the audit event.
          const retyped = await db.update('task_records', filter, { task_type: updates.task_type, updated_at: new Date().toISOString() })
          if (!retyped.length) return err('Record not found or not allowed', 404)
          await writeActivityEvent(db, {
            record_id:  id,
            event_type: 'retype',
            session,
            field:      'task_type',
            old_value:  fromType,
            new_value:  updates.task_type,
            note:       `Moved from Task ${fromType} to Task ${updates.task_type}`
          })
          return json(retyped[0])
        }
        // Same type — nothing to do.
        return json(existing || {})
      }
      // Role-gate the status transition itself — see STATUS_SETTERS above.
      // Everything else in `updates` (notes, photos, etc.) is unaffected.
      if (updates.status !== undefined) {
        if (updates.status === 'pending') {
          return err('Use POST /task-records/:id/reverse-status to move a record back to Pending', 400)
        }
        if (!isOnlyAdmin(session)) {
          const allowedRoles = STATUS_SETTERS[updates.status]
          if (!allowedRoles) return err(`Unknown status: ${updates.status}`, 400)
          if (!hasRole(session, allowedRoles)) return err('Not allowed to set that status', 403)
        }
      }
      // If the back office is moving the record to a reviewed status,
      // stamp reviewed_at automatically so the UI doesn't have to.
      if (isBO && (updates.status === 'completed' || updates.status === 'no_change_needed') && !updates.reviewed_at) {
        updates.reviewed_at = new Date().toISOString()
      }
      // Store action: marking a HO-completed record as 'cleared' once it's been
      // processed in the POs. Stamp cleared_at server-side; the record stays in
      // the database but is hidden from the default form/report views.
      if (updates.status === 'cleared' && !updates.cleared_at) {
        updates.cleared_at = new Date().toISOString()
      }
      // Capture the pre-update status so we can write a precise from->to
      // audit row only if the status actually changes. review_notes is read at
      // the same time so a note edit can record what it replaced -- one extra
      // column on a SELECT that was already happening in the status case.
      // Fields worth a history line when they change on their own. Everything
      // here used to be silent: the event write below is gated on a status
      // change, so a note edit or a replaced photo left no trace whatsoever.
      const WATCHED = {
        review_notes:      { kind: 'note',  label: 'Back-office note' },
        photo_product_url: { kind: 'photo', label: 'Product photo' },
        photo_barcode_url: { kind: 'photo', label: 'Barcode photo' },
      }
      const touched = Object.keys(WATCHED).filter(f => Object.prototype.hasOwnProperty.call(updates, f))
      let preStatus = null, pre = null
      if (updates.status !== undefined || touched.length) {
        const cols = ['status', ...Object.keys(WATCHED)].join(',')
        const [row] = await db.select('task_records', { select: cols, id: `eq.${id}`, limit: '1' })
        pre = row || null
        preStatus = row?.status || null
      }
      const updated = await db.update('task_records', filter, { ...updates, updated_at: new Date().toISOString() })
      if (!updated.length) return err('Record not found or not allowed', 404)
      const statusChanged = updates.status !== undefined && updates.status !== preStatus
      if (statusChanged) {
        await writeTaskEvent(db, {
          record_id:   id,
          from_status: preStatus,
          to_status:   updates.status,
          session,
          note:        updates.review_notes || null
        })
      }
      // Changes that came WITHOUT a status change. Skipped when the status also
      // moved, because that event already carries the note and a second line for
      // the same click would just be noise.
      if (!statusChanged) {
        for (const f of touched) {
          const before = pre?.[f] ?? null
          const after  = updates[f] ?? null
          if (before === after) continue
          const meta = WATCHED[f]
          // A photo URL is a long signed-ish storage path; recording the whole
          // thing in old_value/new_value would make the history unreadable and
          // tell the reader nothing they can act on. What changed is the fact.
          const isPhoto = meta.kind === 'photo'
          await writeActivityEvent(db, {
            record_id: id, event_type: isPhoto ? 'photo' : 'note', session,
            field:     f,
            old_value: isPhoto ? (before ? 'present' : null) : before,
            new_value: isPhoto ? (after  ? 'present' : null) : after,
            note: `${meta.label} ${after ? (before ? 'replaced' : 'added') : 'removed'}`
          })
        }
      }
      return json(updated[0])
    }

    // PERMANENT delete.
    //
    // Admin may delete ANY record in scope. Everyone else now gets Archive
    // instead (reversible, keeps the record readable for its retention window)
    // -- EXCEPT for the one case a store still needs a hard delete: "Undo Last
    // Scan" on the floor-scan pages, which removes a just-made mis-scan.
    //
    // The 7-week retention change made this endpoint admin-only and told stores
    // to Archive instead. That was right for every delete EXCEPT Undo: an
    // archived mis-scan is a junk record that still counts in the store's totals
    // and still shows in reports, which is the exact opposite of what Undo
    // means. So a non-admin may delete a record only when it is (a) in their own
    // store scope, (b) still 'pending' (untouched by any HO review), and (c) a
    // floor-scan type J/K/H (Department Check / Price Check / Stock Count) --
    // precisely the records their own scan pages create and undo. This restores
    // the pre-retention rule for those types; every query record awaiting an HO
    // answer, and every completed/reviewed record, still needs an admin.
    //
    // The Undo button on DeptScan is the ONLY non-admin UI that reaches here --
    // TaskRecordList and Reports gate their Delete buttons behind isAdmin -- so
    // this does not hand stores a new way to bulk-delete anything.
    if (recMatch && method === 'DELETE') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const id     = recMatch[1]
      const filter = { id: `eq.${id}` }
      const scope = await scopedStoreIds(db, session)
      if (scope !== null) {
        if (!scope.length) return err('Record not found or not allowed', 404)
        filter['store_id'] = `in.(${scope.join(',')})`
      }
      if (!isAdminRole(session)) {
        // Read the record within the caller's own scope so the allow-list check
        // never leaks another store's data, and so the store gets an accurate
        // message rather than a bare 404 for a record it may not delete.
        const preFilter = { select: 'id,status,task_type', id: `eq.${id}`, limit: '1' }
        if (filter['store_id']) preFilter['store_id'] = filter['store_id']
        const [pre] = await db.select('task_records', preFilter)
        if (!pre) return err('Record not found or not allowed', 404)
        const isUndoableScan = pre.status === 'pending' && ['J', 'K', 'H', 'O'].includes(pre.task_type)
        if (!isUndoableScan) {
          return err('Only an administrator can permanently delete a record. Use Archive instead.', 403)
        }
        // Belt and braces: the same constraints go into the delete FILTER, so
        // PostgREST itself refuses anything outside the allow-list even if a
        // record changed status between the check above and the delete below.
        filter['status']    = 'eq.pending'
        filter['task_type'] = 'in.(J,K,H)'
      }
      // Fetch the record first so we can delete any attached photos from storage.
      const [rec] = await db.select('task_records', {
        select: 'id,photo_product_url,photo_barcode_url',
        id:     `eq.${id}`,
        limit:  '1'
      })
      const removed = await db.remove('task_records', filter)
      if (!removed.length) return err('Record not found or not allowed', 404)
      // Delete photos from Supabase Storage (best-effort — never fail the delete
      // just because a photo file is already gone).
      const storageBase = `${env.SUPABASE_URL}/storage/v1/object/public/task-photos/`
      const photoUrls = [rec?.photo_product_url, rec?.photo_barcode_url].filter(Boolean)
      for (const photoUrl of photoUrls) {
        if (!photoUrl.startsWith(storageBase)) continue
        const objectPath = photoUrl.slice(storageBase.length)
        await fetch(`${env.SUPABASE_URL}/storage/v1/object/task-photos/${objectPath}`, {
          method:  'DELETE',
          headers: { 'apikey': env.SUPABASE_ANON_KEY, ...sbBearer(env.SUPABASE_ANON_KEY) }
        }).catch(() => {})
      }
      return json({ ok: true })
    }

    // Bulk PERMANENT delete. Admin only -- same rule and same reasoning as the
    // single delete above. Removes the rows and their photos from storage.
    if (path === '/task-records/bulk-delete' && method === 'POST') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled', 403)
      if (!isAdminRole(session)) {
        return err('Only an administrator can permanently delete records. Use Archive instead.', 403)
      }
      const { ids } = await request.json()
      if (!Array.isArray(ids) || !ids.length) return err('ids required', 400)
      const safeIds = ids.filter(i => /^[a-f0-9-]{36}$/.test(i))
      if (!safeIds.length) return err('No valid ids', 400)

      const scope = await scopedStoreIds(db, session)
      if (scope !== null && !scope.length) return json({ deleted: 0 })

      const storageBase = `${env.SUPABASE_URL}/storage/v1/object/public/task-photos/`
      let deletedCount = 0
      const photoPaths = []
      // Chunk the id list — a single URL with thousands of UUIDs blows past the
      // request URL length limit (that was the "Internal error" on big deletes).
      const CHUNK = 100
      for (let i = 0; i < safeIds.length; i += CHUNK) {
        const chunk = safeIds.slice(i, i + CHUNK)
        const filter = { id: `in.(${chunk.join(',')})` }
        if (scope !== null) {
          filter['store_id'] = `in.(${scope.join(',')})`
        }
        // Grab photos for the rows we're allowed to delete BEFORE removing them.
        const doomed  = await db.select('task_records', { select: 'photo_product_url,photo_barcode_url', ...filter })
        const removed = await db.remove('task_records', filter)
        deletedCount += removed.length
        for (const r of doomed) {
          for (const u of [r.photo_product_url, r.photo_barcode_url]) {
            if (u && u.startsWith(storageBase)) photoPaths.push(u.slice(storageBase.length))
          }
        }
      }
      await deleteStoragePaths(env, photoPaths)
      return json({ deleted: deletedCount })
    }

    // Delete ALL J/K (Department/Price Check) records matching a report filter,
    // ONE batch at a time (client loops until done). Solves both "internal error"
    // on huge id lists and "can only delete the first page" — this ignores
    // pagination and deletes everything matching, in the caller's scope.
    if (path === '/task-records/delete-jk-matching' && method === 'POST') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled', 403)
      if (!isAdminRole(session)) {
        return err('Only an administrator can permanently delete records. Use Archive instead.', 403)
      }
      const body  = await request.json().catch(() => ({}))
      const scope = await scopedStoreIds(db, session)

      // Resolve the store filter within the user's scope.
      let storeIds = null
      const wanted = String(body.storeId || '').split(',').map(s => s.trim()).filter(Boolean)
      if (wanted.length) {
        storeIds = scope === null ? wanted : wanted.filter(id => scope.includes(id))
        if (!storeIds.length) return json({ deleted: 0, done: true })
      } else if (scope !== null) {
        if (!scope.length) return json({ deleted: 0, done: true })
        storeIds = scope
      }

      const statuses = String(body.status || '').split(',').map(s => s.trim()).filter(s => s && s !== 'all')
      // Whatever task types the report is filtered to. The old J/K/H allow-list
      // existed to stop a store destroying a query record awaiting an HO answer;
      // this endpoint is admin-only now, so that guard has nothing left to
      // protect against and would only surprise an admin whose filter said one
      // thing while the delete quietly did another.
      //
      // A type list is still REQUIRED. Defaulting an unfiltered report to "all
      // types" would turn one button into "delete everything in range", which is
      // not a thing anyone should be one click away from.
      const wantedTypes = String(body.taskType || '').split(',').map(s => s.trim()).filter(Boolean)
      if (!wantedTypes.length) return json({ deleted: 0, done: true })
      const jkTypes = wantedTypes

      const BATCH = 2000
      const res = await db.rpc('delete_jk_records_batch', {
        p_store_ids:  storeIds,                                           // null = all stores in scope
        p_from:       body.from ? new Date(body.from).toISOString() : null,
        p_to:         body.to   ? new Date(body.to).toISOString()   : null,
        p_statuses:   statuses.length ? statuses : null,
        p_task_types: jkTypes,
        p_limit:      BATCH
      })
      const deleted = Array.isArray(res) ? (res[0] ?? 0) : (res ?? 0)
      return json({ deleted, done: deleted < BATCH })
    }

    // ── Reports ───────────────────────────────────────────────────────────
    // GET /reports/archive — task records of ANY type that have aged out of
    // Supabase and now live only in the Cloudflare D1 archive.
    //
    // A SEPARATE endpoint rather than a branch inside /reports/task-records,
    // deliberately. That export is tuned around the free-tier 10ms CPU budget:
    // its JSON path formats rows inside Postgres (report_task_records_flat_page)
    // precisely because doing it per-row in the Worker was silently killing
    // requests. Merging a second source into it would reintroduce exactly that
    // work, and a fault in the archive path could then break live reporting.
    // Here the two stay independent, and the client concatenates -- which is
    // cheap because the sources are disjoint by date: everything here is older
    // than the retention cutoff, everything there is newer.
    //
    // D1 bills rows SCANNED, not returned, and the free plan now FAILS queries
    // past 5,000,000 rows/day rather than warning. So the bounds below are
    // mandatory, not defensive: an unbounded query over ~844k archived rows
    // would spend a sixth of the daily budget in one request.
    if (path === '/reports/archive' && method === 'GET') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      if (!env.ARCHIVE) return err('Archive is not configured on this deployment', 500)

      const p    = url.searchParams
      const from = p.get('from')
      const to   = p.get('to')
      // Required, not optional-with-a-default: a missing bound here is a full
      // table scan, and the caller almost certainly did not mean to ask for one.
      if (!from || !to) return err('from and to are required when reading the archive', 400)

      // Accept BOTH shapes the callers actually send. Reports.jsx uses
      // datetime-local inputs and passes "2026-08-24T00:00"; other callers pass
      // a bare "2026-08-24". Appending a time to a value that already has one
      // produced "2026-08-24T00:00T00:00:00Z" -- silently a 400 for every
      // request the Reports page made.
      //
      // Parsed with `new Date(v)`, deliberately the same way the live export
      // does (`new Date(from).toISOString()`), so the two paths cannot disagree
      // about which rows fall inside a range.
      const parseBound = (v, endOfDay) => {
        const t = String(v).trim()
        return /^\d{4}-\d{2}-\d{2}$/.test(t)
          ? new Date(`${t}${endOfDay ? 'T23:59:59.999' : 'T00:00:00'}`).getTime()
          : new Date(t).getTime()
      }
      const fromMs = parseBound(from, false)
      const toMs   = parseBound(to,   true)
      if (isNaN(fromMs) || isNaN(toMs) || toMs < fromMs) return err('Invalid date range', 400)

      // Same scope rule as every other report: a store login sees its own
      // stores and nothing else.
      const scope        = await scopedStoreIds(db, session)
      const csvA         = (v) => (v || '').split(',').map(x => x.trim()).filter(x => x && x !== 'all')
      const storesWanted = csvA(p.get('storeId'))
      let storeIds = null
      if (storesWanted.length) {
        const allowed = scope === null ? storesWanted : storesWanted.filter(id => scope.includes(id))
        if (!allowed.length) return json({ rows: [], cursor: null, done: true })
        storeIds = allowed
      } else if (scope !== null) {
        if (!scope.length) return json({ rows: [], cursor: null, done: true })
        storeIds = scope
      }

      // The date-window cap is the lever that protects D1's 5,000,000
      // rows-read/day budget, which fails hard (every D1 read blocked until
      // 00:00 UTC) rather than warning. D1 bills rows SCANNED, and
      // task_record_archive is physically ordered by created_at_ms, so the cost
      // depends entirely on whether a store filter is present:
      //   - STORE-SCOPED read  -> uses idx_archive_store_created
      //     (store_id, created_at_ms) and touches only that store's rows in the
      //     range. Cheap, so the whole archive horizon is allowed.
      //   - ALL-STORES read (storeIds === null: an admin/back-office user with
      //     no store filter) has no usable index and scans EVERY row in the
      //     date range -- ~675k rows per report across the full ~49-day archive.
      //     A handful of those exhausts the daily budget and blocks all D1 reads
      //     (observed 2026-11-25 and 2026-11-30). So an all-stores archive read
      //     is capped to a short window; wider history must be pulled per store.
      let horizonDays = 49
      try {
        const sRows = await db.select('app_settings', {
          select: 'key,value',
          key: 'in.(scan_record_retention_days,archive_retention_days)'
        })
        const sv = Object.fromEntries((sRows || []).map(r => [r.key, Number(r.value)]))
        const liveDays = Number.isFinite(sv.scan_record_retention_days) ? sv.scan_record_retention_days : 14
        const archDays = Number.isFinite(sv.archive_retention_days)     ? sv.archive_retention_days     : 35
        horizonDays = liveDays + archDays
      } catch { /* keep the 49-day default */ }
      const STORE_MAX_DAYS      = horizonDays + 7   // indexed per store, cheap
      const ALL_STORES_MAX_DAYS = 31                // full scan, must stay small
      const maxDays = storeIds === null
        ? Math.min(ALL_STORES_MAX_DAYS, STORE_MAX_DAYS)
        : STORE_MAX_DAYS
      if (toMs - fromMs > maxDays * 86400000) {
        return err(
          storeIds === null
            ? `For older records across all stores, pick a single store or a date range of at most ${maxDays} days. Longer history is available one store at a time.`
            : `Archive range is limited to ${maxDays} days.`,
          400)
      }

      // Keyset on the primary key (created_at_ms, id). The table is WITHOUT
      // ROWID with that key, so it is physically ordered this way and a page is
      // a contiguous read rather than a scan -- which is the whole reason the
      // schema is shaped like that.
      const afterMs = p.get('after_created_at_ms')
      const afterId = p.get('after_id')

      const where = ['created_at_ms >= ?', 'created_at_ms <= ?']
      const args  = [fromMs, toMs]
      if (storeIds) {
        where.push(`store_id IN (${storeIds.map(() => '?').join(',')})`)
        args.push(...storeIds)
      }

      // The archive is now read AUTOMATICALLY whenever a report's date range
      // reaches past the live window -- the user picks dates, not a storage
      // location. That makes these filters mandatory rather than an
      // optimisation: D1 holds every status and every task type, so without
      // them an archived record would appear in a report whose status filter
      // excludes it, purely because of where the row happens to live.
      //
      // Mirrors the live query's rule exactly, including the default: no status
      // selected means "anything except archived".
      const wantTypes = csvA(p.get('taskType'))
      if (wantTypes.length) {
        where.push(`task_type IN (${wantTypes.map(() => '?').join(',')})`)
        args.push(...wantTypes)
        // No Department Check wanted: say so LITERALLY, so SQLite can use the
        // partial index idx_archive_nonj_created (non-J rows only, ~300 of
        // ~640k). Without it a type-filtered read scans every row in range.
        if (!wantTypes.includes('J')) where.push(`task_type <> 'J'`)
      }
      const wantStatus = csvA(p.get('status'))
      if (wantStatus.length) {
        where.push(`status IN (${wantStatus.map(() => '?').join(',')})`)
        args.push(...wantStatus)
      } else if (p.get('includeCleared') !== '1') {
        where.push(`status <> 'cleared'`)
      }
      // Product / Barcode status -- the live report applies these too, so the
      // archive must, or an archived row would ignore the filter. Matched
      // case-insensitively, as the live grid does (the sync has written both).
      const wantItem = csvA(p.get('item_status')).map(x => x.toLowerCase())
      if (wantItem.length) {
        where.push(`lower(item_status) IN (${wantItem.map(() => '?').join(',')})`)
        args.push(...wantItem)
      }
      const wantBarcode = csvA(p.get('barcode_status')).map(x => x.toLowerCase())
      if (wantBarcode.length) {
        where.push(`lower(barcode_status) IN (${wantBarcode.map(() => '?').join(',')})`)
        args.push(...wantBarcode)
      }
      if (afterMs && afterId) {
        where.push('(created_at_ms > ? OR (created_at_ms = ? AND id > ?))')
        args.push(Number(afterMs), Number(afterMs), afterId)
      }

      // Page size is a CPU budget as much as a row budget: every row here is
      // mapped in JS, which is the cost the live export moved into Postgres.
      const PAGE = 2000
      args.push(PAGE)

      const sql = `SELECT id, created_at_ms, store_id, store_name, product_code, barcode_no,
                          product_barcode, item_name, supl_id, supplier_code,
                          item_status, barcode_status, department, status, source,
                          task_type, description, uom, quantity, notes,
                          product_name_label, actual_product_name,
                          photo_product_url, photo_barcode_url, review_notes,
                          details_json
                     FROM task_record_archive
                    WHERE ${where.join(' AND ')}
                    ORDER BY created_at_ms ASC, id ASC
                    LIMIT ?`

      let res
      try {
        res = await d1All(db, env.ARCHIVE.prepare(sql).bind(...args))
      } catch (e) {
        if (e instanceof D1BudgetError) return err(e.message, 429)
        throw e
      }
      const rows = res?.results || []

      // Same flat shape the live export emits, so the client can concatenate the
      // two without knowing which source a row came from.
      //
      // A record keeps its ORIGINAL status here. The J-only version reported
      // every archived row as 'Archived' on the reasoning that to a store these
      // are simply old records -- but that conflated "where the row is stored"
      // with "what happened to it", so a completed query and one nobody ever
      // answered came back looking identical. 'Archived' is now a real status a
      // user sets, and D1 is just where a record lives after the Postgres
      // window; the two are independent and are reported independently.
      const taskTypeNameArch = Object.fromEntries(
        (await db.select('task_types', { select: 'code,name' })).map(t => [t.code, t.name]))

      const flatArchived = (r) => {
        // Stored whole rather than flattened, so every type's details survive:
        // C's reason_code, F's drs_size, M's expiry fields. Malformed JSON must
        // not fail a whole page of an otherwise good report.
        let d = null
        try { d = r.details_json ? JSON.parse(r.details_json) : null } catch { d = null }
        // Pre-Phase-2 rows have no details_json -- only the one flattened key.
        if (!d && r.department) d = { item_group: r.department }
        const createdIso = new Date(r.created_at_ms).toISOString()
        return {
          barcode_no:          r.barcode_no || r.product_code || '',
          product_barcode:     r.product_barcode || '',
          item_name:           r.item_name || r.description || r.product_name_label || '',
          // Not archived: both come from the ItemMaster join the live export
          // does at report time, not from task_records, so there is nothing to
          // have copied. Blank rather than absent keeps the CSV columns aligned.
          selling_price:       '',
          product_type:        '',
          task_type:           taskTypeNameArch[r.task_type] || r.task_type || '',
          store_name:          r.store_name || '',
          uom:                 r.uom || '',
          quantity:            r.quantity ?? '',
          supl_id:             r.supl_id || '',
          item_status:         r.item_status || '',
          barcode_status:      r.barcode_status || '',
          notes:               r.notes || '',
          status:              r.status,
          review_notes:        r.review_notes || '',
          photo_product_url:   r.photo_product_url || '',
          photo_barcode_url:   r.photo_barcode_url || '',
          details:             fmtDetails(d),
          expiry_date:         d?.expiry_date || '',
          days_to_expiry:      daysToExpiry(d?.expiry_date, createdIso),
          action:              d?.action_taken || '',
          created_at:          fmtReportDate(createdIso),
          supplier_code:       r.supplier_code || '',
          actual_product_name: r.actual_product_name || '',
        }
      }

      const last   = rows[rows.length - 1]
      const cursor = rows.length === PAGE && last
        ? { after_created_at_ms: last.created_at_ms, after_id: last.id }
        : null

      // Back-office comments are dropped from the payload entirely for a store
      // login, not blanked -- the same rule the live export applies, and for the
      // same reason: a blank field still confirms the field exists. The client
      // builds the sheet from the live export's `cols`, which already omits this
      // for them, so nothing visible changes either way; this is about what
      // leaves the Worker, not what reaches the spreadsheet.
      // format=records: the same rows shaped like GET /task-records, so the
      // Reports grid can list archived records next to live ones (read-only:
      // they no longer exist in Postgres, so nothing can act on them there).
      const asRecord = (r) => {
        let d = null
        try { d = r.details_json ? JSON.parse(r.details_json) : null } catch { d = null }
        if (!d && r.department) d = { item_group: r.department }
        return {
          id: r.id, archived: true, task_type: r.task_type, store_id: r.store_id,
          store_name: r.store_name || '', created_at: new Date(r.created_at_ms).toISOString(),
          status: r.status, product_code: r.product_code, product_barcode: r.product_barcode,
          barcode_no: r.barcode_no, item_name: r.item_name, description: r.description,
          product_name_label: r.product_name_label, actual_product_name: r.actual_product_name,
          supl_id: r.supl_id, supplier_code: r.supplier_code, supplier_name: r.supl_id || null,
          item_status: r.item_status, barcode_status: r.barcode_status, uom: r.uom,
          quantity: r.quantity, notes: r.notes, photo_product_url: r.photo_product_url,
          photo_barcode_url: r.photo_barcode_url, details: d,
          ...(isBO ? { review_notes: r.review_notes } : {}),
          message_count: 0,
        }
      }
      const outRows = p.get('format') === 'records' ? rows.map(asRecord) : rows.map(flatArchived)
      if (!isBO) for (const r of outRows) delete r.review_notes

      return json({
        rows:      outRows,
        cursor,
        done:      cursor === null,
        // Surfaced so a caller can see what the page actually cost against the
        // daily read budget instead of guessing.
        rows_read: res?.meta?.rows_read ?? null,
      })
    }

    if (path === '/reports/task-records' && method === 'GET') {
      if (!userCanAccessHQTasks(session)) return err('HQ tasks disabled for this account', 403)
      const p        = url.searchParams
      const from     = p.get('from')
      const to       = p.get('to')
      const explicit = p.get('storeId')
      const taskType = p.get('task_type')
      const scope    = await scopedStoreIds(db, session)

      const includeCleared = p.get('includeCleared') === '1'
      const emptyCsv = () => new Response('', { headers: { 'Content-Type': 'text/csv;charset=utf-8' } })
      const csv2 = (s) => (s || '').split(',').map(x => x.trim()).filter(x => x && x !== 'all')
      const statusCsvList = csv2(p.get('status'))

      // Scope-aware store filter — comma-separated list supported. null = no restriction.
      const storesWanted = csv2(explicit)
      let storeIdsParam = null
      if (storesWanted.length) {
        const allowed = scope === null ? storesWanted : storesWanted.filter(id => scope.includes(id))
        if (!allowed.length) return emptyCsv()
        storeIdsParam = allowed
      } else if (scope !== null) {
        if (!scope.length) return emptyCsv()
        storeIdsParam = scope
      }
      const ttCsv = csv2(taskType)

      // Pulls the export via report_task_records_page — a keyset-paginated RPC
      // (seeks on (created_at, id) using a row comparison, which only plans as
      // an index seek as raw/dynamic SQL; PostgREST's REST filter syntax can't
      // express it, and a plain OFFSET loop gets slower with every page since
      // Postgres has to walk and discard every skipped row first). On a wide
      // export (200k+ rows) OFFSET's later pages got slow enough to blow the
      // statement_timeout; this RPC keeps every page's cost flat regardless
      // of depth.
      // Product / Barcode status, so the Excel export matches what the grid
      // shows — otherwise filtering to "Inactive" on screen and hitting Excel
      // would silently export everything.
      const itemStatusList    = csv2(p.get('item_status'))
      const barcodeStatusList = csv2(p.get('barcode_status'))

      const rpcBase = {
        p_from:            from ? new Date(from).toISOString() : null,
        p_to:              to   ? new Date(to).toISOString()   : null,
        p_store_ids:       storeIdsParam,
        p_task_types:      ttCsv.length ? ttCsv : null,
        p_statuses:        statusCsvList.length ? statusCsvList : null,
        p_include_cleared: includeCleared,
        p_item_statuses:    itemStatusList.length    ? itemStatusList    : null,
        p_barcode_statuses: barcodeStatusList.length ? barcodeStatusList : null
      }
      const [stores, taskTypes] = await Promise.all([
        db.select('stores', { select: 'id,store_name' }),
        db.select('task_types', { select: 'code,name' }),
      ])
      const taskTypeName = Object.fromEntries(taskTypes.map(t => [t.code, t.name]))
      const storeName    = Object.fromEntries(stores.map(s => [s.id, s.store_name]))

      // daysToExpiry is module-level so the D1 archive read uses the same one.
      const flatten = r => ({
        barcode_no:          r.barcode_no || r.product_code || '',
        product_barcode:     r.product_barcode || '',
        item_name:           r.item_name || r.description || r.product_name_label || '',
        selling_price:       r.selling_price || '',
        product_type:        r.product_type || '',
        task_type:           taskTypeName[r.task_type] || r.task_type,
        store_name:          storeName[r.store_id] || '',
        uom:                 r.uom || '',
        quantity:            r.quantity ?? '',
        supl_id:             r.supl_id || '',
        item_status:         r.item_status || '',
        barcode_status:      r.barcode_status || '',
        notes:               r.notes || '',
        status:              r.status,
        review_notes:        r.review_notes || '',
        photo_product_url:   r.photo_product_url || '',
        photo_barcode_url:   r.photo_barcode_url || '',
        details:             fmtDetails(r.details),
        expiry_date:         r.details?.expiry_date || '',
        days_to_expiry:      daysToExpiry(r.details?.expiry_date, r.created_at),
        action:              r.details?.action_taken || '',
        created_at:          fmtReportDate(r.created_at),
        supplier_code:        r.supplier_code || '',
        actual_product_name:  r.actual_product_name || '',
      })

      // Column order matches the numbering requested on the report:
      // Barcode, Code, Description, Selling Price, Product Status (ItemMaster
      // ProductType), Task, Details, Supplier, Item Status, Barcode Status,
      // Status, Date, Store, UOM, Quantity, Notes, HO Notes, Product Photo,
      // Barcode Photo, Supplier Code, Actual Product Name.
      // NB: `item_status` (the Active/Inactive flag) is headed "Item Status" so
      // it doesn't collide with the new "Product Status" = product_type column.
      let cols    = ['barcode_no','product_barcode','item_name','selling_price','product_type','task_type','details','expiry_date','days_to_expiry','action','supl_id','item_status','barcode_status','status','created_at','store_name','uom','quantity','notes','review_notes','photo_product_url','photo_barcode_url','supplier_code','actual_product_name']
      let headers = ['Product Barcode','Product Code','Product Description','Selling Price','Product Status','Task','Details','Expiry Date','Days to Expiry','Action','Supplier','Item Status','Barcode Status','Status','Date','Store','UOM','Quantity','Notes','HO Notes','Product Photo','Barcode Photo','Supplier Code','Actual Product Name']
      // Backoffice Comments (review_notes / "HO Notes") — this export is
      // reachable by any HQ-task session, store logins included, so drop the
      // column entirely for them rather than just leaving it blank (which
      // would still confirm the field exists).
      if (!isBO) {
        const i = cols.indexOf('review_notes')
        cols = cols.filter(c => c !== 'review_notes')
        headers = headers.filter((_, hi) => hi !== i)
      }
      const urlCols = new Set(['photo_product_url','photo_barcode_url'])
      const esc     = v => `"${String(v ?? '').replace(/"/g, '""')}"`
      const escUrl  = v => {
        const s = String(v ?? '').trim()
        return s ? `"=HYPERLINK(""${s.replace(/"/g, '""')}"",""View"")"` : '""'
      }
      const csvRow  = flatRow => cols.map(c => (urlCols.has(c) ? escUrl(flatRow[c]) : esc(flatRow[c]))).join(',')
      const isJson  = p.get('format') === 'json'
      const PAGE    = 10000
      const sleep   = ms => new Promise(res => setTimeout(res, ms))

      // A single call to report_task_records_page, retried a few times --
      // transient Supabase blips are common enough on a chain this size to
      // be worth absorbing here rather than failing the whole export.
      const fetchPage = async (cursor) => {
        for (let attempt = 0; attempt < 4; attempt++) {
          try {
            return await db.rpc('report_task_records_page', {
              ...rpcBase,
              p_after_created_at: cursor ? cursor.created_at : null,
              p_after_id:         cursor ? cursor.id         : null,
              p_limit:            PAGE
            })
          } catch (e) {
            if (attempt === 3) throw e
            await sleep(500 * (attempt + 1))
          }
        }
      }

      // format=json returns ONE page per call plus a cursor for the next one
      // -- the client (Reports.jsx) drives the loop itself, calling this
      // endpoint once per page. Each call is short and independent, so no
      // single request stays open long enough to hit a platform execution
      // time limit. The previous approach did all pages inside one
      // long-lived streamed response; on a 200k+ row export that request
      // ran long enough that Cloudflare killed the Worker mid-stream --
      // outside any try/catch in this code, so no amount of retry/error
      // handling in here could catch it. The client just got a truncated,
      // unparseable response with no indication of what happened.
      //
      // report_task_records_flat_page does the store/task-type joins, the
      // details formatting, and the date formatting server-side in Postgres
      // (json_build_object), instead of this Worker looping over pageRows
      // and calling flatten()+JSON.stringify() per row. That JS-side work
      // was real CPU time against Cloudflare's free-tier 10ms-per-request
      // budget -- exceeding it silently kills the request the same way the
      // old long-lived stream did. With Postgres doing the formatting, the
      // Worker only has to relay the response text (string concatenation,
      // not a parse+rebuild), so a much bigger page size is safe -- which
      // also means far fewer total requests per export against the
      // account's daily Cloudflare request cap.
      if (isJson) {
        const JSON_PAGE = 50000
        const afterCreatedAt = p.get('after_created_at')
        const afterId        = p.get('after_id')
        let rpcRes
        for (let attempt = 0; attempt < 4; attempt++) {
          rpcRes = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/report_task_records_flat_page`, {
            method: 'POST',
            headers: {
              'apikey':        env.SUPABASE_ANON_KEY,
              ...sbBearer(env.SUPABASE_ANON_KEY),
              'Content-Type':  'application/json'
            },
            body: JSON.stringify({
              ...rpcBase,
              p_after_created_at: afterCreatedAt || null,
              p_after_id:         afterId || null,
              p_limit:            JSON_PAGE
            })
          })
          if (rpcRes.ok || attempt === 3) break
          await sleep(500 * (attempt + 1))
        }
        if (!rpcRes.ok) return err(`Report RPC failed: ${await rpcRes.text()}`, 502)
        // Body is exactly {"rows":[...],"next_cursor":{...}|null} -- graft
        // cols/headers on with string concatenation rather than
        // JSON.parse-ing (and re-stringifying) a payload that can be tens
        // of megabytes, which would burn real CPU time for no reason.
        const bodyText = await rpcRes.text()
        const wrapped = `{"cols":${JSON.stringify(cols)},"headers":${JSON.stringify(headers)},${bodyText.slice(1)}`
        return new Response(wrapped, { headers: { 'Content-Type': 'application/json' } })
      }

      // Plain CSV (no client today uses this, but kept working for direct
      // links) still streams the full export in one request.
      const encoder = new TextEncoder()
      const stream = new ReadableStream({
        async start(controller) {
          const push = s => controller.enqueue(encoder.encode(s))
          let cursor = null
          try {
            push(headers.map(esc).join(',') + '\n')
            for (let i = 0; i < 500; i++) {
              const pageRows = await fetchPage(cursor)
              for (const r of pageRows) push(csvRow(flatten(r)) + '\n')
              if (pageRows.length < PAGE) break
              const last = pageRows[pageRows.length - 1]
              cursor = { created_at: last.created_at, id: last.id }
            }
            controller.close()
          } catch (e) {
            console.error('CSV report export failed mid-stream:', e)
            controller.close()
          }
        }
      })
      const filename = `task-records-${(from || 'start').slice(0,10)}-to-${(to || 'now').slice(0,10)}.csv`
      return new Response(stream, {
        headers: {
          'Content-Type':        'text/csv;charset=utf-8',
          'Content-Disposition': `attachment; filename="${filename}"`
        }
      })
    }

    // ── Product Query board ──────────────────────────────────────────────
    // Standalone chain-wide notice board. Any signed-in user can list / post
    // / answer. Closed threads are invisible to every user (asker included).
    // Only the asker can close their own thread; no delete, no moderation.

    if (path === '/product-questions' && method === 'GET') {
      // Always filters to status='open' -- closed threads are invisible.
      const rows = await db.select('product_questions', {
        select: 'id,photo_url,notes,store_id,created_by,created_by_name,status,created_at',
        status: 'eq.open',
        order:  'created_at.desc',
        limit:  '200'
      })
      // Attach the answers themselves in the SAME batched query that used to
      // count them — widening the select costs no extra round trip. The board
      // shows every thread expanded, so without this each card would have to
      // fetch its own answers: up to 200 concurrent Worker calls on one page
      // load, which is exactly the request-burn pattern that caused trouble
      // before. Field list matches GET /product-questions/:id so the client
      // renders the same shape from either source.
      if (rows.length) {
        const ids = rows.map(r => r.id)
        const answers = await db.select('product_question_answers', {
          select:      'id,question_id,photo_url,notes,store_id,by_user_id,by_user_name,at',
          question_id: `in.(${ids.join(',')})`,
          order:       'at.asc'
        })
        const byQ = {}
        for (const a of answers) (byQ[a.question_id] ||= []).push(a)
        for (const r of rows) {
          r.answers      = byQ[r.id] || []
          r.answer_count = r.answers.length
        }
      }
      return json(rows)
    }

    if (path === '/product-questions' && method === 'POST') {
      const body = await request.json()
      if (!body.photo_url || typeof body.photo_url !== 'string') return err('photo_url required', 400)
      // Asker's store: their single store if scope.length === 1, else nullable.
      const scope = await scopedStoreIds(db, session)
      const store_id = (scope && scope.length === 1) ? scope[0] : (body.store_id || null)
      if (scope !== null && store_id && !scope.includes(store_id)) return err('store_id not in scope', 403)

      const inserted = await db.insert('product_questions', {
        photo_url:       body.photo_url,
        notes:           body.notes ? String(body.notes).trim() : null,
        store_id,
        created_by:      session.user_id || null,
        created_by_name: session.display_name || session.username || 'unknown',
        status:          'open'
      })
      return json(inserted[0] ?? inserted, 201)
    }

    const pqOne = path.match(/^\/product-questions\/([a-f0-9-]+)$/)
    if (pqOne && method === 'GET') {
      const id = pqOne[1]
      const [q] = await db.select('product_questions', {
        select: 'id,photo_url,notes,store_id,created_by,created_by_name,status,created_at,resolved_at',
        id:     `eq.${id}`,
        limit:  '1'
      })
      if (!q || q.status !== 'open') return err('Not found', 404)
      const answers = await db.select('product_question_answers', {
        select:      'id,photo_url,notes,store_id,by_user_id,by_user_name,at',
        question_id: `eq.${id}`,
        order:       'at.asc'
      })
      return json({ ...q, answers })
    }

    if (pqOne && method === 'PATCH') {
      // Only the asker can close their own question (status -> 'closed').
      const id = pqOne[1]
      const body = await request.json()
      if (body.status !== 'closed') return err('Only status=closed is supported', 400)
      const [q] = await db.select('product_questions', {
        select: 'created_by,status', id: `eq.${id}`, limit: '1'
      })
      if (!q) return err('Not found', 404)
      if (q.status === 'closed') return json({ ok: true, already_closed: true })
      if (q.created_by !== session.user_id) return err('Only the asker can close this thread', 403)
      const updated = await db.update('product_questions', { id: `eq.${id}` }, {
        status: 'closed', resolved_at: new Date().toISOString()
      })
      return json(updated[0] || { ok: true })
    }

    const pqAns = path.match(/^\/product-questions\/([a-f0-9-]+)\/answers$/)
    if (pqAns && method === 'POST') {
      const qid = pqAns[1]
      const body = await request.json()
      if (!body.notes || !String(body.notes).trim()) return err('notes required', 400)
      // Reject answers on closed threads (UI hides them anyway).
      const [q] = await db.select('product_questions', { select: 'status', id: `eq.${qid}`, limit: '1' })
      if (!q) return err('Question not found', 404)
      if (q.status !== 'open') return err('This thread is closed', 409)
      const scope = await scopedStoreIds(db, session)
      const store_id = (scope && scope.length === 1) ? scope[0] : (body.store_id || null)
      const inserted = await db.insert('product_question_answers', {
        question_id:  qid,
        photo_url:    body.photo_url || null,
        notes:        String(body.notes).trim(),
        store_id,
        by_user_id:   session.user_id || null,
        by_user_name: session.display_name || session.username || 'unknown'
      })
      return json(inserted[0] ?? inserted, 201)
    }

    return err('Not found', 404)

  } catch (e) {
    console.error(e)
    return err(e.message || 'Internal error', 500)
  }
}
