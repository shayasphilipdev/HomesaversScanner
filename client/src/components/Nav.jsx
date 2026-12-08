import { NavLink, useNavigate } from 'react-router-dom'
import { useState, useEffect, useRef } from 'react'
import { useStore } from '../App.jsx'
import { resolvedTheme, setTheme } from '../lib/theme.js'
import { canAccessAdmin, canDoHQTasks, canDoStoreTasks, STORE_ROLE_KEYS, roleLabel } from '../lib/roles.js'
import { getMessageThreads, dismissMessageThread, getTaskRecords } from '../lib/api.js'
import { TASK_FORMS } from '../lib/taskTypes.js'
import OfflineIndicator from './OfflineIndicator.jsx'
import CapacityAlert from './CapacityAlert.jsx'

export default function Nav() {
  const { session, logout } = useStore()
  const navigate = useNavigate()
  const [theme, setLocalTheme] = useState(resolvedTheme())

  const [threads, setThreads]   = useState([])
  const [unread, setUnread]     = useState(0)
  const [msgOpen, setMsgOpen]   = useState(false)
  const msgRef = useRef(null)
  const [assignedCount, setAssignedCount] = useState(0)

  useEffect(() => {
    if (!session) return
    let timer = null
    const refresh = () => getMessageThreads()
      .then(d => { setThreads(d?.threads || []); setUnread(d?.unread_total || 0) })
      .catch(() => {})

    // Only poll while the tab is actually visible, every 5 minutes. Tills and
    // back-office machines leave the app open all day; a frequent poll on ~100
    // always-open tabs burned tens of thousands of Cloudflare requests for
    // nothing. Stop when hidden, and refresh immediately when the user returns
    // (and on the hs:messages-read event) so the unread badge stays current.
    const start = () => { if (timer) return; refresh(); timer = setInterval(refresh, 300000) }
    const stop  = () => { if (timer) { clearInterval(timer); timer = null } }
    const onVisibility = () => { document.hidden ? stop() : start() }

    if (!document.hidden) start()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('hs:messages-read', refresh)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('hs:messages-read', refresh)
    }
  }, [session])

  // "Assigned to you" count — back office only, since record assignment is a
  // back-office feature. Same visible-tab-only 5-minute poll as Messages, for
  // the same reason (this bar sits open all day on till/back-office machines).
  useEffect(() => {
    if (!session || session.mode !== 'backoffice') return
    let timer = null
    const refresh = () => getTaskRecords({ limit: 1, filters: { assignedTo: 'me' } })
      .then(d => setAssignedCount(d?.total || 0))
      .catch(() => {})

    const start = () => { if (timer) return; refresh(); timer = setInterval(refresh, 300000) }
    const stop  = () => { if (timer) { clearInterval(timer); timer = null } }
    const onVisibility = () => { document.hidden ? stop() : start() }

    if (!document.hidden) start()
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('hs:assignment-changed', refresh)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('hs:assignment-changed', refresh)
    }
  }, [session])

  const openAssigned = () => navigate('/reports', { state: { assignedToMe: true } })

  // Close the dropdown on an outside click.
  useEffect(() => {
    if (!msgOpen) return
    const onDoc = (e) => { if (msgRef.current && !msgRef.current.contains(e.target)) setMsgOpen(false) }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [msgOpen])

  const openThread = (t) => {
    // Navigate to the record. Pass the record's store so the Tasks page can
    // switch to it — otherwise a back-office user on a different (or no)
    // current store loads a list that doesn't contain this record, and the
    // thread can never open. (store_id comes from the /task-messages/threads API.)
    navigate('/tasks', { state: { openRecordId: t.record_id, taskType: t.task_type, storeId: t.store_id } })
    setMsgOpen(false)
  }

  const clearThread = async (e, t) => {
    e.stopPropagation()
    try {
      await dismissMessageThread(t.record_id)
      setThreads(prev => prev.filter(x => x.record_id !== t.record_id))
      setUnread(prev => Math.max(0, prev - (t.unread || 0)))
      window.dispatchEvent(new Event('hs:messages-read'))
    } catch (_) {}
  }

  const toggleTheme = () => {
    const next = theme === 'light' ? 'dark' : 'light'
    setTheme(next)
    setLocalTheme(next)
  }

  const isStoreRole = STORE_ROLE_KEYS.includes(session.role)
  const contextLabel = isStoreRole ? 'Store Login' : 'Head Office Login'

  return (
    <nav className="nav">
      <span className="nav-brand">Homesavers</span>

      {canDoHQTasks(session)    && <NavLink to="/tasks"       className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>HO Tasks</NavLink>}
      {/* Department Scan — the fast single-purpose loop for Task J, which is
          over 90% of everything recorded. Sits next to HO Tasks because it is
          the same job done a faster way. */}
      {canDoHQTasks(session)    && <NavLink to="/dept-scan" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>Dept Scan</NavLink>}
      {canDoHQTasks(session)    && <NavLink to="/awaiting-reply" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>Awaiting Reply</NavLink>}
      {canDoStoreTasks(session) && <NavLink to="/store-tasks" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>Store Tasks</NavLink>}
      <NavLink to="/space-plan" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>Space Plan</NavLink>
      <NavLink to="/reports"    className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>Reports</NavLink>

      {canAccessAdmin(session) && (
        <NavLink to="/admin/products" className={({ isActive }) => `nav-link ${isActive ? 'active' : ''}`}>Admin</NavLink>
      )}

      {/* Messages — clickable dropdown, visible on every page incl. mobile */}
      <div className="nav-msg" ref={msgRef}>
        <button
          type="button"
          className={`nav-msg-btn${unread > 0 ? ' has-unread' : ''}`}
          onClick={() => setMsgOpen(o => !o)}
          aria-label={`Messages${unread ? `, ${unread} unread` : ''}`}
          title="Messages"
        >
          <span className="nav-msg-ico" aria-hidden>✉</span>
          <span className="nav-msg-label">{unread > 0 ? `${unread} new` : 'Messages'}</span>
          {unread > 0 && <span className="nav-msg-badge">{unread}</span>}
        </button>
        {msgOpen && (
          <div className="nav-msg-menu" role="menu">
            <div className="nav-msg-head">
              Messages{unread > 0 ? ` · ${unread} unread` : ''}
            </div>
            {threads.length === 0 ? (
              <div className="nav-msg-empty">No active messages.</div>
            ) : threads.map(t => (
              <div key={t.record_id} className="nav-msg-item-wrap">
                <button type="button" className="nav-msg-item" onClick={() => openThread(t)}>
                  <div className="nav-msg-item-top">
                    {t.has_high_priority && <span className="nav-msg-hipri">HIGH</span>}
                    <span className="nav-msg-item-label">{(TASK_FORMS[t.task_type]?.name || t.task_type)} · {t.label}</span>
                    {t.unread > 0 && <span className="nav-msg-item-count">{t.unread}</span>}
                  </div>
                  <div className="nav-msg-item-preview">{t.preview}</div>
                </button>
                <button
                  type="button"
                  className="nav-msg-clear"
                  title="Dismiss this thread"
                  onClick={(e) => clearThread(e, t)}
                >✕</button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Assigned to you — reuses the Messages badge's look (has-unread/badge
          classes) rather than a full dropdown: unlike messages there's no
          per-item preview to show here, just "go look at your queue". */}
      {session.mode === 'backoffice' && assignedCount > 0 && (
        <button
          type="button"
          className="nav-msg-btn has-unread"
          onClick={openAssigned}
          title={`${assignedCount} record${assignedCount === 1 ? '' : 's'} assigned to you`}
        >
          <span className="nav-msg-ico" aria-hidden>👤</span>
          <span className="nav-msg-label">Assigned to you</span>
          <span className="nav-msg-badge">{assignedCount}</span>
        </button>
      )}

      <OfflineIndicator />
      <CapacityAlert />

      {/* Just the login mode — no working-store suffix. That value is a
          per-page pick (CurrentStorePicker, HO Tasks/Store Tasks/Space Plan/
          Competition), not something this global, every-page nav bar should
          echo; showing it here read as if the whole session were pinned to
          one store. */}
      <span className="nav-context-chip" title={`Signed in as ${roleLabel(session.role)}`}>
        <span className={`nav-context-dot ${isStoreRole ? 'is-store' : 'is-ho'}`} />
        {contextLabel}
      </span>

      <span className="nav-store-badge" title={`Role: ${roleLabel(session.role)}`}>
        {session.displayName || session.display_name || session.storeName}
      </span>

      <button
        className="nav-theme-toggle"
        onClick={toggleTheme}
        title={theme === 'light' ? 'Switch to high-contrast (dark) mode' : 'Switch to light mode'}
        aria-label="Toggle theme"
      >
        {theme === 'light' ? '☾' : '☀'}
      </button>

      <button className="nav-logout" onClick={logout}>Sign out</button>
    </nav>
  )
}
