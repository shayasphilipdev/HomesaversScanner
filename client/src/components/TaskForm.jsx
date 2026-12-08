import { useState } from 'react'
import { TASK_FORMS } from '../lib/taskTypes.js'
import { isTestEnv, LIVE_URL, TEST_URL } from '../lib/env.js'
import TaskAForm  from './forms/TaskAForm.jsx'
import TaskBForm  from './forms/TaskBForm.jsx'
import TaskCForm  from './forms/TaskCForm.jsx'
import TaskDIForm from './forms/TaskDIForm.jsx'
import TaskEForm  from './forms/TaskEForm.jsx'
import TaskFForm  from './forms/TaskFForm.jsx'
import TaskGForm  from './forms/TaskGForm.jsx'
import TaskHForm  from './forms/TaskHForm.jsx'
import StockCountRequests from './forms/StockCountRequests.jsx'
import TaskJForm  from './forms/TaskJForm.jsx'
import TaskKForm  from './forms/TaskKForm.jsx'
import TaskMForm  from './forms/TaskMForm.jsx'
import TaskNForm  from './forms/TaskNForm.jsx'

const REMINDER_KEY = 'hs_barcode_reminder_dismissed'

// One-tap toggle between the live app and the test app. On the test build it
// links back to live; on the live build it links to the test app. Driven by the
// current hostname so the same code does both.
//
// HIDDEN ON LIVE (2026-09-21). Stores must not be able to cross into the test
// app with a single tap during normal trading — test records are tagged
// source='test' and never reach the live HO queues, so a store working there by
// accident loses its scans. The TEST build keeps the toggle so a tester can get
// back to live, which is the only direction that needs to stay open.
//
// To re-open it for the next round of store testing, delete the guard below —
// the two-sided rendering underneath is intact and needs no other change.
function TestAppToggle() {
  const test = isTestEnv()
  if (!test) return null
  return (
    <a
      href={test ? LIVE_URL : TEST_URL}
      title={test ? 'Go back to the live app' : 'Open the test app'}
      style={{
        fontSize: 12, fontWeight: 700, whiteSpace: 'nowrap', padding: '2px 8px',
        borderRadius: 6, textDecoration: 'none',
        color: test ? '#0B6B2E' : '#7A1220',
        background: test ? '#E6F4EA' : '#FBE3E6',
        border: `1px solid ${test ? '#9BD3AC' : '#E8A6AE'}`
      }}
    >
      {test ? '↩ Live App' : 'Test App ↗'}
    </a>
  )
}

// Top-level dispatcher: picks the right form component for the chosen task type.
export default function TaskForm({ taskType, storeId, onSaved }) {
  const [reminderDismissed, setReminderDismissed] = useState(
    () => !!localStorage.getItem(REMINDER_KEY)
  )

  const hideReminder = () => {
    localStorage.setItem(REMINDER_KEY, '1')
    setReminderDismissed(true)
  }
  const showReminder = () => {
    localStorage.removeItem(REMINDER_KEY)
    setReminderDismissed(false)
  }

  const meta = TASK_FORMS[taskType]

  const reminder = reminderDismissed ? (
    // Compact one-line toggle to bring the banner back
    <div style={{ marginBottom: 8, display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 14 }}>
      <button
        onClick={showReminder}
        style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 12,
          color: '#B47F1E', padding: '2px 4px', display: 'flex', alignItems: 'center', gap: 4 }}
        title="Show scan reminder"
      >
        ⚠️ <span style={{ textDecoration: 'underline' }}>Show scan reminder</span>
      </button>
      <TestAppToggle />
    </div>
  ) : (
    <div style={{
      background: '#FFF8E6', border: '1px solid #E8C84A', borderRadius: 8,
      padding: '10px 14px', marginBottom: 12,
      display: 'flex', alignItems: 'center', gap: 10
    }}>
      <span style={{ fontSize: 15 }}>⚠️</span>
      <span style={{ flex: 1, fontSize: 13, color: '#7A5610' }}>
        Scan the product barcode only — not the shelf label (SEL).
      </span>
      <TestAppToggle />
      <button
        onClick={hideReminder}
        style={{ background: 'none', border: 'none', cursor: 'pointer', fontSize: 18, color: '#B47F1E', padding: '0 2px', lineHeight: 1 }}
        aria-label="Hide reminder"
        title="Hide (saved permanently)"
      >
        ✕
      </button>
    </div>
  )

  if (!meta) {
    return <div className="card"><div className="card-body">Unknown task type.</div></div>
  }

  if (!meta.implemented) {
    return (
      <>
        {reminder}
        <div className="card" style={{ marginBottom: 24 }}>
          <div className="card-header">{meta.name}</div>
          <div className="card-body">
            {meta.warning && (
              <div className="warning-box mb-12">
                <span className="warning-icon">⚠️</span>
                <div>{meta.warning}</div>
              </div>
            )}
            <div className="empty-state">
              <div className="empty-state-icon">🚧</div>
              <p><strong>Coming soon.</strong></p>
              <p className="note">{meta.comingSoon || 'Not yet implemented.'}</p>
            </div>
          </div>
        </div>
      </>
    )
  }

  // Department Check (J) — show a prominent banner directing staff to the
  // dedicated Dept Scan menu, but still render the form so nothing is blocked.
  if (taskType === 'J') {
    return (
      <>
        {reminder}
        <div style={{
          background: '#b91c1c', color: '#fff',
          borderRadius: 10, padding: '18px 20px', marginBottom: 20,
          display: 'flex', flexDirection: 'column', gap: 12,
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={{ fontSize: 28, lineHeight: 1 }}>⚠️</span>
            <strong style={{ fontSize: 17, lineHeight: 1.3 }}>
              Please use Department Scan from the Main Menu
            </strong>
          </div>
          <div style={{ fontSize: 14, lineHeight: 1.5, opacity: 0.93 }}>
            Department Checks should be recorded using the <strong>Department Scan</strong> option
            in the main menu — it is faster and captures the full department information correctly.
          </div>
          <a
            href="/dept-scan"
            style={{
              display: 'inline-block', alignSelf: 'flex-start',
              background: '#fff', color: '#b91c1c',
              fontWeight: 700, fontSize: 15,
              padding: '10px 20px', borderRadius: 7,
              textDecoration: 'none',
            }}
          >
            Go to Department Scan →
          </a>
        </div>
        <TaskJForm storeId={storeId} onSaved={onSaved} />
      </>
    )
  }

  switch (taskType) {
    case 'A': return <>{reminder}<TaskAForm storeId={storeId} onSaved={onSaved} /></>
    case 'B': return <>{reminder}<TaskBForm storeId={storeId} onSaved={onSaved} /></>
    case 'C': return <>{reminder}<TaskCForm storeId={storeId} onSaved={onSaved} /></>
    case 'D':
    case 'I': return <>{reminder}<TaskDIForm taskType={taskType} storeId={storeId} onSaved={onSaved} /></>
    case 'E': return <>{reminder}<TaskEForm storeId={storeId} onSaved={onSaved} /></>
    case 'F': return <>{reminder}<TaskFForm storeId={storeId} onSaved={onSaved} /></>
    case 'G': return <>{reminder}<TaskGForm storeId={storeId} onSaved={onSaved} /></>
    case 'H': return <>{reminder}<StockCountRequests storeId={storeId} /><TaskHForm storeId={storeId} onSaved={onSaved} /></>
    case 'K': return <>{reminder}<TaskKForm storeId={storeId} onSaved={onSaved} /></>
    case 'M': return <>{reminder}<TaskMForm storeId={storeId} onSaved={onSaved} /></>
    case 'N': return <>{reminder}<TaskNForm storeId={storeId} onSaved={onSaved} /></>
    // PO to Order is recorded on the Department Scan page (PO to Order switch).
    case 'O': return (
      <div className="card"><div className="card-body">
        <p><strong>PO to Order is recorded on Department Scan.</strong></p>
        <p className="note">Scan the product, enter the cases to order, then Save.</p>
        <a className="btn btn-primary" href="/dept-scan?mode=po">Open PO to Order</a>
      </div></div>
    )
    default:  return <div className="card"><div className="card-body">No form registered for {taskType}.</div></div>
  }
}
