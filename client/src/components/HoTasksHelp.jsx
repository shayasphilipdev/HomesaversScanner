import { useState, useEffect } from 'react'
import { isTestEnv } from '../lib/env.js'

// Collapsible "How do I report …?" panel shown at the bottom of the HO Tasks page.
// Covers every HO task type in the order they appear in the picker. Product
// description and supplier always auto-fill from the barcode scan, so the
// "What to fill" column lists only what the user actively enters.
// State is persisted in localStorage so a Sales Assistant who collapses it
// keeps it collapsed on subsequent visits.

const STORAGE_KEY = 'hs_ho_tasks_help_open'

const BASE_TASKS = [
  { code: 'K', name: 'Price Check',
    use: "Check or confirm a product's selling price and department.",
    fields: 'Scan barcode — description, selling price & department fill in automatically. Save.' },
  { code: 'J', name: 'Department Check',
    use: 'Confirm which department a product belongs to.',
    fields: 'Scan barcode — department fills in automatically. Save. (Nothing else to enter.)' },
  { code: 'O', name: 'PO to Order',
    use: 'Order cases of a product (on Department Scan, PO to Order switch).',
    fields: 'Scan barcode · enter cases to order (whole number) · Save.' },
  { code: 'B', name: 'Non-Scans',
    use: "Till can't scan the barcode — beeps red or shows 'item not found'.",
    fields: 'Scan barcode · description · photo of product · photo of barcode · note. Both photos required.' },
  { code: 'C', name: 'Wrong Prices',
    use: 'Shelf price and till price disagree.',
    fields: 'Scan barcode · pick a reason code. For "Price Change Not Applied": SEL/Till Price (required) · note. For all other reason codes: note only.' },
  { code: 'N', name: 'Wrong Was/Now Price',
    use: 'The Was/Now promotional price shown on shelf is incorrect.',
    fields: 'Scan barcode · pick a reason code. For "Price Change Not Applied": SEL/Till Price (required) · SEL Was Price (required) · note. For all other reason codes: note only. Selling Price and Was Price auto-fill from the product lookup.' },
  { code: 'D', name: 'Wrong Description',
    use: "Till receipt name doesn't match the product (wrong, misspelled, foreign language).",
    fields: 'Scan barcode · product name exactly as printed on the item · note.' },
  { code: 'A', name: 'UOM Errors',
    use: 'Shelf-label unit is wrong (e.g. label says "each" but the product is a 6-pack).',
    fields: 'Scan barcode · pick the correct UOM · quantity · note.' },
  { code: 'E', name: 'Price Marked Products',
    use: 'Product packaging shows a printed price different from the till price.',
    fields: 'Scan barcode · currency (£/€) · price printed on the pack · note.' },
  { code: 'F', name: 'DRS Errors',
    use: 'Deposit Return Scheme charge is wrong. Always check the Return Logo is on the product first.',
    fields: 'Scan barcode · product size · number of products in a unit (deposit is calculated for you) · note.' },
  { code: 'G', name: 'Promotion Error',
    use: "Promotion (2-for-€5, BOGOF, etc.) isn't applying at the till.",
    fields: 'Scan barcode · promotion description · promotion price · note.' },
  { code: 'H', name: 'Stock Count', once: true,
    use: 'Recording how many units are on the shop floor (usually when HO asks).',
    fields: 'Scan barcode · count on the shop floor · note.' },
  { code: 'M', name: 'Routine Expiry Sweep', testOnly: true,
    use: 'Walk an aisle and log short-dated products — record expiry, units, and the Reduce to Clear action taken.',
    fields: 'Pick the category once (it stays selected). Then for each product: scan barcode — description fills in automatically · enter the expiry date (DD / MM / YY boxes — auto-advance as you type) · units on shelf · action. The action is suggested from the days left (Rotate · Reduce 30% · Reduce 50% · Reduce 75% · Write Off) and you can change it. Date turns red if ≤ 7 days or expired, amber if ≤ 14 days. Tap Save & next to keep going.' },
  { code: 'I', name: 'Miscellaneous', once: true,
    use: "Anything that doesn't fit the other task types — add a clear note.",
    fields: 'Scan barcode · product name as printed on the item · note.' }
]

export default function HoTasksHelp() {
  // Collapsed by default. Stays closed/open per browser via localStorage.
  const [open, setOpen] = useState(() => localStorage.getItem(STORAGE_KEY) === '1')
  useEffect(() => { localStorage.setItem(STORAGE_KEY, open ? '1' : '0') }, [open])

  // Task L is only visible on the test app — hide it from the guide on live.
  const tasks = isTestEnv() ? BASE_TASKS : BASE_TASKS.filter(t => !t.testOnly)

  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="card-header"
        style={{
          width: '100%', textAlign: 'left', background: 'transparent', border: 0,
          cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 8, padding: '12px 16px'
        }}
        aria-expanded={open}
      >
        <span aria-hidden style={{ fontSize: 16 }}>{open ? '▾' : '▸'}</span>
        <span><strong>Quick guide — HO tasks</strong></span>
        <span className="note" style={{ marginLeft: 'auto', fontSize: 12 }}>
          {open ? 'Hide' : 'Show'}
        </span>
      </button>

      {open && (
        <div className="card-body" style={{ paddingTop: 0 }}>
          <p className="note" style={{ marginTop: 0, marginBottom: 12, fontSize: 13 }}>
            Pick the task type from the tabs above, scan the barcode, fill the form, tap <strong>Save</strong>.
            The product description and supplier fill in automatically on scan.
            Records go to Head Office for review. HO can mark a record as{' '}
            <strong>Completed by HQ</strong> (action taken — check the till and tap <strong>✓ Store confirmed</strong> to remove from your list)
            or <strong>No change needed</strong> (no action required on your end).
            If you go offline, records save locally and sync automatically when back online.
          </p>
          <div className="table-wrap">
            <table style={{ fontSize: 13 }}>
              <thead>
                <tr>
                  <th style={{ width: 190 }}>Task</th>
                  <th>Use it when…</th>
                  <th>What to fill</th>
                </tr>
              </thead>
              <tbody>
                {tasks.map(t => (
                  <tr key={t.code}>
                    <td>
                      <strong>{t.name}</strong>
                      {t.once && (
                        <span className="note" style={{ display: 'block', fontSize: 12, marginTop: 2 }}>once-off</span>
                      )}
                      {t.testOnly && (
                        <span className="note" style={{ display: 'block', fontSize: 12, marginTop: 2, color: '#B47F1E' }}>test app only</span>
                      )}
                    </td>
                    <td>{t.use}</td>
                    <td className="td-muted" style={{ fontSize: 12.5 }}>{t.fields}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="note" style={{ marginTop: 10, marginBottom: 0, fontSize: 12 }}>
            🟢 Top-right badge must show <strong>Store Login · &lt;your store&gt;</strong> before you log anything.
            For Price Check and Department Check the lookup runs automatically — if the device is offline,
            the barcode is saved without price/department data and can be looked up by HO later.
          </p>
        </div>
      )}
    </div>
  )
}
