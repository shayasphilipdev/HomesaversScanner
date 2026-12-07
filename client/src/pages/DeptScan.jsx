import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { createTaskRecord, deleteTaskRecord, scanLookupOrNull } from '../lib/api.js'
import ScannerInput from '../components/forms/ScannerInput.jsx'
import { useStore } from '../App.jsx'
import { useCurrentStore } from '../lib/currentStore.jsx'
import { getAll as outboxGetAll, remove as outboxRemove } from '../lib/outbox.js'
import { logEvent } from '../lib/deviceLog.js'

// Department Scan — a dedicated, stripped-down loop for Task J, which is over
// 90% of everything the estate records.
//
// Designed around a measured constraint rather than a hoped-for one. The
// handhelds deliver a scan THROUGH the Android IME (keyCode 229 — measured on
// a store device, see Project_Status.MD §11). Suppressing the keyboard
// — readOnly, inputMode="none", virtualkeyboardpolicy="manual" — suppresses
// the scan with it, every time. So the keyboard is going to be up, and this
// page's whole layout assumes that: everything the operator needs sits in a
// short strip at the top, and nothing that matters is ever placed where the
// keyboard will cover it. That is the actual complaint being fixed — the
// keyboard covering the scan box, the Save button and the data.
//
// The Save tap is gone too. Across 143,818 live Task J records there are zero
// notes and zero quantities: every stored field is derived from the barcode,
// so confirming it conveys nothing. The record commits on lookup, and Undo
// replaces the confirmation step.

const euro = (v) =>
  (v == null || v === '' || isNaN(Number(v))) ? '—' : `€${Number(v).toFixed(2)}`

// Supplier id and code both carry meaning and are often both set; the rest of
// the app shows them joined the same way (see LookupBanner in useTaskForm).
const supplierOf = (info) =>
  [info?.supl_id, info?.supplier_code].filter(Boolean).join(' · ')

// The source tables store 'Active' / 'Inactive'; the floor wants Yes / No.
const activeYesNo = (v) => {
  if (!v) return '—'
  return String(v).trim().toLowerCase() === 'active' ? 'Yes' : 'No'
}

const DUP_WINDOW_MS = 3000   // a repeat of the same barcode inside this is a double trigger-pull
const MAX_ROWS      = 50     // on-screen history; the full list lives in Reports

// Generic sticker codes physically printed on many products' price/shelf
// stickers -- not that product's actual barcode. Confirmed by the business
// (2026-09-28) after they turned up as the two most-scanned "Inactive
// Products" entries chain-wide (80575540: 101 scans across 29 stores;
// 80025750: 15 scans across 13 stores) -- consistent enough across that many
// stores to rule out a bad/garbled read, and neither will ever resolve
// against alt_barcodes/prices because there is no real product behind either
// code. Caught here rather than left to save as another unresolvable
// "Inactive Products" record: the operator gets told immediately, on the
// scan that's actually wrong, instead of it surfacing days later in a report.
const KNOWN_STICKER_CODES = new Set(['80575540', '80025750'])

// A scanned QR code (recycling info, manufacturer pages, etc.) rather than the
// product's barcode -- 141 of the "Inactive Products" backlog were exactly
// this shape. Never resolves to a product and is never worth saving as one.
const isUrlCode = (s) => /^https?:\/\//i.test(s)

// No digit anywhere -- every real barcode/ean/reduced-sticker code this
// business uses is at least partly numeric (see REDUCED_PREFIX and the
// length audit in Project_Status.MD), so letters-only text is a garbled
// read, not a barcode. 73 of the "Inactive Products" backlog were exactly
// this shape (e.g. "MAENCHNA", "PLANBSUS", "CHARCOAL").
const hasNoDigit = (s) => !/[0-9]/.test(s)

// Requested as "more than 15 digits", checked against the live master data
// first because a wrong cap here would start rejecting real products, not
// just junk. alt_barcodes.barcode_no tops out at 16 digits chain-wide --
// three of those five 16-digit codes are for currently ACTIVE, sellable
// products (STACIE DOLL, COLOUR CHANGE MERMAID, B&D HAMMER DRILL 18V; the
// other two are inactive), and 13 more products are active at 15 digits.
// Nothing anywhere in the master data is longer than 16. So the cap is 16,
// not 15 -- 15 would have started rejecting three real, currently-sold
// products the moment this shipped. Counts digits rather than raw string
// length so a dash-grouped ean_barcode or an RB1 reduced-sticker code (both
// short on real digits) is never caught by this.
const hasTooManyDigits = (s) => (s.match(/[0-9]/g) || []).length > 16

// Same on-screen treatment (red banner, distinct tone, nothing saved) for
// every reason a scan is rejected outright -- only the explanation changes.
const invalidReasonText = (reason, barcode) => {
  if (reason === 'url')      return `${barcode} is a website link — scan the product's own barcode instead`
  if (reason === 'no-digit') return `${barcode} isn't a barcode — scan the product's own barcode instead`
  if (reason === 'too-long') return `${barcode} is too long for a barcode — scan the product's own barcode instead`
  return `${barcode} is a sticker code — scan the product's own barcode instead`
}

// "RB1" + the product's real code is a reduced/clearance sticker printed
// separately from the normal shelf barcode -- e.g. RB101-09-188-00 for the
// product whose real code is 01-09-188-00 (the same 2-2-3-2 dash-grouped
// format prices/alt_barcodes.ean_barcode already uses for shelf-ticket-only
// items, see the ean_barcode fallback in /scan/lookup -- "RB" alone would
// leave a 3-2-3-2 code that doesn't match that shape at all). Stripping the
// prefix before lookup/dedup means a reduced-sticker scan resolves and
// counts as the same product as its normal barcode would; the untouched
// original is kept so the record and the operator can both still see it
// came from a reduced sticker.
const REDUCED_PREFIX = /^RB1(.+)$/i

// WebAudio rather than audio files: no asset to load on a slow shop
// connection, and the tones can be told apart without looking at the screen.
let audioCtx = null
function tone(freq, ms, type = 'sine') {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)()
    if (audioCtx.state === 'suspended') audioCtx.resume()
    const osc  = audioCtx.createOscillator()
    const gain = audioCtx.createGain()
    osc.type = type
    osc.frequency.value = freq
    osc.connect(gain); gain.connect(audioCtx.destination)
    const t0 = audioCtx.currentTime
    gain.gain.setValueAtTime(0.0001, t0)
    gain.gain.exponentialRampToValueAtTime(0.35, t0 + 0.01)
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + ms / 1000)
    osc.start(t0); osc.stop(t0 + ms / 1000)
  } catch { /* audio is a bonus, never a blocker */ }
}
// Saved — including saved with no department, which the business treats as a
// normal outcome and explicitly does not want flagged.
const soundSaved = () => { tone(880, 80); try { navigator.vibrate?.(40) } catch {} }
// Duplicate — the one case that must interrupt, since auto-save means a
// stray second trigger-pull would otherwise be committed silently.
const soundDup = () => {
  tone(240, 160, 'square')
  setTimeout(() => tone(240, 160, 'square'), 190)
  try { navigator.vibrate?.([60, 70, 60]) } catch {}
}
// Queued on this device only — createTaskRecord() resolves the SAME way for a
// confirmed server save and for "no signal, saved to the local outbox
// instead": both are a normal return, neither throws. Playing soundSaved()
// for both meant an operator scanning through a weak-signal aisle (metal
// DIY racking is the classic case) felt every scan as a normal save and had
// no way to notice, by feel alone, that nothing had actually reached HO yet
// — the only visible sign was the "X waiting" pill, which this page is
// explicitly designed not to require reading. A different, lower tone +
// longer buzz here means "this hasn't reached the server" is something the
// operator can feel, not just something the Sync page can explain afterwards.
const soundQueued = () => { tone(520, 140, 'triangle'); try { navigator.vibrate?.([30, 40, 90]) } catch {} }
// Genuine save failure (a real error, not just offline — see isOfflineError).
// Previously silent: the row turned red but nothing was heard or felt, so an
// operator not looking at the screen had zero indication the scan was lost.
// A falling two-tone buzz, deliberately unlike both Saved and Duplicate.
const soundFailed = () => {
  tone(300, 120, 'sawtooth')
  setTimeout(() => tone(180, 160, 'sawtooth'), 130)
  try { navigator.vibrate?.([100, 60, 100, 60, 100]) } catch {}
}
// A known sticker code, not a product barcode -- distinct from every other
// tone so it can't be mistaken for a normal save (soundSaved), a network
// problem (soundQueued/soundFailed) or a re-scan (soundDup). One long, flat
// buzz, deliberately not urgent-sounding like Failed: nothing is broken,
// the operator just needs to find the product's own barcode instead.
const soundInvalid = () => { tone(220, 260, 'square'); try { navigator.vibrate?.(200) } catch {} }

export default function DeptScan() {
  const { session } = useStore()
  const { currentStoreId } = useCurrentStore()
  const navigate = useNavigate()

  const storeId = currentStoreId || session.storeId || null

  // Two modes on one page: Department Check (J) and PO to Order (O). PO to
  // Order is the same scan loop plus a "Cases" box (default 1). A scan still
  // saves on the spot, with whatever the box holds; the box then goes back to 1.
  // Refs, because handleConfirm is memoised and must read the current values.
  const [searchParams] = useSearchParams()
  const [mode, setMode]   = useState(searchParams.get('mode') === 'po' ? 'O' : 'J')
  const [cases, setCases] = useState('1')
  const modeRef  = useRef(mode);  modeRef.current  = mode
  const casesRef = useRef(cases); casesRef.current = cases

  const [code, setCode]   = useState('')
  const [rows, setRows]   = useState([])
  const [busy, setBusy]   = useState(false)
  const [error, setError] = useState('')
  // Height of what is actually visible. With the keyboard up this is roughly
  // half the screen, and it is the only number this layout trusts.
  const [viewH, setViewH] = useState(0)
  // Bumped on undo to clear ScannerInput's dedupe guards — see undoLast.
  const [resetSignal, setResetSignal] = useState(0)

  // THE most important guard on this page.
  //
  // These handhelds deliver a scan through the Android IME, and an IME only
  // delivers to a FOCUSED input. Tapping Undo, the camera, or anywhere that is
  // not the box moves focus to that element — and ScannerInput only restores
  // focus when the field transitions to empty, which it already is. The
  // operator then pulls the trigger, nothing happens, and there is nothing on
  // screen explaining why. That is the "it stopped scanning" failure.
  //
  // Safety net for focus being lost entirely — NOT for focus landing on a
  // control. That distinction is the whole point.
  //
  // Calling .focus() while a tap is being handled is itself what raises the
  // Android keyboard: these handhelds scan through an IME that shows no
  // keyboard, so nothing is visible normally, and a gesture-driven focus reads
  // to Android as "the user wants to type". Restoring focus after every tap
  // therefore summoned the keyboard on every Undo and every camera press.
  //
  // So the buttons refuse focus (above) and this only acts when focus has
  // ended up nowhere at all — on <body>, after a re-render or a dismissed
  // overlay. That case genuinely would stop scans arriving, and is rare enough
  // that the keyboard appearing is the lesser problem.
  useEffect(() => {
    const restore = () => {
      // The camera deliberately blurs the box so the keyboard is not sitting
      // over the viewfinder. The reader element only exists while it is open.
      if (document.getElementById('reader-deptscan')) return
      const active = document.activeElement
      if (active && active !== document.body) return   // something owns focus — leave it
      const box = document.querySelector('input.scan-input')
      if (!box || active === box) return
      try { box.focus({ preventScroll: true }) } catch { box.focus() }
    }
    const id = setInterval(restore, 1500)
    return () => clearInterval(id)
  }, [])

  // Always-current rows, for handlers that need them without re-subscribing.
  const rowsRef    = useRef(rows)
  rowsRef.current  = rows
  const genRef     = useRef(0)
  const lastCodeRef = useRef('')
  const lastAtRef   = useRef(0)
  // Every barcode that actually recorded this session (saved OR queued). The
  // lastCodeRef/lastAtRef guard above only catches an immediate double
  // trigger-pull of the SAME code within DUP_WINDOW_MS -- it is blind to the
  // real-world case a store hits walking the aisle: scan A, scan B, come back
  // and scan A again. That second A is a genuine duplicate the operator wants
  // flagged, and until now it saved silently. This Set makes "have I already
  // scanned this product in this check" answerable for the whole session.
  // Session-scoped on purpose: it resets on reload and does not reach across
  // devices, matching the deliberate choice to keep Department Check out of
  // cross-record duplicate detection everywhere else.
  const seenRef    = useRef(new Set())

  const savedCount  = rows.filter(r => ['saved', 'queued', 'synced'].includes(r.status)).length
  // Shown in the header rather than as an eighth table column: the operator
  // must be able to see "some of this has not reached the server yet" without
  // scrolling a table sideways.
  const queuedCount = rows.filter(r => r.status === 'queued').length

  useEffect(() => {
    const measure = () => setViewH(window.visualViewport?.height || window.innerHeight)
    measure()
    window.visualViewport?.addEventListener('resize', measure)
    window.visualViewport?.addEventListener('scroll', measure)
    window.addEventListener('resize', measure)
    return () => {
      window.visualViewport?.removeEventListener('resize', measure)
      window.visualViewport?.removeEventListener('scroll', measure)
      window.removeEventListener('resize', measure)
    }
  }, [])

  // Full-bleed: on a small handheld screen the nav chrome is pure cost, and
  // with the keyboard up there is no room for it at all.
  useEffect(() => {
    document.body.classList.add('deptscan-full')
    return () => document.body.classList.remove('deptscan-full')
  }, [])

  // Browsers refuse to start audio until the user has interacted, and the
  // first thing that wants to make a sound here is a scan, not a tap — so the
  // duplicate alert would be silent exactly when it is first needed. Unlock on
  // the first touch anywhere, which the operator makes on the way in.
  useEffect(() => {
    const unlock = () => {
      try {
        audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)()
        if (audioCtx.state === 'suspended') audioCtx.resume()
      } catch { /* no audio on this device; vibration still fires */ }
    }
    window.addEventListener('pointerdown', unlock, { once: true })
    window.addEventListener('touchstart', unlock, { once: true })
    return () => {
      window.removeEventListener('pointerdown', unlock)
      window.removeEventListener('touchstart', unlock)
    }
  }, [])

  // The outbox drains in the background — OfflineIndicator triggers it on the
  // browser's `online` event and on tab visibility, and it is still mounted
  // here (this page hides the nav with display:none, which does not unmount
  // it). Without listening, a row scanned offline would keep saying "offline"
  // long after it had actually reached the server. A row whose outbox entry
  // has disappeared has been posted.
  useEffect(() => {
    const onOutboxChanged = async () => {
      try {
        const items = await outboxGetAll()
        const stillQueued = new Set(items.map(i => i.id))
        // Read from the ref, not from inside a setRows updater: React runs
        // updaters asynchronously, so anything captured in there is still
        // empty by the time the loop below runs.
        const justSynced = rowsRef.current.filter(r =>
          r.status === 'queued' && r.queuedId && !stillQueued.has(r.queuedId) &&
          r.lookupFailed && !r.info)
        setRows(prev => prev.map(r =>
          r.status === 'queued' && r.queuedId && !stillQueued.has(r.queuedId)
            ? { ...r, status: 'synced' }
            : r))

        // The drain resolves the product details server-side, so this page
        // never sees them and the row would keep claiming the details are
        // still to come. Fetch them back now that there is signal — but
        // bounded, because a long offline stint could otherwise fire hundreds
        // of requests the moment the wifi returns, against a 100k/day cap.
        if (!navigator.onLine) return
        for (const row of justSynced.slice(0, 10)) {
          try {
            // Bounded variant: this loop is SEQUENTIAL, so one socket that
            // connects and never answers would stall every remaining row on
            // "details to come" and never finish. The throw-vs-null distinction
            // that matters during a live scan is irrelevant here — `continue`
            // below and the catch treat both the same — so the 10s bound is
            // free of charge.
            const info = await scanLookupOrNull(row.barcode)
            if (!info) continue
            setRows(prev => prev.map(r => r.key === row.key
              ? { ...r, info, price: info.price || null, dept: info.price?.item_group || null,
                  name: info.item_name || null, lookupFailed: false }
              : r))
          } catch { /* leave the row as synced-without-detail */ }
        }
      } catch { /* the pill in the nav remains the source of truth */ }
    }
    window.addEventListener('hs:outbox-changed', onOutboxChanged)
    return () => window.removeEventListener('hs:outbox-changed', onOutboxChanged)
  }, [])

  const handleConfirm = useCallback(async (raw) => {
    const scanned = String(raw || '').trim()
    if (scanned.length < 4) return

    // Checked before the duplicate guards, deliberately: a sticker code, a
    // scanned QR/URL, letters-only garbage, or an implausibly long read
    // should still say "not a real barcode" every time it recurs, not
    // "duplicate" from the second scan on. Returns before touching
    // lastCodeRef/seenRef/createTaskRecord entirely -- there is no product
    // behind any of these, so nothing is saved and none of them occupy the
    // session's duplicate-detection state.
    if (isUrlCode(scanned) || KNOWN_STICKER_CODES.has(scanned) || hasNoDigit(scanned) || hasTooManyDigits(scanned)) {
      const now = Date.now()
      const reason = isUrlCode(scanned) ? 'url'
        : KNOWN_STICKER_CODES.has(scanned) ? 'sticker'
        : hasNoDigit(scanned) ? 'no-digit'
        : 'too-long'
      soundInvalid()
      setRows(prev => [{ key: `bad-${now}`, barcode: scanned, status: 'invalid', reason }, ...prev].slice(0, MAX_ROWS))
      setCode('')
      logEvent(`scan-invalid-${reason}`, { task: modeRef.current, code: scanned, store: storeId })
      return
    }

    // PO to Order: the cases must be a whole number before anything is saved.
    const taskType = modeRef.current
    const qty = taskType === 'O' ? Number(casesRef.current) : null
    if (taskType === 'O' && (!Number.isInteger(qty) || qty < 1 || qty > 99999)) {
      soundFailed()
      setCode('')
      setError('Cases must be a whole number (1 or more) — fix it, then scan again.')
      return
    }

    // A reduced/clearance sticker: strip "RB1" so lookup, dedup and the saved
    // barcode_no all resolve against the product's REAL code, exactly as if
    // its normal barcode had been scanned. The untouched original (with the
    // prefix) is kept in `reducedFrom` for the record's details and for the
    // on-screen tag -- never silently discarded, since that is the one clue
    // that this particular scan came off a reduced sticker rather than the
    // shelf barcode.
    const reducedMatch = REDUCED_PREFIX.exec(scanned)
    const resolveCode  = reducedMatch ? reducedMatch[1] : scanned
    const reducedFrom  = reducedMatch ? scanned : null

    const now = Date.now()
    if (resolveCode === lastCodeRef.current && now - lastAtRef.current < DUP_WINDOW_MS) {
      soundDup()
      setRows(prev => [{ key: `dup-${now}`, barcode: scanned, status: 'dup' }, ...prev].slice(0, MAX_ROWS))
      setCode('')
      // This branch returns before createTaskRecord ever runs, so it's
      // otherwise invisible to device_log_events entirely -- a store where
      // EVERY scan reads as a duplicate of the last one (not the gun's fault,
      // but its own guard doing exactly what it's for) would look identical
      // to "nothing was scanned at all" from the server's side.
      logEvent('scan-duplicate', { task: taskType, code: scanned, store: storeId })
      return
    }

    // Already recorded earlier in this session -- a genuine repeat, not a
    // trigger echo, so it is flagged however long ago (or however many scans
    // ago) the first one was. Same treatment as the echo guard: show the amber
    // Duplicate row, sound the duplicate tone, and do NOT save it again. The
    // operator can still deliberately re-record it after an Undo, which clears
    // the barcode from seenRef.
    if (seenRef.current.has(resolveCode)) {
      soundDup()
      setRows(prev => [{ key: `dup-${now}`, barcode: scanned, status: 'dup' }, ...prev].slice(0, MAX_ROWS))
      setCode('')
      logEvent('scan-duplicate', { task: taskType, code: scanned, store: storeId })
      return
    }

    lastCodeRef.current = resolveCode
    lastAtRef.current   = now

    // Armed BEFORE the request fires, not after it resolves. The old version
    // added to seenRef only on a successful response, which left a real gap on
    // slow shop wifi: scan A (request in flight), scan B, scan C, scan A again
    // -- if A's first save had not yet round-tripped, seenRef did not have A
    // yet and the repeat sailed through as a second real record. Confirmed
    // live: genuine duplicate task_records pairs (same store, same barcode,
    // seconds to minutes apart) chain-wide on 2026-09-29/30, well after the
    // session-wide duplicate guard shipped -- this in-flight race is why.
    // Reversed on a genuine failure below (never on success, since the
    // barcode should stay marked exactly as if the save had already landed).
    seenRef.current.add(resolveCode)

    const gen    = ++genRef.current
    const rowKey = `r-${now}-${gen}`
    // The row goes up before the network is touched, so the operator sees the
    // scan register immediately rather than after a round trip.
    setRows(prev => [{ key: rowKey, barcode: scanned, status: 'saving', resolveCode, qty }, ...prev].slice(0, MAX_ROWS))
    setCode('')
    setBusy(true)
    setError('')

    // ONE request per scan, not two. The Worker resolves the barcode
    // (barcode→EAN→price) server-side, inline with the insert, and returns the
    // lookup alongside the saved row -- so the slow shop-wifi link is crossed
    // once. The old flow called /scan/lookup first and /task-records second; on
    // the free plan's 100k/day ceiling that second call was pure overhead on the
    // dominant Department Check load (~99% of it, every scan costing 2 requests).
    //
    // Declared before the try so the catch can render a clean failed row.
    // Everything below is safe to run out of order: row updates are keyed by the
    // unique rowKey, and the busy spinner is gated on the generation in finally.
    let info = null, price = null, dept = null, name = null, lookupFailed = false
    try {
      const res = await createTaskRecord({
        task_type:       taskType,
        store_id:        storeId,
        ...(taskType === 'O' ? { quantity: qty } : {}),
        // product_code keeps the RAW scan (including an "RB1" reduced-sticker
        // prefix) for the audit trail — it is what the gun actually sent, which
        // is what makes a misconfigured or sticker-fed handheld detectable.
        product_code:    scanned,
        // The Worker does the barcode→EAN→price lookup server-side (one request
        // instead of two) and fills barcode_no / item_name / department / status.
        resolve_barcode: true,
        // The normalized code the Worker actually resolves and stores as
        // barcode_no. Equal to product_code for a normal scan; for a reduced
        // "RB1" sticker it is the prefix-stripped real code, exactly as the old
        // client-side lookup resolved against.
        resolve_code:    resolveCode,
        // reduced_barcode is only present when this scan came off an "RB1"
        // sticker; the Worker overlays item_group onto these details. The
        // backend's fmtDetails() renders unknown keys as a titled line, so it
        // shows as "Reduced Barcode: …" wherever a record's details display.
        ...(reducedFrom ? { details: { reduced_barcode: reducedFrom } } : {}),
        // Stamped when the trigger was pulled, not when the row reaches the
        // server. Without this an offline batch lands with every record
        // timestamped at reconnect, which misreports when the shelf was walked.
        scanned_at:      new Date(now).toISOString(),
      })
      if (res?.queued) {
        // Offline: no signal, so nothing was resolved. The queued record carries
        // resolve_barcode, so the Worker enriches it when the outbox drains, and
        // onOutboxChanged fills this row's details on reconnect. lookupFailed
        // drives the "details will fill in when back online" line.
        lookupFailed = true
      } else {
        // Online: the create response carries the lookup in the SAME shape
        // /scan/lookup returned (alt row + nested price + recovered_from), so the
        // detail table renders exactly as before. null means the barcode is
        // genuinely not in the master — the scan still saved.
        info  = res?.lookup || null
        price = info?.price || null
        dept  = info?.price?.item_group || null
        name  = info?.item_name || null
      }
      setRows(prev => prev.map(r => r.key === rowKey
        ? {
            ...r,
            status:   res?.queued ? 'queued' : 'saved',
            id:       res?.queued ? null : res?.id,
            // The outbox id, so Undo can pull a not-yet-synced scan back out
            // of the queue instead of reaching past it to an older record.
            queuedId: res?.queued ? res.id : null,
            dept, name, info, price, lookupFailed, reducedFrom,
          }
        : r))
      // seenRef already has resolveCode -- armed before the request fired, see
      // above. Queued counts as recorded too: it will reach the server on
      // reconnect, so scanning it again would double it just the same.
      //
      // Queued and saved both resolve here without throwing -- see soundQueued
      // above for why they must not sound/feel the same.
      if (res?.queued) soundQueued(); else soundSaved()
      // Back to the default for the next product.
      if (taskType === 'O') setCases('1')
    } catch (e) {
      setRows(prev => prev.map(r => r.key === rowKey ? { ...r, status: 'failed', dept: null, name: null, info: null, price: null, lookupFailed: false } : r))
      setError(e?.message || 'Could not save')
      soundFailed()
      // The duplicate window was armed before the request went out, so without
      // this a genuine failure permanently blocks a retry: seenRef would still
      // claim the barcode was recorded, and a re-scan would be refused as
      // "Already scanned — not saved again" when in fact nothing was saved.
      // undoLast clears the same two (plus seenRef) for exactly the same
      // reason -- a row that never saved must leave no trace in any guard.
      //
      // Only the newest scan may disarm the guards. Saves can complete out of
      // order, so an older failure must not strip the duplicate protection a
      // newer scan has since armed — that would let a stray second
      // trigger-pull through. Comparing the generation rather than the barcode
      // is what makes this exact: two scans of the SAME code would compare
      // equal by value and the older one would still clear the newer's guard.
      if (gen === genRef.current) {
        lastCodeRef.current = ''
        lastAtRef.current   = 0
        seenRef.current.delete(resolveCode)
      }
    } finally {
      // Only the newest scan owns the spinner. Clearing it unconditionally
      // would switch off the indicator for a scan that is still in flight.
      if (gen === genRef.current) setBusy(false)
    }
  }, [storeId])

  // Undo replaces the confirmation step, so it has to be the easiest thing on
  // the page to hit — one big target, not a small per-row control on a screen
  // whose touch digitiser is unreliable.
  const undoLast = async () => {
    // Stop at the FIRST row that actually recorded something, whatever state
    // it is in. Searching past one for a deletable record is how you end up
    // silently deleting an older, already-synced scan while the operator
    // believes they undid the last one.
    const target = rows.find(r => ['saved', 'queued', 'synced'].includes(r.status))
    if (!target) return
    if (target.status === 'synced') {
      // Queued offline, then synced in the background — the server gave the id
      // to the outbox drain, not to this page, so there is nothing here to
      // delete against. Say so rather than deleting the wrong thing.
      setError('Already synced — remove it from HO Tasks.')
      return
    }
    const previousStatus = target.status
    setRows(prev => prev.map(r => r.key === target.key ? { ...r, status: 'undoing' } : r))
    try {
      if (previousStatus === 'queued') await outboxRemove(target.queuedId)
      else                             await deleteTaskRecord(target.id)
      // Drop the undone row and the notices above it — duplicates and failures,
      // which never saved. Leaving a "Duplicate" line sitting on top after an
      // undo reads as if the undo did not work.
      //
      // Rows still in 'saving' are the exception and must be KEPT: they are
      // live scans whose createTaskRecord is still in flight, and they will
      // commit. Dropping them removes the only key the completion handler can
      // match on, so the record lands on the server with nothing on screen to
      // show for it — and no way to undo it either.
      setRows(prev => {
        const i = prev.findIndex(r => r.key === target.key)
        return [...prev.slice(0, i).filter(r => r.status === 'saving'), ...prev.slice(i + 1)]
      })
      // Undoing means the operator intends to scan that barcode again, so put
      // the page back to a genuinely clean state. The box itself must be
      // emptied: the Android IME re-commits the previous barcode after a save,
      // so it is usually still sitting there, and a re-scan of a value the box
      // already holds looks like no change at all. Then clear this page's own
      // 3s duplicate window AND ScannerInput's echo guards, or the very
      // mechanisms that swallow IME echoes will swallow the deliberate re-scan.
      setCode('')
      lastCodeRef.current = ''
      lastAtRef.current   = 0
      // Forget the undone barcode from the session dedup set, or the intended
      // re-scan would be refused as a duplicate of the scan just removed.
      // seenRef is keyed by resolveCode (the RB1-stripped code), not the raw
      // scan -- target.barcode alone would silently fail to clear a reduced-
      // sticker scan's entry, since its raw code carries the "RB1" prefix and
      // was never itself the key. Falls back to target.barcode for a row from
      // before resolveCode was stored on it, where the two are identical
      // anyway except for the reduced-sticker case.
      const seenKey = target.resolveCode || target.barcode
      if (seenKey) seenRef.current.delete(seenKey)
      setResetSignal(n => n + 1)
      tone(520, 70)
    } catch (e) {
      setRows(prev => prev.map(r => r.key === target.key ? { ...r, status: previousStatus } : r))
      setError(e?.message || 'Could not undo')
    }
  }

  // Switching mode starts a clean list: the count, the duplicate guards and Undo
  // all belong to one kind of check. Refused while a save is still in flight,
  // because clearing the rows would orphan its result.
  const switchMode = (m) => {
    if (m === mode || busy) return
    setMode(m)
    setRows([])
    setCases('1')
    setError('')
    setCode('')
    seenRef.current = new Set()
    lastCodeRef.current = ''
    lastAtRef.current   = 0
    setResetSignal(n => n + 1)
  }

  // Enter in the Cases box hands focus straight back to the scan box, so the
  // next trigger-pull lands there and not in Cases.
  const focusScanBox = () => {
    const box = document.querySelector('input.scan-input')
    if (box) { try { box.focus({ preventScroll: true }) } catch { box.focus() } }
  }

  const modeBtn = (m, label) => (
    <button
      type="button"
      onPointerDown={e => e.preventDefault()}
      onMouseDown={e => e.preventDefault()}
      onClick={() => switchMode(m)}
      style={{
        height: 28, padding: '0 10px', border: 'none', cursor: 'pointer',
        fontSize: 12.5, fontWeight: 700, whiteSpace: 'nowrap',
        background: mode === m ? 'var(--green)' : 'var(--bg-soft)',
        color: mode === m ? '#fff' : 'inherit',
      }}
    >{label}</button>
  )

  const latest = rows[0]
  // Queued scans count too. undoLast already knows how to pull one back out of
  // the outbox (its `previousStatus === 'queued'` branch), but this gate only
  // accepted status 'saved' with a server id — which a queued row never has —
  // so the button stayed disabled for the entire time a store was offline and
  // that branch was unreachable. Offline is exactly when a mis-scan is most
  // expensive to leave in, because it syncs later without anyone looking.
  const canUndo = rows.some(r => (r.status === 'saved' && r.id) ||
                                 (r.status === 'queued' && r.queuedId))

  if (!storeId) {
    return (
      <div className="card"><div className="card-body">
        <p><strong>No store selected.</strong></p>
        <p className="note">Pick a store on HO Tasks first, then come back.</p>
        <button className="btn btn-primary" onClick={() => navigate('/tasks')}>Go to HO Tasks</button>
      </div></div>
    )
  }

  return (
    <div style={{
      height: viewH ? `${viewH}px` : '100vh',
      display: 'flex', flexDirection: 'column',
      overflow: 'hidden', background: 'var(--bg)',
    }}>
      {/* Header — deliberately one thin line. Every pixel here is a pixel not
          available above the keyboard. */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px',
        background: 'var(--surface)', borderBottom: '1px solid var(--border)', flexShrink: 0,
      }}>
        {/* The ONLY way off this page — the nav, sidebar and bottom bar are
            all hidden here. The first version was a 44x25 "Exit" chip in the
            top-right corner and stores reported being stuck: about half the
            Android minimum touch target, in the hardest corner to reach, with
            a label that does not read as navigation. Now a full-height button
            on the left, where a back control is expected. */}
        <button
          type="button"
          onClick={() => navigate('/tasks')}
          aria-label="Back to HO Tasks"
          style={{
            display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0,
            height: 28, padding: '0 12px',
            border: '1px solid var(--border-strong)', borderRadius: 7,
            background: 'var(--bg-soft)', color: 'inherit',
            fontSize: 13, fontWeight: 700, cursor: 'pointer',
          }}
        >← Back</button>
        <div style={{
          display: 'flex', flexShrink: 0, overflow: 'hidden',
          border: '1px solid var(--border-strong)', borderRadius: 7,
        }}>
          {modeBtn('J', 'Dept Check')}
          {modeBtn('O', 'PO to Order')}
        </div>
        {queuedCount > 0 && (
          <span style={{
            marginLeft: 'auto', flexShrink: 0,
            background: 'var(--amber-soft)', color: 'var(--amber)',
            borderRadius: 999, padding: '2px 8px', fontSize: 11, fontWeight: 700,
          }}>{queuedCount} waiting</span>
        )}
        <span style={{
          marginLeft: queuedCount > 0 ? 8 : 'auto', fontSize: 20, fontWeight: 800, lineHeight: 1,
          fontVariantNumeric: 'tabular-nums', color: 'var(--green)',
        }}>{savedCount}</span>
      </div>

      {/* The result, directly under the header and above the scan box, because
          this is the one thing the operator actually reads. */}
      {/* One line: DEPARTMENT · Product description, truncated at the edge.
          It persists until the next scan replaces it, so the operator can look
          away, check the shelf, and look back. This also absorbs the old
          "Pull the trigger to scan." block rather than paying for a separate
          one. */}
      <div style={{
        display: 'flex', alignItems: 'center', flexShrink: 0,
        height: 52, padding: '0 10px', gap: 8,
        // Queued gets the same amber treatment as Duplicate -- both mean "this
        // did not just land on the server", and the colour is what carries
        // that when the operator glances up rather than reading the text.
        // Invalid gets red -- stronger than "not on the server yet", because
        // the action needed is different: find the product's real barcode,
        // not just rescan the same one later.
        background: latest?.status === 'invalid' ? 'var(--red-soft)'
          : (latest?.status === 'dup' || latest?.status === 'queued') ? 'var(--amber-soft)'
          : 'var(--surface-warm)',
        borderBottom: '1px solid var(--border)',
        whiteSpace: 'nowrap', overflow: 'hidden',
      }}>
        {!latest ? (
          <span className="note" style={{ fontSize: 14 }}>Pull the trigger to scan.</span>
        ) : latest.status === 'invalid' ? (
          <span style={{ fontSize: 16, fontWeight: 800, color: 'var(--red)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            ⚠ Not a real barcode
            <span className="note" style={{ fontSize: 12, fontWeight: 400, marginLeft: 8 }}>
              {invalidReasonText(latest.reason, latest.barcode)}
            </span>
          </span>
        ) : latest.status === 'dup' ? (
          <span style={{ fontSize: 18, fontWeight: 800, color: 'var(--amber)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            Already scanned
            <span className="note" style={{ fontSize: 12, fontWeight: 400, marginLeft: 8 }}>{latest.barcode} — not saved again</span>
          </span>
        ) : (
          <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>
            <span style={{
              fontSize: 20, fontWeight: 800,
              color: latest.dept ? 'var(--text)' : 'var(--text-muted)',
            }}>
              {latest.status === 'saving' ? '…' : (latest.dept || 'No department')}
            </span>
            {latest.qty != null && (
              <span style={{ fontSize: 16, fontWeight: 800, color: 'var(--green)', marginLeft: 8 }}>
                × {latest.qty} {latest.qty === 1 ? 'case' : 'cases'}
              </span>
            )}
            <span className="note" style={{ fontSize: 13, marginLeft: 8 }}>
              · {latest.name || latest.barcode}
            </span>
            {latest.status === 'queued' && (
              <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--amber)', marginLeft: 8 }}>
                ⚠ Queued — no signal
              </span>
            )}
            {latest.reducedFrom && (
              <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--blue)', marginLeft: 8 }}>
                Reduced barcode ({latest.reducedFrom})
              </span>
            )}
          </span>
        )}
      </div>

      {/* PO to Order only: the live promotion's name (Promotion Master), one
          thin line under the result, only when the product has one. */}
      {mode === 'O' && latest?.info?.promo?.promo_name && (
        <div style={{
          flexShrink: 0, padding: '2px 10px', fontSize: 12.5, background: '#fff4d6', color: '#3b2a00',
          borderBottom: '1px solid #f0c14b', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        }}>
          <strong style={{ color: '#b45309' }}>Offer:</strong> {latest.info.promo.promo_name}
        </div>
      )}

      {/* PO to Order only: cases for the NEXT scan. Default 1; whole numbers. */}
      {mode === 'O' && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0,
          padding: '6px 10px 0',
        }}>
          <label htmlFor="po-cases" style={{ fontSize: 14, fontWeight: 700 }}>Cases to order</label>
          <input
            id="po-cases"
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            value={cases}
            onChange={e => {
              const v = e.target.value.replace(/\D/g, '')
              // A barcode scanned while this box had focus arrives here as a
              // long burst of digits. Never let it become an order quantity.
              if (v.length > 4) {
                setCases('1')
                setError('That was a barcode, not cases — scan it again.')
                soundFailed()
                focusScanBox()
                return
              }
              setCases(v)
            }}
            onFocus={e => e.target.select()}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); focusScanBox() } }}
            onBlur={() => { if (!cases) setCases('1') }}
            style={{
              width: 80, height: 34, fontSize: 18, fontWeight: 800, textAlign: 'center',
              border: '2px solid var(--green)', borderRadius: 8,
            }}
          />
          <span className="note" style={{ fontSize: 12 }}>then press Enter and scan</span>
        </div>
      )}

      {/* The scan box. It has to exist and stay focused — that is the only way
          this hardware delivers a scan — but the operator never needs to read
          it, so it gets the least space. */}
      <div style={{ padding: '6px 10px 0', flexShrink: 0 }}>
        <ScannerInput
          label=""
          value={code}
          onChange={setCode}
          onConfirm={handleConfirm}
          lookupLoading={busy}
          readerId="reader-deptscan"
          placeholder="Scan"
          resetSignal={resetSignal}
          // Undo shares one small row with the camera button rather than
          // taking a full-width line of its own — every pixel here is a pixel
          // the keyboard would otherwise take.
          compactActions={
            <button
              type="button"
              // Do not take focus. On these handhelds the scanner's IME
              // delivers scans with NO visible keyboard, so the keyboard only
              // appears when something focuses the box during a user gesture —
              // Android reads that as "the user wants to type". Preventing the
              // default on pointerdown AND mousedown stops the button taking
              // focus in the first place, so nothing has to put it back.
              // pointerdown is the one that matters on touch; mousedown alone
              // was not enough, because the focus shift happens earlier in the
              // touch sequence. onClick still fires either way.
              onPointerDown={e => e.preventDefault()}
              onMouseDown={e => e.preventDefault()}
              onClick={undoLast}
              disabled={!canUndo}
              style={{
                flexShrink: 0, padding: '0 12px', borderRadius: 8, border: 'none',
                background: 'var(--red)', color: '#fff', cursor: 'pointer',
                fontSize: 13, fontWeight: 700, whiteSpace: 'nowrap',
                opacity: canUndo ? 1 : .4,
              }}
            >Undo Last Scan</button>
          }
        />
      </div>

      {/* Pinned to a single line: the strip above the keyboard is the whole
          budget, and a long error message must never push the scan box into
          the covered region. */}
      {error && (
        <div className="login-error" title={error} style={{
          margin: '0 10px 6px', fontSize: 12, flexShrink: 0,
          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        }}>{error}</div>
      )}

      {/* Detail table. Everything below here may well be behind the keyboard,
          and nothing in it is needed to keep scanning — it is for checking a
          product, so it is allowed to be wider than the screen and scroll
          sideways rather than cramming seven columns into 375px. */}
      <div style={{
        flex: 1, minHeight: 0, overflow: 'auto',
        borderTop: '1px solid var(--border-soft)', WebkitOverflowScrolling: 'touch',
      }}>
        <table style={{ borderCollapse: 'collapse', fontSize: 12, whiteSpace: 'nowrap', minWidth: '100%' }}>
          <thead>
            <tr>
              {['Product Id', 'Product Desc', ...(mode === 'O' ? ['Cases'] : []), 'Selling Price', 'Department', 'Product Status',
                'Product Active', 'Barcode Active', 'Barcode', 'Supplier']
                .map(h => (
                  <th key={h} style={{
                    position: 'sticky', top: 0, zIndex: 1,
                    background: 'var(--surface)', borderBottom: '1px solid var(--border)',
                    padding: '6px 10px', textAlign: 'left', fontSize: 11,
                    fontWeight: 700, color: 'var(--text-muted)',
                  }}>{h}</th>
                ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(r => {
              const td = {
                padding: '6px 10px', borderBottom: '1px solid var(--border-soft)',
                maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis',
              }
              // PO to Order adds a Cases column, so message cells span one more.
              const span = mode === 'O' ? 8 : 7
              // A failed SAVE must never read as a success, and this has to be
              // tested before the branches below: a row whose lookup also
              // failed would otherwise fall through and announce "Saved —
              // details will fill in when back online", and a row whose lookup
              // succeeded would render as an ordinary product line. Either way
              // the operator is told the scan is safe when it is not, while
              // savedCount quietly excludes it — the count and the table
              // disagree and nothing says which scan to redo. The error strip
              // above is no help: the next scan clears it.
              if (r.status === 'failed') {
                return (
                  <tr key={r.key}>
                    <td colSpan={span} style={{ ...td, color: 'var(--red)', fontWeight: 700 }}>
                      Not saved — scan this one again
                    </td>
                    <td style={{ ...td, fontFamily: 'monospace' }}>{r.barcode}</td>
                    <td style={td} />
                  </tr>
                )
              }
              // A known sticker code or a scanned URL, not a product barcode
              // -- never saved, so it has no r.info and must be caught before
              // the "not in the database yet" branch below, which would
              // otherwise describe it as an ordinary unmatched scan and imply
              // HO can fix it later.
              if (r.status === 'invalid') {
                return (
                  <tr key={r.key}>
                    <td colSpan={span} style={{ ...td, color: 'var(--red)', fontWeight: 700 }}>
                      {r.reason === 'url'
                        ? "Not a real barcode — that's a website link, scan the product's own barcode"
                        : r.reason === 'no-digit'
                        ? "Not a real barcode — no digits in it, scan the product's own barcode"
                        : r.reason === 'too-long'
                        ? "Not a real barcode — too long, scan the product's own barcode"
                        : "Not a real barcode — scan the product's own barcode instead"}
                    </td>
                    <td style={{ ...td, fontFamily: 'monospace' }}>{r.barcode}</td>
                    <td style={td} />
                  </tr>
                )
              }
              // Nothing came back from the lookup: the barcode is not in the
              // database yet. Show the barcode and say so — the operator has
              // done nothing wrong and the scan is still saved.
              if (r.status !== 'dup' && !r.info) {
                return (
                  <tr key={r.key}>
                    <td colSpan={span} style={{ ...td, color: 'var(--amber)', fontWeight: 600 }}>
                      {r.status === 'saving' ? 'Looking up…'
                        // No signal, so we never got to ask. The product may be
                        // perfectly well known — the details fill in on sync.
                        : r.status === 'synced' ? 'Synced — details on HO Tasks'
                        : r.lookupFailed ? 'Saved — details will fill in when back online'
                        : 'HO will update it soon'}
                    </td>
                    <td style={{ ...td, fontFamily: 'monospace' }}>{r.barcode}</td>
                    <td style={td} />
                  </tr>
                )
              }
              if (r.status === 'dup') {
                return (
                  <tr key={r.key} style={{ opacity: .6 }}>
                    <td colSpan={span} style={{ ...td, color: 'var(--amber)' }}>Duplicate — not saved again</td>
                    <td style={{ ...td, fontFamily: 'monospace' }}>{r.barcode}</td>
                    <td style={td} />
                  </tr>
                )
              }
              return (
                <tr key={r.key}>
                  <td style={{ ...td, fontFamily: 'monospace' }}>{r.info.ean_barcode || '—'}</td>
                  <td style={td} title={r.info.item_name || ''}>{r.info.item_name || '—'}</td>
                  {mode === 'O' && (
                    <td style={{ ...td, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{r.qty ?? '—'}</td>
                  )}
                  <td style={{ ...td, fontVariantNumeric: 'tabular-nums' }}>{euro(r.price?.sale_rate)}</td>
                  <td style={{ ...td, fontWeight: 700 }}>{r.price?.item_group || '—'}</td>
                  <td style={td}>{r.price?.product_type || '—'}</td>
                  <td style={td}>{activeYesNo(r.info.item_status)}</td>
                  <td style={td}>{activeYesNo(r.info.barcode_status)}</td>
                  {/* Show the corrected barcode, and flag that it was
                      corrected — a silent fix would hide a device that needs
                      its check-digit setting turned back on. Same idea for a
                      reduced sticker: the code actually used for the lookup,
                      flagged so it's clear it came off a reduced sticker
                      rather than the shelf barcode. */}
                  <td style={{ ...td, fontFamily: 'monospace' }}>
                    {r.info.recovered_from ? r.info.barcode_no : r.barcode}
                    {r.info.recovered_from && (
                      <span title={`Gun sent ${r.info.recovered_from} — check digit restored`}
                            style={{ marginLeft: 6, color: 'var(--amber)', fontWeight: 700 }}>+chk</span>
                    )}
                    {r.reducedFrom && (
                      <span title={`Scanned as ${r.reducedFrom} — a reduced/clearance sticker`}
                            style={{ marginLeft: 6, color: 'var(--blue)', fontWeight: 700 }}>+RB</span>
                    )}
                  </td>
                  <td style={td} title={supplierOf(r.info)}>{supplierOf(r.info) || '—'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
