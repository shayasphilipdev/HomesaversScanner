import { NavLink } from 'react-router-dom'
import { useStore } from '../App.jsx'
import { canAccessAdmin, canAccessTemplates, canAccessSettings } from '../lib/roles.js'

// Top-level admin tabs. Everything else (Stores, Areas, Employees, User
// accounts, Reason/Size lookups, Suppliers, Space Plan + the app settings)
// now lives INSIDE Settings — Admin-only — reached through the grouped
// SettingsTabs bar. So the top row is deliberately short:
//   - Products           → admin / buying_manager / buying_head
//   - Task templates     → task creators
//   - Stock counts       → task creators
//   - Settings           → admin only (opens the grouped sub-sections)
const PRODUCTS_TAB   = { to: '/admin/products',       label: 'Products' }
const TEMPLATE_TAB   = { to: '/admin/task-templates', label: 'Task templates' }
const STOCKCOUNT_TAB = { to: '/admin/stock-count',    label: 'Stock counts' }
// `end: false` so the Settings tab stays highlighted on every nested
// /admin/settings/* sub-section, not only the index.
const SETTINGS_TAB   = { to: '/admin/settings',       label: 'Settings', end: false }

export default function AdminNav() {
  const { session } = useStore()
  const tabs = []
  if (canAccessAdmin(session))     tabs.push(PRODUCTS_TAB)
  if (canAccessTemplates(session)) tabs.push(TEMPLATE_TAB, STOCKCOUNT_TAB)
  if (canAccessSettings(session))  tabs.push(SETTINGS_TAB)
  if (!tabs.length) return null

  return (
    <div className="flex-row" style={{ flexWrap: 'wrap', gap: 6, marginBottom: 18, borderBottom: '1px solid var(--border)', paddingBottom: 12 }}>
      {tabs.map(t => (
        <NavLink
          key={t.to}
          to={t.to}
          end={t.end !== false}
          className={({ isActive }) => `btn btn-sm ${isActive ? 'btn-primary' : 'btn-outline'}`}
        >
          {t.label}
        </NavLink>
      ))}
    </div>
  )
}
