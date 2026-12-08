import { Outlet } from 'react-router-dom'
import AdminNav from './AdminNav.jsx'
import SettingsTabs from './SettingsTabs.jsx'

// Shell for the Admin → Settings area. Renders the top admin tabs (with
// Settings highlighted), then the grouped Settings sub-navigation, then the
// chosen section via <Outlet/>. Each section page provides its own heading
// and content; they no longer render their own AdminNav.
export default function SettingsLayout() {
  return (
    <div>
      <AdminNav />
      <SettingsTabs />
      <Outlet />
    </div>
  )
}
