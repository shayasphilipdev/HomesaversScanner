import { useEffect, useMemo, useState } from 'react'
import { useStore } from '../App.jsx'
import { getDashboardStats, getStores, getAreas, getDeptCheckWeek } from '../lib/api.js'
import { ADMIN_ROLES } from '../lib/roles.js'
import { TASK_FORMS } from '../lib/taskTypes.js'
import { downloadExcel } from '../lib/excel.js'
import Skeleton from '../components/Skeleton.jsx'
import DateRangePicker from '../components/DateRangePicker.jsx'
import { useDateRange, addDays, weekRangeLabel, weekShortLabel, rangeLabel } from '../lib/dateRange.js'

const STATUS_LABEL = {
  pending:          'Pending',
  completed:        'HO completed',
  no_change_needed: 'No change',
  store_completed:  'Store confirmed',
  // Was missing entirely: the consumer falls back to the raw DB value, so a
  // cleared record printed a lowercase 'cleared' on screen.
  cleared:          'Archived'
}

// Date presets, the local/UTC convention and the range->bucket rule all live in
// lib/dateRange.js now (shared, and the single place that convention is stated).

// "15th Aug – 21st Aug". Prefers the RPC's data_from/data_to (the real first and
// last day that actually had activity); falls back to scanning by_day for older
// responses. Note by_day is gap-filled, so its own min/max is the whole selected
// window rather than the days with data — hence the preference.
function dataRangeLabel(dataDays, dataFrom, dataTo) {
  const fmt = (iso) => {
    const d = new Date(iso + 'T00:00:00')
    const n = d.getDate(), v = n % 100, suf = ['th', 'st', 'nd', 'rd']
    return `${n}${suf[(v - 20) % 10] || suf[v] || suf[0]} ${d.toLocaleDateString('en-IE', { month: 'short' })}`
  }
  if (dataFrom && dataTo) {
    return dataFrom === dataTo ? fmt(dataFrom) : `${fmt(dataFrom)} – ${fmt(dataTo)}`
  }
  const dates = (dataDays || []).map(d => d.date).filter(Boolean).sort()
  if (!dates.length) return ''
  return dates[0] === dates[dates.length - 1] ? fmt(dates[0]) : `${fmt(dates[0])} – ${fmt(dates[dates.length - 1])}`
}

export default function Dashboard() {
  const { session } = useStore()
  const isBO = session.mode === 'backoffice'

  // Default is last (complete) calendar week — the quick "Today / This week /
  // This month / Last 30 days" buttons that used to sit beside the picker are
  // gone (they just duplicated whichever preset the dropdown already showed),
  // so the dropdown's own default is now the only thing setting the opening
  // view.
  const { range, setRange, params, bucket } = useDateRange('last_week')
  // scope is encoded as a single string:
  //   'all'              → all stores in user scope
  //   'area:<area_id>'   → all stores in that area (intersected with user scope)
  //   'store:<store_id>' → that single store
  const [scope, setScope]           = useState('all')
  const [stores, setStores]         = useState([])
  const [areas, setAreas]           = useState([])
  const [stats, setStats]           = useState(null)
  // Department Check record + distinct-department counts for the selected range.
  // Back office only, because the endpoint is.
  const [deptSummary, setDeptSummary] = useState(null)
  // Own loading flag, separate from the main `loading` (which tracks
  // getDashboardStats). Sharing one flag meant that once the stats call
  // finished, the dept-check card's `loading || !summary` check could never
  // tell "still fetching" from "fetch failed" -- both look like `!summary`
  // after the stats loading flag drops, so a failed/slow dept-check request
  // spun forever instead of surfacing an error.
  const [deptLoading, setDeptLoading] = useState(true)
  const [loading, setLoading]       = useState(true)
  const [error, setError]           = useState('')

  useEffect(() => {
    if (isBO) {
      getStores().then(setStores).catch(() => setStores([]))
      getAreas().then(setAreas).catch(() => setAreas([]))
    }
  }, [isBO])

  // The stores/areas this user may actually see. Admins (all_stores, or an
  // ADMIN role) are unrestricted; area managers are limited to their area(s),
  // so the scope selector and the by-store views never list other stores.
  const unrestricted = !!session?.all_stores || ADMIN_ROLES.includes(session?.role)
  const myAreaSet = useMemo(() => new Set(session?.area_ids || []), [session])
  const myStoreIds = useMemo(() => {
    if (unrestricted) return null
    const set = new Set(session?.store_ids || [])
    for (const s of stores) if (s.area_id && myAreaSet.has(s.area_id)) set.add(s.id)
    return set
  }, [stores, myAreaSet, unrestricted, session])
  const visibleAreas = unrestricted ? areas : areas.filter(a => myAreaSet.has(a.id))

  // Build the storeIds list to send to the backend based on the current scope.
  // 'all' resolves to the user's own stores (null only when unrestricted), so a
  // restricted user never falls back to "every store".
  const scopedStoreIds = useMemo(() => {
    if (!isBO) return null
    if (scope === 'all') return unrestricted ? null : [...(myStoreIds || [])]
    if (scope.startsWith('area:')) {
      const aid = scope.slice(5)
      let ids = stores.filter(s => s.is_active && s.area_id === aid).map(s => s.id)
      if (!unrestricted && myStoreIds) ids = ids.filter(id => myStoreIds.has(id))
      return ids
    }
    if (scope.startsWith('store:')) return [scope.slice(6)]
    return null
  }, [scope, stores, isBO, unrestricted, myStoreIds])

  // The stores that belong to the CURRENT scope (matches by_store), so the Store
  // Performance grid + No-Department-Check card never list stores outside scope.
  const scopeStores = useMemo(() => {
    if (scopedStoreIds === null) return stores
    const idSet = new Set(scopedStoreIds)
    return stores.filter(s => idSet.has(s.id))
  }, [stores, scopedStoreIds])

  useEffect(() => {
    setLoading(true); setError('')
    const args = { ...params, bucket }
    if (isBO) {
      if (Array.isArray(scopedStoreIds) && scopedStoreIds.length) args.storeIds = scopedStoreIds
      // null = all stores in user scope (no filter)
    }
    getDashboardStats(args)
      .then(setStats)
      .catch(e => setError(e.message))
      .finally(() => setLoading(false))

    // Fetched separately so a slow aggregate never delays the whole dashboard,
    // and a failure costs two figures on one card rather than the page.
    // getDeptCheckWeek resolves to null instead of throwing.
    //
    // Not gated on isBO: a single-store session gets exactly one row back
    // (the backend's own scopedStoreIds() restricts it to that store, the
    // same mechanism every other store-scoped endpoint relies on), which is
    // what MyDeptBreakdown below renders.
    setDeptSummary(null)
    setDeptLoading(true)
    const deptArgs = { from: params.from, to: params.to }
    if (isBO && Array.isArray(scopedStoreIds) && scopedStoreIds.length) deptArgs.storeIds = scopedStoreIds
    getDeptCheckWeek(deptArgs)
      .then(setDeptSummary)
      .finally(() => setDeptLoading(false))
  }, [params.from, params.to, bucket, scope, scopedStoreIds, isBO])

  const totals = stats?.totals   || { all: 0, pending: 0, completed: 0, no_change_needed: 0, store_completed: 0 }
  const ho     = stats?.ho_totals  || { all: 0, pending: 0, completed: 0, no_change_needed: 0, store_completed: 0 }
  const ops    = stats?.ops_totals || { all: 0, pending: 0, store_completed: 0 }
  const hoReviewed = ho.completed + ho.no_change_needed

  const scopeLabel = (() => {
    if (scope === 'all') return 'All stores'
    if (scope.startsWith('area:')) {
      const a = areas.find(x => x.id === scope.slice(5))
      return a ? `Area · ${a.area_name}` : 'Area'
    }
    if (scope.startsWith('store:')) {
      const s = stores.find(x => x.id === scope.slice(6))
      return s ? s.store_name : 'Store'
    }
    return ''
  })()

  return (
    <div>
      <div className="page-header">
        <div>
          <div className="page-title">Welcome back</div>
          <div className="page-subtitle">{isBO ? `Showing: ${scopeLabel}` : "Here's how your scanner activity is looking"}</div>
        </div>
        {/* .header-controls sizes the picker's dropdown/date fields and the
            scope select to one common height, so the strip stays one row.
            maxWidth is still inline here because it depends on the content:
            a width:auto select grows to its widest option, and store names
            are long enough to push the row onto a second line. */}
        <div className="header-controls">
          <DateRangePicker variant="buttons" value={range} onChange={setRange} />
          {isBO && (
            <select value={scope} onChange={e => setScope(e.target.value)}
                    title="Store scope" style={{ maxWidth: 240 }}>
              <option value="all">All stores in scope</option>
              {visibleAreas.length > 0 && (
                <optgroup label="By area">
                  {visibleAreas.map(a => <option key={a.id} value={`area:${a.id}`}>Area · {a.area_name}</option>)}
                </optgroup>
              )}
              <optgroup label="By store">
                {stores.filter(s => s.is_active && (unrestricted || (myStoreIds && myStoreIds.has(s.id)))).map(s => (
                  <option key={s.id} value={`store:${s.id}`}>{s.store_name}</option>
                ))}
              </optgroup>
            </select>
          )}
        </div>
      </div>

      {error && <div className="login-error">{error}</div>}

      <div className="kpi-grid">
        <SplitKpiCard loading={loading} feature
          hoLabel="Total HO records"  hoValue={ho.all}           hoSub={isBO ? scopeLabel : 'Your stores'}
          opsLabel="Total ops records" opsValue={ops.all}        opsSub={isBO ? scopeLabel : 'Your stores'}
        />
        <SplitKpiCard loading={loading}
          hoLabel="Pending review"    hoValue={ho.pending}       hoSub="Awaiting HO action"
          opsLabel="Pending action"   opsValue={ops.pending}     opsSub="Store to clear"
        />
        <SplitKpiCard loading={loading}
          hoLabel="HO reviewed"       hoValue={hoReviewed}       hoSub={`${ho.completed} complete · ${ho.no_change_needed} no change`}
          opsLabel="Store cleared"    opsValue={ops.store_completed} opsSub="Actioned by store"
        />
        <KpiCard loading={loading} tone="info" label="Store confirmed" value={ho.store_completed} sub="Loop closed" />
      </div>

      <div className="dash-row dash-row--thirds">
        <TaskDonutOps    rows={stats?.by_task_type || []} dataDays={stats?.by_day || []} dataFrom={stats?.data_from} dataTo={stats?.data_to} loading={loading} />
        <TaskDonutChecks rows={stats?.by_task_type || []} dataDays={stats?.by_day || []} dataFrom={stats?.data_from} dataTo={stats?.data_to} loading={loading} />
        {isBO && <StoresMissingDeptCheck deptCheck={stats?.dept_check_range} allStores={scopeStores} scopeStoreIds={scopedStoreIds} statsFrom={stats?.stats_from} loading={loading} summary={deptSummary} />}
      </div>

      {isBO && <DeptCheckByStore summary={deptSummary} loading={deptLoading} periodLabel={rangeLabel(range)} />}

      {isBO && <StoreDonutGrid rows={stats?.by_store || []} loading={loading} allStores={scopeStores} dataDays={stats?.by_day || []} dataFrom={stats?.data_from} dataTo={stats?.data_to} />}
      {!isBO && <MyDeptBreakdown summary={deptSummary} loading={deptLoading} periodLabel={rangeLabel(range)} />}
      {!isBO && <RecentList rows={stats?.recent || []} loading={loading} isBO={isBO} />}

      {/* Activity — moved below the store graph and made compact (secondary info). */}
      {/* The server echoes back the bucket it actually used; prefer that over the
          client's suggestion so the axis can never label a week that the data is
          not bucketed by. */}
      <ActivityChart byDay={stats?.by_day || []} loading={loading} compact bucket={stats?.bucket || bucket} />
    </div>
  )
}

function KpiCard({ label, value, sub, tone, loading }) {
  const cls = ['kpi-card']
  if (tone === 'warn') cls.push('kpi-card-warn')
  if (tone === 'ok')   cls.push('kpi-card-ok')
  if (tone === 'info') cls.push('kpi-card-info')
  return (
    <div className={cls.join(' ')}>
      <div className="kpi-label">{label}</div>
      <div className="kpi-value">
        {loading ? <Skeleton w={80} h={28} /> : Number(value || 0).toLocaleString('en-IE')}
      </div>
      {sub && <div className="kpi-sub">{loading ? <Skeleton w={140} h={12} /> : sub}</div>}
    </div>
  )
}

function SplitKpiCard({ loading, feature, hoLabel, hoValue, hoSub, opsLabel, opsValue, opsSub }) {
  return (
    <div className={`kpi-card kpi-split${feature ? ' kpi-split-feature' : ''}`}>
      <div className="kpi-split-side kpi-split-ho">
        <div className="kpi-split-tag">HO</div>
        <div className="kpi-label">{hoLabel}</div>
        <div className="kpi-value">{loading ? <Skeleton w={70} h={26} /> : Number(hoValue || 0).toLocaleString('en-IE')}</div>
        {hoSub && <div className="kpi-sub">{loading ? <Skeleton w={120} h={11} /> : hoSub}</div>}
      </div>
      <div className="kpi-split-divider" />
      <div className="kpi-split-side kpi-split-ops">
        <div className="kpi-split-tag ops">Ops</div>
        <div className="kpi-label">{opsLabel}</div>
        <div className="kpi-value">{loading ? <Skeleton w={70} h={26} /> : Number(opsValue || 0).toLocaleString('en-IE')}</div>
        {opsSub && <div className="kpi-sub">{loading ? <Skeleton w={120} h={11} /> : opsSub}</div>}
      </div>
    </div>
  )
}

function ActivityChart({ byDay, loading, compact, bucket }) {
  const days = Array.isArray(byDay) ? byDay : []

  const hoTotal  = days.reduce((s, d) => s + (d.ho_count  || 0), 0)
  const opsTotal = days.reduce((s, d) => s + (d.ops_count || 0), 0)
  const fmt = (n) => n.toLocaleString('en-IE')

  // SVG coordinate space (preserveAspectRatio="none" stretches it to fill the
  // flex body). Two smooth lines — HO (blue) + Ops (orange) — on ONE SHARED
  // scale so the real magnitude gap shows: Ops (thousands of checks) towers,
  // while HO (a handful of queries) sits low near the baseline.
  const VW = 1000, VH = 300, PAD = 26
  const dd = days.length === 1 ? [days[0], days[0]] : days   // one day → a flat line
  const nPts = dd.length
  const sharedMax = Math.max(1, ...dd.map(d => Math.max(d.ho_count || 0, d.ops_count || 0)))

  const buildLine = (key) => {
    const pts = dd.map((d, i) => {
      const x = nPts <= 1 ? VW / 2 : (i / (nPts - 1)) * VW
      const y = VH - PAD - ((d[key] || 0) / sharedMax) * (VH - 2 * PAD)
      return [x, y]
    })
    if (!pts.length) return { line: '', area: '' }
    let line = `M${pts[0][0]},${pts[0][1]}`
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i > 0 ? i - 1 : 0]
      const p1 = pts[i]
      const p2 = pts[i + 1]
      const p3 = pts[i + 2 < pts.length ? i + 2 : i + 1]
      const c1x = p1[0] + (p2[0] - p0[0]) / 6, c1y = p1[1] + (p2[1] - p0[1]) / 6
      const c2x = p2[0] - (p3[0] - p1[0]) / 6, c2y = p2[1] - (p3[1] - p1[1]) / 6
      line += `C${c1x},${c1y} ${c2x},${c2y} ${p2[0]},${p2[1]}`
    }
    const area = `${line} L${pts[pts.length - 1][0]},${VH} L${pts[0][0]},${VH} Z`
    return { line, area }
  }
  const hoLine  = buildLine('ho_count')
  const opsLine = buildLine('ops_count')

  // One dot per day, on top of the smoothed curves, at whichever series (HO
  // or Ops) was higher that day — so every individual day's peak is still
  // visible even though the lines themselves are curve-smoothed.
  const dayMarkers = dd.map((d, i) => {
    const x   = nPts <= 1 ? VW / 2 : (i / (nPts - 1)) * VW
    const ho  = d.ho_count  || 0
    const ops = d.ops_count || 0
    const isHo = ho >= ops
    const value = Math.max(ho, ops)
    const y = VH - PAD - (value / sharedMax) * (VH - 2 * PAD)
    // Index-qualified: dd duplicates the single point on a one-day range to
    // draw a flat line, so the date alone is not a unique React key.
    return { key: `${d.date || ''}-${i}`, x, y, isHo, value }
  })

  // One axis label per day (not just first/mid/last). Bare day number, EXCEPT
  // the very first day and any day the month actually changes on (e.g. "31
  // Aug" → "1 Sep") — those get the month name too, so a 30-day range that
  // crosses a boundary never reads as two unrelated "1"s. Every label
  // spelling out the month would just be redundant clutter for a range that
  // mostly sits inside one month.
  const dayNum = (s) => s ? new Date(s + 'T00:00:00').getDate() : ''
  const monthShort = (s) => s ? new Date(s + 'T00:00:00').toLocaleDateString('en-IE', { month: 'short' }) : ''
  const dayLabel = (s, prevS) => {
    const n = dayNum(s)
    if (!prevS || monthShort(s) !== monthShort(prevS)) return `${n} ${monthShort(s)}`
    return n
  }

  return (
    <div className="ac-card">
      <div className="ac-accent" />

      <div className="ac-head">
        <div className="ac-title">Activity</div>
        <div className="ac-legend">
          <span className="ac-leg"><span className="ac-sw ac-sw-ho" /> HO <b>{fmt(hoTotal)}</b></span>
          <span className="ac-leg"><span className="ac-sw ac-sw-ops" /> Ops <b>{fmt(opsTotal)}</b></span>
        </div>
      </div>

      <div className="ac-body" style={compact ? { height: 150 } : undefined}>
        {loading ? (
          <div className="ac-loading"><span className="spinner spinner-dark" /></div>
        ) : !days.length ? (
          <div className="empty-state" style={{ padding: 16 }}><p style={{ fontSize: 13 }}>No activity in this range yet.</p></div>
        ) : (
          <div style={{ position: 'relative', width: '100%', height: '100%' }}>
            <svg className="ac-svg" viewBox={`0 0 ${VW} ${VH}`} preserveAspectRatio="none"
              role="img" aria-label={`Line chart of daily activity. HO total ${fmt(hoTotal)}, Ops total ${fmt(opsTotal)}.`}>
              <defs>
                <linearGradient id="acHoLine" x1="0" y1="0" x2="1" y2="0">
                  <stop offset="0" stopColor="#5BA8F5" /><stop offset="1" stopColor="#2E78D6" />
                </linearGradient>
                <linearGradient id="acOpsLine" x1="0" y1="0" x2="1" y2="0">
                  <stop offset="0" stopColor="#FFB066" /><stop offset="1" stopColor="#F2843C" />
                </linearGradient>
                <linearGradient id="acHoFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" stopColor="#2E78D6" stopOpacity="0.16" /><stop offset="1" stopColor="#2E78D6" stopOpacity="0" />
                </linearGradient>
                <linearGradient id="acOpsFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" stopColor="#F2843C" stopOpacity="0.16" /><stop offset="1" stopColor="#F2843C" stopOpacity="0" />
                </linearGradient>
              </defs>

              <line x1="0" y1={VH * (1 / 3)} x2={VW} y2={VH * (1 / 3)} className="ac-grid" />
              <line x1="0" y1={VH * (2 / 3)} x2={VW} y2={VH * (2 / 3)} className="ac-grid" />

              {opsLine.area && <path d={opsLine.area} fill="url(#acOpsFill)" />}
              {hoLine.area  && <path d={hoLine.area}  fill="url(#acHoFill)" />}
              {opsLine.line && <path d={opsLine.line} fill="none" stroke="url(#acOpsLine)" strokeWidth="4" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />}
              {hoLine.line  && <path d={hoLine.line}  fill="none" stroke="url(#acHoLine)"  strokeWidth="4" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />}

              {dayMarkers.map(m => (
                <circle key={m.key} cx={m.x} cy={m.y} r="5"
                  fill={m.isHo ? '#2E78D6' : '#F2843C'}
                  stroke="var(--surface)" strokeWidth="1.5" />
              ))}
            </svg>

            {/* Value labels overlaid as HTML, not SVG text — the viewBox is
                stretched non-uniformly (preserveAspectRatio="none"), which
                would distort glyph shapes if drawn as <text> inside it. */}
            {dayMarkers.map(m => (
              <div key={m.key} className="ac-dot-label" style={{
                left: `${(m.x / VW) * 100}%`,
                top: `${Math.max((m.y / VH) * 100, 7)}%`,
                color: m.isHo ? '#2E78D6' : '#F2843C'
              }}>{fmt(m.value)}</div>
            ))}
          </div>
        )}
      </div>

      <div className="ac-axis">
        {/* The RPC sends a ready-made label per bucket ("04 Sep" / "Wk 01 Sep" /
            "Sep 2026") because the bucket size varies with the selected range.
            dayLabel is the fallback for a day-bucketed response without one.
            WEEK buckets are relabelled here rather than server-side: the bucket
            start date is already in the response, so the week number can be
            derived without reopening dashboard_stats_v2 — a large, CPU-tuned
            function — purely to change a caption. The axis gets "Wk 39"; the
            full "Week 39 (21/09/26 - 27/09/26)" is the title, because the whole
            string is far too wide for a tick on a phone. */}
        {dd.map((d, i) => {
          const isWeek = bucket === 'week' && d.date
          return (
            <span key={`${d.date || ''}-${i}`}
                  title={isWeek ? weekRangeLabel(d.date) : undefined}>
              {isWeek ? weekShortLabel(d.date) : (d.label || dayLabel(d.date, dd[i - 1]?.date))}
            </span>
          )
        })}
      </div>
    </div>
  )
}

function TaskTypeBars({ rows, loading }) {
  const max = Math.max(1, ...rows.map(r => r.count))
  return (
    <div className="card">
      <div className="card-header">By task type</div>
      <div className="card-body">
        {loading ? (
          <div style={{ textAlign: 'center', padding: 24 }}><span className="spinner spinner-dark" /></div>
        ) : !rows.length ? (
          <div className="empty-state" style={{ padding: 20 }}><p style={{ fontSize: 13 }}>No records in this range yet.</p></div>
        ) : (
          rows.map(r => (
            <div className="stat-row" key={r.code}>
              <div className="stat-row-label"><strong>{r.name || r.code}</strong></div>
              <div className="stat-row-bar"><span style={{ width: `${(r.count / max) * 100}%` }} /></div>
              <div className="stat-row-val">{r.count}</div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}

// Donut charts — split into Ops tasks vs Check tasks.
const DONUT_COLORS = ['#0E9A52', '#12A156', '#0A7339', '#3960A8', '#B47F1E', '#C96442', '#7E57C2', '#2D7A4E', '#E07346', '#5DCAA5', '#9A6B12']
const CHECK_CODES  = new Set(['J', 'H', 'K', 'M', 'O'])

function TaskDonutOps({ rows, dataDays, dataFrom, dataTo, loading }) {
  const data = (rows || []).filter(r => r.count > 0 && !CHECK_CODES.has(r.code))
  return <DonutCard title="HO Tasks" range={dataRangeLabel(dataDays, dataFrom, dataTo)} data={data} loading={loading} colorOffset={3} />
}

function TaskDonutChecks({ rows, dataDays, dataFrom, dataTo, loading }) {
  const data = (rows || []).filter(r => r.count > 0 && CHECK_CODES.has(r.code))
  return <DonutCard title="Operations Task" range={dataRangeLabel(dataDays, dataFrom, dataTo)} data={data} loading={loading} colorOffset={0} />
}

function DonutCard({ title, range, data, loading, colorOffset = 0 }) {
  const total = data.reduce((s, r) => s + r.count, 0)
  const cx = 80, cy = 80, rMid = 50, sw = 20
  const circ = 2 * Math.PI * rMid
  let offset = 0
  const segs = data.map((d, i) => {
    const len = total ? (d.count / total) * circ : 0
    const seg = { ...d, len, off: offset, color: DONUT_COLORS[(colorOffset + i) % DONUT_COLORS.length], pct: total ? Math.round((d.count / total) * 100) : 0 }
    offset += len
    return seg
  })
  return (
    <div className="card">
      <div className="card-header">{title}{range && <span style={{ fontWeight: 400, fontSize: 11.5, color: 'var(--text-muted)' }}> ({range})</span>}</div>
      <div className="card-body">
        {loading ? (
          <div style={{ textAlign: 'center', padding: 30 }}><span className="spinner spinner-dark" /></div>
        ) : total === 0 ? (
          <div className="empty-state" style={{ padding: 20 }}><p style={{ fontSize: 13 }}>No records in this range yet.</p></div>
        ) : (
          <div style={{ display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
            <svg viewBox="0 0 160 160" style={{ width: 130, height: 130, flexShrink: 0 }}>
              <circle cx={cx} cy={cy} r={rMid} fill="none" stroke="var(--border-soft)" strokeWidth={sw} />
              {segs.map(s => (
                <circle key={s.code} cx={cx} cy={cy} r={rMid} fill="none"
                  stroke={s.color} strokeWidth={sw}
                  strokeDasharray={`${s.len} ${circ - s.len}`} strokeDashoffset={-s.off}
                  transform={`rotate(-90 ${cx} ${cy})`} />
              ))}
              <text x={cx} y={cy - 4} textAnchor="middle" fontSize="22" fontWeight="700" fill="var(--text)">{total.toLocaleString('en-IE')}</text>
              <text x={cx} y={cy + 14} textAnchor="middle" fontSize="10" fill="var(--text-muted)">records</text>
            </svg>
            <div style={{ flex: 1, minWidth: 110 }}>
              {segs.map(s => (
                <div key={s.code} style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '3px 0', fontSize: 12.5 }}>
                  <span style={{ width: 10, height: 10, borderRadius: 3, background: s.color, flexShrink: 0 }} />
                  <span style={{ flex: 1, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.name || s.code}</span>
                  <span style={{ fontWeight: 600 }}>{s.count}</span>
                  <span style={{ color: 'var(--text-muted)', width: 34, textAlign: 'right' }}>{s.pct}%</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

// Per-status breakdown with a "% reviewed" headline.
function StatusBreakdown({ totals, loading }) {
  const items = [
    { label: 'Pending review',   value: totals.pending,          color: '#B47F1E' },
    { label: 'HO completed',     value: totals.completed,        color: '#2D7A4E' },
    { label: 'No change needed', value: totals.no_change_needed, color: '#3960A8' },
    { label: 'Store confirmed',  value: totals.store_completed,  color: '#0E9A52' },
  ]
  const total    = Math.max(1, totals.all || items.reduce((s, i) => s + i.value, 0))
  const reviewed = (totals.completed || 0) + (totals.no_change_needed || 0)
  const reviewPct = totals.all ? Math.round((reviewed / totals.all) * 100) : 0
  return (
    <div className="card">
      <div className="card-header">
        Status breakdown
        <span className="chip" style={{ marginLeft: 'auto' }}><span className="chip-dot" /> {reviewPct}% reviewed</span>
      </div>
      <div className="card-body">
        {loading ? (
          <div style={{ textAlign: 'center', padding: 30 }}><span className="spinner spinner-dark" /></div>
        ) : items.map(i => (
          <div className="stat-row" key={i.label}>
            <div className="stat-row-label">{i.label}</div>
            <div className="stat-row-bar"><span style={{ width: `${Math.round((i.value / total) * 100)}%`, background: i.color }} /></div>
            <div className="stat-row-val">{i.value}</div>
          </div>
        ))}
      </div>
    </div>
  )
}

const TYPE_COLORS = {
  A: '#0E9A52', B: '#12A156', C: '#3960A8', D: '#B47F1E',
  E: '#C96442', F: '#7E57C2', G: '#2D7A4E', H: '#E07346',
  I: '#9A6B12', J: '#0A7339', K: '#5DCAA5',
}

function StoreDonutGrid({ rows, loading, allStores, dataDays, dataFrom, dataTo }) {
  // Merge stats rows (stores with records) with the full store list so every
  // store is always shown. Inactive stores appear faded at the end.
  const merged = useMemo(() => {
    if (!allStores.length) return rows
    const statsById = Object.fromEntries((rows || []).map(r => [r.id, r]))
    return allStores.map(s => ({
      id: s.id,
      store_name: s.store_name,
      store_code: s.store_code,
      is_active: s.is_active,
      types: [],
      ...(statsById[s.id] || {})
    })).sort((a, b) => (a.store_code || '').localeCompare(b.store_code || '', undefined, { numeric: true }))
  }, [rows, allStores])

  const display      = allStores.length ? merged : rows
  const activeCount  = display.filter(s => s.is_active !== false).length
  const inactiveCount = display.filter(s => s.is_active === false).length

  // Excel of the by-store data — one row per store, a column per task type in
  // display order, worst-first (matches the chart). Built from data already
  // loaded, so no extra request.
  const exportStores = () => {
    const cols    = ['store_code', 'store_name', ...STORE_BAR_TASKS.map(t => t.code), 'total']
    const headers = ['Store Code', 'Store Name', ...STORE_BAR_TASKS.map(t => t.name), 'Total']
    const exportRows = sortStoresWorstFirst((display || []).map(s => {
      const { byCode, total } = storeCounts(s)
      return { ...s, _byCode: byCode, _total: total }
    })).map(s => {
      const row = { store_code: s.store_code || '', store_name: s.store_name || '' }
      for (const t of STORE_BAR_TASKS) row[t.code] = s._byCode[t.code] || 0
      row.total = s._total
      return row
    })
    const stamp = new Date().toISOString().slice(0, 10)
    downloadExcel(`By store - ${stamp}.xlsx`, exportRows, cols, headers)
  }

  return (
    <div className="card" style={{ marginBottom: 24 }}>
      <div className="card-header">
        <span>Store Performance{dataRangeLabel(dataDays, dataFrom, dataTo) && <span style={{ fontWeight: 400, fontSize: 12, color: 'var(--text-muted)' }}> ({dataRangeLabel(dataDays, dataFrom, dataTo)})</span>}</span>
        <div className="flex-row" style={{ marginLeft: 'auto', gap: 8, alignItems: 'center' }}>
          {!loading && display.length > 0 && (
            <span className="chip">
              <span className="chip-dot" />
              {activeCount} active{inactiveCount > 0 ? ` · ${inactiveCount} inactive` : ''}
            </span>
          )}
          {!loading && display.length > 0 && (
            <button className="btn btn-sm btn-outline" onClick={exportStores}>↓ Excel</button>
          )}
        </div>
      </div>
      <div className="card-body" style={{ padding: 16 }}>
        {loading ? (
          <div style={{ textAlign: 'center', padding: 24 }}><span className="spinner spinner-dark" /></div>
        ) : !display.length ? (
          <div className="empty-state" style={{ padding: 20 }}><p style={{ fontSize: 13 }}>No records in this range yet.</p></div>
        ) : (
          <StoreBarList display={display} />
        )}
      </div>
    </div>
  )
}

// Active stores that have NOT recorded a Department Check (task type J) in the
// currently selected date range.
//
// This used to have its own fixed 7-day window regardless of the range picker
// (the reasoning: over a long range almost every store has done one
// eventually, so the card would read as "all clear" and be useless). Users
// found that confusing — "same 10 stores showing even if we select 1 month,
// 6 months" — and explicitly asked for it to follow the picker like every
// other card, 2026-09-08. It now does; see the `partial` note below for the
// long-range tradeoff that motivated the original fixed window.
//
// `deptCheck.store_ids` is the set of stores that DID one in [from, to],
// computed server-side (task_stats_daily for prior days + live records for
// today), so it survives the nightly purge that deletes J records after the
// retention window regardless of status.
function StoresMissingDeptCheck({ deptCheck, allStores, scopeStoreIds, statsFrom, loading, summary }) {
  const doneJ = new Set(deptCheck?.store_ids || [])
  const missing = (allStores || [])
    .filter(s => s.is_active !== false)
    .filter(s => !scopeStoreIds || scopeStoreIds.includes(s.id))
    .filter(s => !doneJ.has(s.id))
    .sort((a, b) => (a.store_code || '').localeCompare(b.store_code || '', undefined, { numeric: true }))

  const days = deptCheck?.days || 7
  // Show the window as real dates, the same as every other card header, rather
  // than making the reader work out what the selected range covers. Derived
  // from the server's own `from`/`to` so the label can never disagree with the
  // data it describes — the window is computed in UTC server-side, and the
  // client's idea of "today" can differ from the database's at the day
  // boundary.
  const winLabel = deptCheck?.from
    ? dataRangeLabel(null, deptCheck.from, deptCheck.to || addDays(deptCheck.from, days - 1))
    : `last ${days} days`
  // Statistics only start the day the rollup was deployed. On a range that
  // reaches further back than that, the earlier days have no data at all —
  // say so rather than letting that read as chain-wide non-compliance. This
  // matters more now that the window can be long (6 months, etc.).
  const partial = statsFrom && deptCheck?.from && statsFrom > deptCheck.from

  return (
    <div className="card">
      <div className="card-header">
        {/* Wraps rather than ellipsis-truncating: the dates are the point of the
            header, and on a narrow card an ellipsis would eat exactly them.
            The range itself stays nowrap so it never breaks mid-span. */}
        <span style={{ minWidth: 0 }}>
          No Department Check
          <span style={{ fontWeight: 400, fontSize: 11.5, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}> ({winLabel})</span>
          {/* Scans and coverage for the same range. "Departments" is the count of
              DISTINCT departments recorded, not the number of scans -- two very
              different things, and the one that says whether a check was
              thorough. Chain-level here because the list below is the stores
              that did NOT do one; the per-store breakdown is in the Monday
              email. */}
          {summary?.totals && (
            <span style={{ display: 'block', fontWeight: 400, fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
              {summary.totals.records.toLocaleString('en-IE')} record{summary.totals.records === 1 ? '' : 's'}
              {' · '}{summary.totals.departments.toLocaleString('en-IE')} department{summary.totals.departments === 1 ? '' : 's'}
              {' · '}{summary.totals.did} of {summary.totals.stores} stores
            </span>
          )}
        </span>
        {!loading && <span className="chip" style={{ marginLeft: 'auto', flexShrink: 0 }}><span className="chip-dot" />{missing.length}</span>}
      </div>
      <div className="card-body" style={{ maxHeight: 300, overflowY: 'auto' }}>
        {partial && !loading && (
          <p className="note" style={{ fontSize: 11.5, marginTop: 0, marginBottom: 8 }}>
            Statistics start {statsFrom} — earlier days in this window are not covered yet.
          </p>
        )}
        {loading ? (
          <div style={{ textAlign: 'center', padding: 24 }}><span className="spinner spinner-dark" /></div>
        ) : missing.length === 0 ? (
          <div className="empty-state" style={{ padding: 20 }}><p style={{ fontSize: 13 }}>✓ Every store did a Department Check.</p></div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {missing.map(s => (
              <div key={s.id} className="flex-row" style={{ justifyContent: 'space-between', gap: 8, fontSize: 13, padding: '4px 0', borderBottom: '1px solid var(--border-soft)' }}>
                <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.store_name}</span>
                <span className="td-muted" style={{ flexShrink: 0, fontSize: 12 }}>{s.store_code}</span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

// Department Check per store: how many records, and how many DISTINCT
// departments each one actually covered.
//
// The two numbers answer different questions and only together mean anything:
// 400 records across 2 departments is a very different week from 400 across 12,
// and only the second is a real check. A chain total cannot show that, which is
// why this is a per-store table rather than a figure on the card above.
//
// Sorted fewest-departments-first so thin coverage surfaces without scrolling —
// the same ordering the Monday email uses, and the same RPC behind both.
// Department Check RECORDS by department, one stacked bar per store.
//
// This replaced a card that showed how MANY departments each store touched. A
// count cannot tell four real departments apart from four real ones plus three
// that got a single stray scan, and it answers a question nobody asked: the
// business question is "of this store's 4,047 records, how many were
// HOMEWARES". So the bar is now split BY department and sized BY records.
//
// Palette: VALIDATED with the dataviz validator against BOTH dashboard
// surfaces, not chosen by eye.
//   light (#EEF2F9)  band PASS | chroma PASS | CVD 11.4 deutan | normal 23.3
//   dark  (#161D2C)  band PASS | chroma PASS | CVD 10.8 protan | normal 17.8
// The dark steps are the SAME HUES re-stepped into the dark band [0.48, 0.67],
// not a mechanical lightening: at dark-mode lightness the light steps lose
// their deutan separation, and the pair that collapses first is crimson against
// green. Each set carries a sub-3:1 contrast warning on one swatch, discharged
// the way the validator requires -- a legend, a record count printed beside
// every bar, and hover text on every segment. Identity is never colour alone.
const DEPT_HUES_LIGHT = ['#B85C1A', '#0E9B90', '#E0A92E', '#7A4FA8',
                         '#6F9B2E', '#B8324F', '#2E6FD4', '#C4457E']
const DEPT_HUES_DARK  = ['#BE5900', '#07978C', '#9C7205', '#A31EFF',
                         '#496D04', '#E10653', '#0270FC', '#DA047F']
// "Inactive Products" — the single merged bucket for both records with no
// department resolved AND departments outside the chain-wide top 8, per the
// business's own preferred wording. One colour, one legend line: two
// differently-coloured swatches sharing the same caption read as a bug.
const DEPT_OTHER = { light: '#B9A894', dark: '#8A7A66' }

function DeptCheckByStore({ summary, loading, periodLabel }) {
  const [theme, setTheme] = useState(
    () => document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light')
  useEffect(() => {
    // The theme lives on <html data-theme>, so a toggle repaints nothing by
    // itself -- these colours are inline styles, not CSS variables. Watching the
    // attribute is what keeps the bars in step with the rest of the page.
    const el = document.documentElement
    const ob = new MutationObserver(() =>
      setTheme(el.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'))
    ob.observe(el, { attributes: true, attributeFilter: ['data-theme'] })
    return () => ob.disconnect()
  }, [])
  const HUES     = theme === 'dark' ? DEPT_HUES_DARK : DEPT_HUES_LIGHT
  // Merged bucket: '(none)' (no department resolved) and every department
  // outside the top 8 both read as "Inactive Products" now, in the SAME
  // colour -- two swatches with identical text but different colours would
  // look like a bug, not a design choice.
  const INACTIVE = DEPT_OTHER[theme]

  const stores = summary?.stores || []
  const totals = summary?.department_totals || []

  // Department -> colour is decided ONCE, chain-wide, and shared by every bar.
  // If each store ranked its own top eight, the same hue would mean HOMEWARES
  // on one row and TOYS on the next.
  const { colorOf, ranked } = useMemo(() => {
    const r = totals.filter(d => d.department !== '(none)').slice(0, 8)
                    .map(d => d.department)
    const m = new Map(r.map((d, i) => [d, HUES[i]]))
    return {
      ranked: r,
      colorOf: (d) => m.get(d) || INACTIVE,
    }
  }, [totals, theme])
  // '(none)' is the backend's raw no-department marker -- shown to a viewer
  // as "Inactive Products" like every other unattributed/folded record,
  // never as the literal internal string.
  const deptLabel = (d) => d === '(none)' ? 'Inactive Products' : d

  // Busiest first: the question this card answers is who is doing the work.
  const rows = useMemo(() => [...stores].sort((a, b) =>
    (b.records - a.records) || String(a.store_name).localeCompare(String(b.store_name))
  ), [stores])
  const top = Math.max(1, ...rows.map(r => r.records))
  const nf  = (n) => Number(n || 0).toLocaleString('en-IE')
  const t   = summary?.totals

  // "Inactive Products" = no department resolved OR outside the top 8 —
  // merged into one total so the legend has one line, not two that read the
  // same but carry different counts under it.
  const inactiveTotal = totals
    .filter(d => !ranked.includes(d.department))
    .reduce((a, d) => a + d.records, 0)

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="card-header">
        <span style={{ minWidth: 0 }}>
          Department Check records by department
          {periodLabel && <span style={{ fontWeight: 400, fontSize: 11.5, color: 'var(--text-muted)' }}> ({periodLabel})</span>}
          {t && (
            <span style={{ fontWeight: 400, fontSize: 11.5, color: 'var(--text-muted)' }}>
              {' · '}{nf(t.records)} records &middot; {t.did} of {t.stores} stores
            </span>
          )}
        </span>
      </div>

      {/* Postgres keeps only scan_record_retention_days of task_records, so a
          180-day range on the selector cannot be answered in full. Saying which
          window the numbers actually cover beats letting 14 days pass for 180. */}
      {!loading && summary?.live_window?.truncated && (
        <div style={{ padding: '8px 16px 0', fontSize: 11.5, color: 'var(--text-muted)' }}>
          Live records only reach back to{' '}
          {new Date(summary.live_window.from).toLocaleDateString('en-IE')} &mdash;
          older Department Checks have moved to the archive and are not counted here.
        </div>
      )}

      {/* Legend, always present -- with eight series, colour alone would be
          guesswork. Wraps rather than scrolls, so it survives a narrow card. */}
      {!loading && summary && ranked.length > 0 && (
        <div style={{
          display: 'flex', flexWrap: 'wrap', gap: '6px 14px',
          padding: '10px 16px 2px', fontSize: 11.5, color: 'var(--text-muted)'
        }}>
          {ranked.map(d => (
            <span key={d} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 10, height: 10, borderRadius: 2, background: colorOf(d), flex: 'none' }} />
              {d}
            </span>
          ))}
          {inactiveTotal > 0 && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 10, height: 10, borderRadius: 2, background: INACTIVE, flex: 'none' }} />
              Inactive Products
            </span>
          )}
        </div>
      )}

      <div className="card-body" style={{ maxHeight: 460, overflowY: 'auto', paddingTop: 8 }}>
        {loading ? (
          <div style={{ textAlign: 'center', padding: 24 }}><span className="spinner spinner-dark" /></div>
        ) : !summary ? (
          // getDeptCheckWeek() never throws -- a network/server failure resolves
          // to null here instead. Without this branch a failed request looked
          // identical to "still loading" (both are `!summary`) and the card
          // spun forever instead of ever telling the viewer it failed.
          <div className="empty-state" style={{ padding: 20 }}><p style={{ fontSize: 13 }}>Couldn't load this data. Try refreshing the page.</p></div>
        ) : !rows.length ? (
          <div className="empty-state" style={{ padding: 20 }}><p style={{ fontSize: 13 }}>No stores in scope.</p></div>
        ) : rows.map(r => {
          const bd    = r.departments_breakdown || {}
          const parts = Object.entries(bd).sort((a, b) => b[1] - a[1])
          const none  = r.records === 0
          return (
            <div key={r.store_id} style={{ padding: '7px 4px', borderBottom: '1px solid var(--border-soft)' }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, fontSize: 13 }}>
                <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {r.store_name}
                </span>
                {none && <strong style={{ color: 'var(--red, #C0392B)', fontSize: 12 }}>no check</strong>}
                <span style={{ marginLeft: 'auto', fontVariantNumeric: 'tabular-nums', fontWeight: 700 }}>
                  {nf(r.records)}
                </span>
              </div>
              {/* Bar LENGTH is this store against the busiest; the SEGMENTS are
                  what its records were made of. Two facts, one mark. */}
              <div style={{
                marginTop: 5, height: 12, borderRadius: 3, overflow: 'hidden',
                background: 'var(--bg-soft)', display: 'flex',
                width: `${none ? 0 : Math.max(4, Math.round((r.records / top) * 100))}%`
              }}>
                {parts.map(([dept, n]) => (
                  <div
                    key={dept}
                    title={`${deptLabel(dept)}: ${nf(n)} (${((n / Math.max(1, r.records)) * 100).toFixed(1)}%)`}
                    style={{
                      width: `${(n / Math.max(1, r.records)) * 100}%`,
                      background: colorOf(dept),
                      /* A 1px surface gap so touching segments stay countable
                         rather than reading as one wide block. */
                      boxShadow: 'inset -1px 0 0 0 var(--surface)'
                    }}
                  />
                ))}
              </div>
              {/* Every department this store recorded, not just the top two --
                  a hardcoded cap here hid real data the bar above was already
                  showing in colour. Wraps onto as many lines as it needs
                  rather than truncating, so a wider card (or a wider window)
                  genuinely shows more per line instead of a fixed count. */}
              {parts.length > 0 && (
                <div style={{
                  marginTop: 3, fontSize: 11, color: 'var(--text-muted)',
                  display: 'flex', flexWrap: 'wrap', columnGap: 10, rowGap: 2
                }}>
                  {parts.map(([d, n]) => <span key={d} style={{ whiteSpace: 'nowrap' }}>{deptLabel(d)} {nf(n)}</span>)}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

// Single-store version of DeptCheckByStore above, for a store login's own
// Dashboard. Same data (getDeptCheckWeek now serves any authenticated
// session, scoped server-side to just this store), same colours/legend/
// "Inactive Products" merge -- but one store means one bar, so there is no
// store name to show and no "busiest store" length comparison to make: the
// bar is always full width, and what matters is the department SPLIT within
// it, not how this store compares to any other.
function MyDeptBreakdown({ summary, loading, periodLabel }) {
  const [theme, setTheme] = useState(
    () => document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light')
  useEffect(() => {
    const el = document.documentElement
    const ob = new MutationObserver(() =>
      setTheme(el.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'))
    ob.observe(el, { attributes: true, attributeFilter: ['data-theme'] })
    return () => ob.disconnect()
  }, [])
  const HUES     = theme === 'dark' ? DEPT_HUES_DARK : DEPT_HUES_LIGHT
  const INACTIVE = DEPT_OTHER[theme]

  // Exactly one row: the backend already scoped this store's own session to
  // just its own store, the same way it scopes an area manager to their area.
  const store  = summary?.stores?.[0] || null
  const totals = summary?.department_totals || []

  const { colorOf, ranked } = useMemo(() => {
    const r = totals.filter(d => d.department !== '(none)').slice(0, 8)
                    .map(d => d.department)
    const m = new Map(r.map((d, i) => [d, HUES[i]]))
    return {
      ranked: r,
      colorOf: (d) => m.get(d) || INACTIVE,
    }
  }, [totals, theme])
  const deptLabel = (d) => d === '(none)' ? 'Inactive Products' : d

  const nf = (n) => Number(n || 0).toLocaleString('en-IE')
  const t  = summary?.totals

  const inactiveTotal = totals
    .filter(d => !ranked.includes(d.department))
    .reduce((a, d) => a + d.records, 0)

  const bd    = store?.departments_breakdown || {}
  const parts = Object.entries(bd).sort((a, b) => b[1] - a[1])
  const recs  = store?.records || 0

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <div className="card-header">
        <span style={{ minWidth: 0 }}>
          Department Check records by department
          {periodLabel && <span style={{ fontWeight: 400, fontSize: 11.5, color: 'var(--text-muted)' }}> ({periodLabel})</span>}
          {t && (
            <span style={{ fontWeight: 400, fontSize: 11.5, color: 'var(--text-muted)' }}>
              {' · '}{nf(t.records)} records
            </span>
          )}
        </span>
      </div>

      {!loading && summary?.live_window?.truncated && (
        <div style={{ padding: '8px 16px 0', fontSize: 11.5, color: 'var(--text-muted)' }}>
          Live records only reach back to{' '}
          {new Date(summary.live_window.from).toLocaleDateString('en-IE')} &mdash;
          older Department Checks have moved to the archive and are not counted here.
        </div>
      )}

      {!loading && summary && ranked.length > 0 && (
        <div style={{
          display: 'flex', flexWrap: 'wrap', gap: '6px 14px',
          padding: '10px 16px 2px', fontSize: 11.5, color: 'var(--text-muted)'
        }}>
          {ranked.map(d => (
            <span key={d} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 10, height: 10, borderRadius: 2, background: colorOf(d), flex: 'none' }} />
              {d}
            </span>
          ))}
          {inactiveTotal > 0 && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span style={{ width: 10, height: 10, borderRadius: 2, background: INACTIVE, flex: 'none' }} />
              Inactive Products
            </span>
          )}
        </div>
      )}

      <div className="card-body" style={{ paddingTop: 8 }}>
        {loading ? (
          <div style={{ textAlign: 'center', padding: 24 }}><span className="spinner spinner-dark" /></div>
        ) : !summary ? (
          <div className="empty-state" style={{ padding: 20 }}><p style={{ fontSize: 13 }}>Couldn't load this data. Try refreshing the page.</p></div>
        ) : !recs ? (
          <div className="empty-state" style={{ padding: 20 }}><p style={{ fontSize: 13 }}>No Department Check records in this range yet.</p></div>
        ) : (
          <div style={{ padding: '4px 4px 2px' }}>
            <div style={{
              height: 14, borderRadius: 3, overflow: 'hidden',
              background: 'var(--bg-soft)', display: 'flex', width: '100%'
            }}>
              {parts.map(([dept, n]) => (
                <div
                  key={dept}
                  title={`${deptLabel(dept)}: ${nf(n)} (${((n / Math.max(1, recs)) * 100).toFixed(1)}%)`}
                  style={{
                    width: `${(n / Math.max(1, recs)) * 100}%`,
                    background: colorOf(dept),
                    boxShadow: 'inset -1px 0 0 0 var(--surface)'
                  }}
                />
              ))}
            </div>
            {parts.length > 0 && (
              <div style={{
                marginTop: 6, fontSize: 11.5, color: 'var(--text-muted)',
                display: 'flex', flexWrap: 'wrap', columnGap: 12, rowGap: 4
              }}>
                {parts.map(([d, n]) => <span key={d} style={{ whiteSpace: 'nowrap' }}>{deptLabel(d)} {nf(n)}</span>)}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

// By-store performance bars — one horizontal stacked bar per store, worst
// (fewest transactions) first. Each bar is split by task type in a fixed order,
// coloured per task, with counts shown inside the wider segments (hover any
// segment, or use the Excel export, for exact numbers). Bar length = the
// store's total relative to the busiest store, so under-performers read short.
const STORE_BAR_TASKS = [
  { code: 'J', name: 'Department Check',      color: '#2E78D6' },
  { code: 'K', name: 'Price Check',           color: '#17A2B8' },
  { code: 'O', name: 'PO to Order',           color: '#1B998B' },
  { code: 'H', name: 'Stock Count',           color: '#3E9F4B' },
  { code: 'B', name: 'Non-Scans',             color: '#F2843C' },
  { code: 'C', name: 'Wrong Prices',          color: '#E0518D' },
  { code: 'D', name: 'Wrong Description',      color: '#7C5CBF' },
  { code: 'G', name: 'Promotion Error',       color: '#E0A03A' },
  { code: 'A', name: 'UOM Errors',            color: '#D14B3D' },
  { code: 'E', name: 'Price Marked Products', color: '#4C6EF5' },
  { code: 'F', name: 'DRS Errors',            color: '#8A6D3B' },
  { code: 'I', name: 'Miscellaneous',         color: '#8896A5' },
]

// A store's per-task-type counts (keyed by code) + total across those tasks.
function storeCounts(store) {
  const byCode = {}
  for (const t of (store.types || [])) byCode[t.code] = (byCode[t.code] || 0) + t.count
  const total = STORE_BAR_TASKS.reduce((a, t) => a + (byCode[t.code] || 0), 0)
  return { byCode, total }
}

// Chart + export order: active stores worst-first (fewest transactions),
// inactive stores last. Rows must already carry a numeric `_total`.
function sortStoresWorstFirst(rows) {
  return rows.slice().sort((a, b) => {
    const ai = a.is_active === false, bi = b.is_active === false
    if (ai !== bi) return ai ? 1 : -1
    return a._total - b._total
  })
}

function StoreBarList({ display }) {
  const rows = sortStoresWorstFirst((display || []).map(s => {
    const { byCode, total } = storeCounts(s)
    return { ...s, _byCode: byCode, _total: total }
  }))
  const maxTotal = Math.max(1, ...rows.map(r => r._total))

  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px 14px', justifyContent: 'flex-end', marginBottom: 12, fontSize: 11.5, color: 'var(--text-muted)' }}>
        {STORE_BAR_TASKS.map(t => (
          <span key={t.code} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <span style={{ width: 11, height: 11, borderRadius: 3, background: t.color, flexShrink: 0 }} /> {t.name}
          </span>
        ))}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {rows.map(s => <StoreBarRow key={s.id} store={s} maxTotal={maxTotal} />)}
      </div>
    </div>
  )
}

function StoreBarRow({ store, maxTotal }) {
  const inactive = store.is_active === false
  const byCode = store._byCode, total = store._total
  return (
    <div style={{ opacity: inactive ? 0.5 : 1 }}>
      <div className="flex-row" style={{ justifyContent: 'space-between', marginBottom: 1, gap: 8 }}>
        <span style={{ fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {store.store_name}{inactive && <span style={{ fontWeight: 400, color: 'var(--text-muted)' }}> (inactive)</span>}
        </span>
        <span style={{ fontSize: 11.5, color: 'var(--text-muted)', whiteSpace: 'nowrap', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
          {total} total
        </span>
      </div>
      <div style={{ height: 18, borderRadius: 999, background: 'var(--bg-soft, #E9ECF1)', overflow: 'hidden', display: 'flex' }}>
        {STORE_BAR_TASKS.map(t => {
          const c = byCode[t.code] || 0
          if (!c) return null
          const share = c / maxTotal
          return (
            <div key={t.code} title={`${t.name}: ${c}`} style={{
              width: `${share * 100}%`, background: t.color,
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              color: '#fff', fontSize: 11, fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden'
            }}>{share >= 0.06 ? c : ''}</div>
          )
        })}
      </div>
    </div>
  )
}

function StoreDualDonut({ store, inactive }) {
  const hoTypes  = (store.types || []).filter(t => !CHECK_CODES.has(t.code))
  const opsTypes = (store.types || []).filter(t =>  CHECK_CODES.has(t.code))
  const hoTotal  = hoTypes.reduce((s, t) => s + t.count, 0)
  const opsTotal = opsTypes.reduce((s, t) => s + t.count, 0)
  return (
    <div className={`store-donut-card${inactive ? ' inactive' : ''}`} style={{
      borderRadius: 12,
      background: 'var(--glass-strong)',
      backdropFilter: 'var(--glass-blur)',
      WebkitBackdropFilter: 'var(--glass-blur)',
      boxShadow: 'var(--shadow-sm)',
      overflow: 'hidden',
      opacity: inactive ? 0.42 : 1,
      filter: inactive ? 'grayscale(70%)' : 'none',
    }}>
      <div style={{
        padding: '7px 10px',
        borderBottom: '1px solid var(--border-soft)',
        background: inactive
          ? 'var(--bg-soft)'
          : 'linear-gradient(135deg, var(--hs-head-1) 0%, var(--hs-head-2) 100%)',
        fontSize: 11.5, fontWeight: 600,
        color: inactive ? 'var(--text-muted)' : 'var(--hs-green-dark)',
        textAlign: 'center', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      }}>
        {store.store_name}
        {inactive && <span style={{ fontWeight: 400, fontSize: 9.5, marginLeft: 4, opacity: 0.8 }}>(inactive)</span>}
      </div>
      <div style={{ display: 'flex', gap: 10, justifyContent: 'center', padding: '12px 10px' }}>
        <MiniDonutSvg types={hoTypes}  total={hoTotal}  label="HO" />
        <MiniDonutSvg types={opsTypes} total={opsTotal} label="Ops" />
      </div>
    </div>
  )
}

function MiniDonutSvg({ types, total, label }) {
  const cx = 42, cy = 42, r = 30, sw = 11
  const circ = 2 * Math.PI * r
  let offset = 0
  const segs = types.map(t => {
    const len = total ? (t.count / total) * circ : 0
    const seg = { ...t, len, off: offset, color: TYPE_COLORS[t.code] || '#8C8779' }
    offset += len
    return seg
  })
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3 }}
      title={types.map(t => `${t.name || t.code}: ${t.count}`).join('\n')}>
      <svg viewBox="0 0 84 84" style={{ width: 78, height: 78 }}>
        <circle cx={cx} cy={cy} r={r} fill="none" stroke="var(--border-soft)" strokeWidth={sw} />
        {total > 0 && segs.map((s, i) => (
          <circle key={i} cx={cx} cy={cy} r={r} fill="none"
            stroke={s.color} strokeWidth={sw}
            strokeDasharray={`${s.len} ${circ - s.len}`}
            strokeDashoffset={-s.off}
            transform={`rotate(-90 ${cx} ${cy})`} />
        ))}
        <text x={cx} y={cy + 5} textAnchor="middle" fontSize="14" fontWeight="700" fill="var(--text)">{total}</text>
      </svg>
      <span style={{ fontSize: 11.5, color: 'var(--text-muted)', fontWeight: 500 }}>{label}</span>
    </div>
  )
}

function RecentList({ rows, loading, isBO }) {
  return (
    <div className="card">
      <div className="card-header">Recent activity</div>
      <div className="card-body" style={{ padding: 8 }}>
        {loading ? (
          <div style={{ textAlign: 'center', padding: 24 }}><span className="spinner spinner-dark" /></div>
        ) : !rows.length ? (
          <div className="empty-state" style={{ padding: 20 }}><p style={{ fontSize: 13 }}>Nothing yet — encourage your team to scan!</p></div>
        ) : (
          rows.map(r => (
            <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 14px', borderBottom: '1px solid rgba(0,0,0,.04)' }}>
              <div style={{ padding: '4px 10px', borderRadius: 8, background: 'var(--primary-tint)', color: 'var(--primary-dark)', fontWeight: 600, fontSize: 12.5, whiteSpace: 'nowrap', flexShrink: 0 }}>{TASK_FORMS[r.task_type]?.name || r.task_type}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {r.product || '—'} {isBO && r.store_name && <span style={{ fontWeight: 500, color: 'var(--text-muted)' }}>· {r.store_name}</span>}
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                  {STATUS_LABEL[r.status] || r.status} · {new Date(r.created_at).toLocaleString('en-IE', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}
                </div>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
