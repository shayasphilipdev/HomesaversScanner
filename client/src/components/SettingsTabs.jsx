import { NavLink, useLocation } from 'react-router-dom'

// Settings sub-navigation, modelled on the Price Intelligence Settings layout:
// a row of GROUP buttons, then the SUBTABS of the chosen group. The group
// follows the screen shown; picking a group opens its first screen.
//
// Every section here is Admin-only (the whole Settings area is gated to the
// admin role). Products, Task templates and Stock counts stay in the top
// AdminNav row and are NOT part of Settings.
export const SETTINGS_GROUPS = [
  {
    title: 'System',
    items: [
      { to: '/admin/settings', label: 'App settings', end: true },
    ],
  },
  {
    title: 'Stores & people',
    items: [
      { to: '/admin/settings/stores',    label: 'Stores' },
      { to: '/admin/settings/areas',     label: 'Areas' },
      { to: '/admin/settings/employees', label: 'Employees' },
      { to: '/admin/settings/users',     label: 'User accounts' },
    ],
  },
  {
    title: 'Catalogue',
    items: [
      { to: '/admin/settings/suppliers',  label: 'Suppliers' },
      { to: '/admin/settings/lookups',    label: 'Reason / Size lookups' },
      { to: '/admin/settings/space-plan', label: 'Space Plan' },
    ],
  },
]

const matches = (item, path) => item.end ? path === item.to : path.startsWith(item.to)

export default function SettingsTabs() {
  const { pathname } = useLocation()
  const current = SETTINGS_GROUPS.find(g => g.items.some(i => matches(i, pathname))) || SETTINGS_GROUPS[0]

  return (
    <nav className="settings-tabs" aria-label="Settings sections">
      <div className="settings-groups" role="tablist" aria-label="Settings groups">
        {SETTINGS_GROUPS.map(g => {
          const on = g === current
          return (
            <NavLink
              key={g.title}
              to={g.items[0].to}
              end={g.items[0].end === true}
              role="tab"
              aria-selected={on}
              className={`settings-group${on ? ' is-active' : ''}`}
            >
              {g.title}
            </NavLink>
          )
        })}
      </div>
      <div className="settings-subtabs">
        {current.items.map(i => (
          <NavLink
            key={i.to}
            to={i.to}
            end={i.end === true}
            className={({ isActive }) => `settings-subtab${isActive ? ' is-active' : ''}`}
          >
            {i.label}
          </NavLink>
        ))}
      </div>
    </nav>
  )
}
