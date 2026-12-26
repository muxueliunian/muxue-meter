// muxue-meter: TPS, token usage and API-equivalent cost for Claude Code.
//
// Data flow: turn.step (streaming) -> record tokens + generation time ->
// per-session doc in $.store ("s:<sessionId>") -> aggregated for the band and the pane.
// Each session writes only its own key, so concurrent sessions never overwrite each other.

import { PRICES } from './prices.js'

const KEEP_DAYS = 40

// Update check. The installed version is read from this plugin's own plugin.json; UPDATE_URL is
// the same file on the default branch of the published repo. At most one check per UPDATE_EVERY
// across all sessions (the last result is shared through $.store). Empty UPDATE_URL: no check.
const UPDATE_URL = 'https://raw.githubusercontent.com/muxueliunian/muxue-meter/main/.claude-plugin/plugin.json'
const UPDATE_EVERY = 6 * 3600000
const MIN_TPS_MS = 200
const MIN_TPS_TOKENS = 20
// Faster than any model streams: a reading above it is a timing glitch, not a speed.
const MAX_TPS = 1000

// Quota estimate. The engine reports how full each rate-limit window is (percentUsed) and when it
// resets; the value recorded between two readings of a window divided by the points its fill rose
// gives the window's size in API-equivalent dollars. Usage is kept in BUCKET_MS buckets per
// account so the span between readings can be cut out; buckets older than the longest window are
// dropped. Below MIN_PCT points the rise is too coarse to divide by, and the last good estimate is
// shown instead.
export const BUCKET_MS = 5 * 60000
const WINDOWS = { five_hour: 5 * 3600000, seven_day: 7 * 86400000 }
const BUCKET_KEEP_MS = WINDOWS.seven_day + 86400000
const MIN_PCT = 5
export const EST_V = 2 // the way of estimating a saved estimate was made in; raised when an old one is no longer good

// Writes. The engine keeps the whole store in one file and rewrites it on every set; a crash or
// power cut soon after a write can leave that file zero-filled, and the engine then refuses every
// $.store call until the file is removed. So a session writes its doc at most every FLUSH_MS, and
// two copies of the whole store are kept in files of the plugin's own, the older one overwritten
// at most every BACKUP_EVERY: written seldom, a copy has long reached the disk when the store breaks.
const FLUSH_MS = 30000
const BACKUP_EVERY = 30 * 60000
const BACKUP_CHECK = 5 * 60000

// Prices are looked up by the exact version in the model id ("claude-opus-4-5-20251101" is opus-4-5):
// a version PRICES does not list shows as unpriced instead of borrowing an older one's price.
// Fast mode is recorded as "<model>@fast", and a request whose prompt (input + cache read + cache
// write) is over the model's `long` limit as "<model>@long".
const priceEntry = (id) => {
  const m = /claude-([a-z]+-\d+)(?:-(\d{1,2}))?(?!\d)/.exec(id)
  return m ? PRICES[m[2] && m[2] !== '0' ? m[1] + '-' + m[2] : m[1]] : undefined
}
const priceOf = (model) => {
  const [id, tier] = model.split('@')
  const p = priceEntry(id)
  if (tier === 'long') return p?.long?.price
  if (tier === 'fast') return p?.fast
  return tier ? undefined : p?.std
}
export const modelKey = (model, usage) => {
  if (usage.speed === 'fast') return model + '@fast'
  const prompt =
    (usage.input_tokens || 0) + (usage.cache_read_input_tokens || 0) + (usage.cache_creation_input_tokens || 0)
  const long = priceEntry(model)?.long
  return long && prompt > long.over ? model + '@long' : model
}
export const rowUsd = (model, r) => {
  const p = priceOf(model)
  if (!p) return 0
  const c1 = r.c1 || 0
  return (r.i * p[0] + r.o * p[1] + (r.cw - c1) * p[2] + r.cr * p[3] + c1 * p[4]) / 1e6
}

// ---- formatting -------------------------------------------------------------------------

const fmtTok = (n) => {
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B'
  if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K'
  return String(Math.round(n))
}
const fmtExact = (n) => Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
const fmtUsd = (v) => (v >= 100 ? '$' + v.toFixed(0) : '$' + v.toFixed(2))
const fmtPct = (v) => (v * 100).toFixed(2) + '%'
const shortModel = (m) => m.replace(/^claude-/, '')

// ---- state ------------------------------------------------------------------------------

// Tokens: i uncached input, o output, cr cache read, cw cache write, c1 the part of cw written for an
// hour (see cacheTtl); n requests; gms and gtok the time and tokens the speed is measured over.
const emptyRow = () => ({ i: 0, o: 0, cr: 0, cw: 0, c1: 0, n: 0, gms: 0, gtok: 0 })
const emptyTotals = () => ({ ...emptyRow(), usd: 0 })
// Two { model: row } maps, and two bucket cells, added together.
const sumRows = (x, y) => {
  const out = { ...x }
  for (const [m, r] of Object.entries(y)) {
    const t = out[m] || emptyRow()
    out[m] = Object.fromEntries(Object.keys(emptyRow()).map((k) => [k, (t[k] || 0) + (r[k] || 0)]))
  }
  return out
}
const sumCell = (x, y) => ({
  u: (x.u || 0) + (y.u || 0),
  ...(x.x || y.x ? { x: 1 } : {}),
  ...(x.s && y.s ? { s: [...x.s, ...y.s] } : {}),
})

let sid = null // current session id
// This session: days[day][acct][model] = row; b[bucket][acct] = { u: usd, x: 1 if a model had no
// price, s: [[time, usd], ...], what u is made of, while an estimate may have to cut the bucket (see
// dropSpends) }; rl[acct][kind] = { p: percentUsed, r: resetsAt ms, at }, the latest reading, at the
// time it was true (see readingTime); base[acct][kind] = this session's first reading of that window;
// est[acct][kind] = { q, r, at, d }, the last estimate made. src (beside them): where the session's
// account came from, 'env' or 'file' (see readAccount).
const emptyDoc = () => ({ days: {}, b: {}, rl: {}, base: {}, est: {} })
let doc = emptyDoc()
let lastTurnAcct = null // account of the last recorded response: the rate-limit readings are its
let others = {} // other sessions, as last read from the store
let cfg = { names: {}, hints: {}, range: '7', acct: 'all', exact: false, lang: 'auto' } // see normCfg
let curAcct = 'unknown'
let acctReadAt = 0
let lastFlush = 0
let flushTimer = null
let lastFullRefresh = 0
let storeErr = null // why the last $.store call failed, or null while the store works
let docLoaded = false // this session's saved doc has been read (see loadDoc)
let answered = false // a response has been recorded since the plugin was loaded
let lastAnswer = null // { heard, end }: when the last finished response began and ended

// UI state lives in $.state so a hot reload keeps it (module variables start over).
// Declared in types/index.d.ts. A read while drawing subscribes the drawing to the value.
const S_VIEW = { plugin: 'muxue-meter', key: 'view' }
const S_EDITING = { plugin: 'muxue-meter', key: 'editingName' }
const S_TPS = { plugin: 'muxue-meter', key: 'tps' }
const S_TAB = { plugin: 'muxue-meter', key: 'tab' }
const S_ATIS = { plugin: 'muxue-meter', key: 'atis' }

// ---- helpers that touch the mods API ----------------------------------------------------

async function today($) {
  const d = new Date(await $.clock.now())
  return dayKey(d)
}
function dayKey(d) {
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
}

// Accounts are identified by a short hash of their uuid; the uuid itself is never stored.
// The desktop app passes the session's account in CLAUDE_CODE_ACCOUNT_UUID and never updates
// ~/.claude.json, which only follows the CLI's own /login; so the env var wins and the file is
// the fallback for plain CLI sessions. A CLI started with CLAUDE_CONFIG_DIR (one login per
// directory) keeps its .claude.json there instead. Falls back to 'unknown' when neither can be read.
async function hashId(uuid) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(uuid))
  return Array.from(new Uint8Array(buf))
    .slice(0, 4)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}
// "alice@example.com" -> "al…@example.com": enough to tell accounts apart at a glance.
const maskEmail = (email) => {
  const at = email.indexOf('@')
  return at > 0 ? email.slice(0, Math.min(2, at)) + '…' + email.slice(at) : ''
}
// The CLI's config directory and its .claude.json: CLAUDE_CONFIG_DIR, else ~/.claude and ~/.claude.json.
async function configPaths($) {
  const dir = await $.env.get('CLAUDE_CONFIG_DIR')
  if (dir) {
    const d = dir.replace(/\\/g, '/').replace(/\/+$/, '')
    return { dir: d, json: d + '/.claude.json' }
  }
  const home = (await $.env.get('USERPROFILE')) || (await $.env.get('HOME'))
  return home ? { dir: home + '/.claude', json: home + '/.claude.json' } : null
}
async function readCliAccount($) {
  try {
    const paths = await configPaths($)
    if (!paths) return null
    const a = JSON.parse(await $.fs.read(paths.json))?.oauthAccount
    return a?.accountUuid ? { uuid: a.accountUuid, email: a.emailAddress || '' } : null
  } catch {
    return null
  }
}
async function readAccount($) {
  try {
    const uuid = await $.env.get('CLAUDE_CODE_ACCOUNT_UUID')
    if (uuid) return { id: await hashId(uuid), hint: maskEmail((await $.env.get('CLAUDE_CODE_USER_EMAIL')) || ''), src: 'env' }
    const cli = await readCliAccount($)
    if (cli) return { id: await hashId(cli.uuid), hint: maskEmail(cli.email), src: 'file' }
  } catch {}
  return { id: 'unknown', hint: '', src: null }
}
// Remembers the masked e-mail of the session's account and of the CLI's account, so each
// shows up under a recognisable label even before it has been renamed.
async function learnHints($) {
  const found = [await readAccount($)]
  const cli = await readCliAccount($)
  if (cli) found.push({ id: await hashId(cli.uuid), hint: maskEmail(cli.email) })
  const fresh = found.filter(({ id, hint }) => id !== 'unknown' && hint && cfg.hints[id] !== hint)
  if (fresh.length) {
    await updateCfg($, (c) => {
      for (const { id, hint } of fresh) c.hints[id] = hint
      return c
    })
  }
}
async function currentAccount($) {
  const now = await $.clock.now()
  if (now - acctReadAt > 5000) {
    const a = await readAccount($)
    curAcct = a.id
    acctReadAt = now
    // ~/.claude.json can name another account than the CLI's credentials: see acctFixes.
    if (sid && a.src && doc.src !== a.src) {
      doc.src = a.src
      dataVersion++
      scheduleFlush($)
    }
  }
  return curAcct
}

// Every $.store call goes through these: a rejection is kept in storeErr for the band to show,
// and the next call that succeeds clears it.
async function stored($, call) {
  try {
    const v = await call()
    if (storeErr) {
      storeErr = null
      $.ui.invalidate('ui.render')
    }
    return v
  } catch (err) {
    const msg = String(err?.message || err)
    if (storeErr !== msg) {
      storeErr = msg
      $.ui.invalidate('ui.render')
    }
    throw err
  }
}
const storeGet = ($, key) => stored($, () => $.store.get(key))
const storeSet = ($, key, value) => stored($, () => $.store.set(key, value))
const storeDelete = ($, key) => stored($, () => $.store.delete(key))
const storeKeys = ($) => stored($, () => $.store.keys())

async function ensureSession($) {
  const id = await $.session.id()
  if (id === sid) return
  sid = id
  lastTurnAcct = null
  doc = emptyDoc()
  docLoaded = false
  dataVersion++
  await loadDoc($)
}
// Reads this session's saved doc. While the store cannot be read the session records into an
// empty doc; once it can (restored from a copy first, if it was wiped), the saved doc is read and
// what was recorded meanwhile is added to it. Until then nothing is written over the saved doc.
async function loadDoc($) {
  await keepStore($)
  const saved = await storeGet($, 's:' + sid)
  if (saved && saved.days) {
    const src = doc.src || (saved.src === 'env' || saved.src === 'file' ? saved.src : undefined)
    doc = mergeDoc(saved, doc)
    if (src) doc.src = src
  }
  docLoaded = true
  dataVersion++
}
// A saved doc with what was recorded since added: tokens and value summed, the newer latest
// reading and estimate, and the saved first reading of a window (a new window's, from the later).
function mergeDoc(saved, since) {
  const out = emptyDoc()
  for (const k of Object.keys(out)) if (saved[k] && typeof saved[k] === 'object') out[k] = { ...saved[k] }
  for (const [day, byAcct] of Object.entries(since.days)) {
    const d = (out.days[day] = { ...(out.days[day] || {}) })
    for (const [a, models] of Object.entries(byAcct)) d[a] = d[a] ? sumRows(d[a], models) : models
  }
  for (const [k, byAcct] of Object.entries(since.b)) {
    const c = (out.b[k] = { ...(out.b[k] || {}) })
    for (const [a, cell] of Object.entries(byAcct)) c[a] = c[a] ? sumCell(c[a], cell) : cell
  }
  for (const f of ['rl', 'base', 'est']) {
    for (const [a, byKind] of Object.entries(since[f])) {
      const m = (out[f][a] = { ...(out[f][a] || {}) })
      for (const [kind, v] of Object.entries(byKind)) {
        const s = m[kind]
        if (!s || (f === 'base' ? !sameWindow(s, v) : (v?.at || 0) > (s.at || 0))) m[kind] = v
      }
    }
  }
  return out
}

async function flush($) {
  if (!sid) return
  if (!docLoaded) await loadDoc($)
  lastFlush = await $.clock.now()
  const old = Math.floor((lastFlush - BUCKET_KEEP_MS) / BUCKET_MS)
  for (const k of Object.keys(doc.b)) if (Number(k) < old) delete doc.b[k]
  dropSpends(lastFlush)
  await storeSet($, 's:' + sid, { upd: lastFlush, ...doc })
}
// An estimate cuts only the buckets that hold a reading, so the single spends are kept for those and
// for the last hour (another session's reading may still turn up there); elsewhere the sum will do.
function dropSpends(now) {
  const cut = new Set()
  for (const s of [...Object.values(others), doc]) {
    for (const f of [s.base, s.rl]) {
      for (const byKind of Object.values(f || {})) for (const v of Object.values(byKind)) cut.add(Math.floor(v.at / BUCKET_MS))
    }
  }
  for (const [k, byAcct] of Object.entries(doc.b)) {
    if ((Number(k) + 1) * BUCKET_MS > now - 3600000 || cut.has(Number(k))) continue
    for (const cell of Object.values(byAcct)) delete cell.s
  }
}
// Write at most every FLUSH_MS, and always once more after the last change.
function scheduleFlush($) {
  if (flushTimer) return
  flushTimer = $.clock.after(FLUSH_MS, async () => {
    flushTimer = null
    try {
      await flush($)
    } catch {}
  })
}

// cfg is shared by every session. A change re-reads the stored copy and applies only itself,
// so two sessions never undo each other's edits (a rename in one, a range change in another).
const CFG_DEFAULTS = { names: {}, hints: {}, range: '7', acct: 'all', exact: false, lang: 'auto' }
const normCfg = (c) => ({ ...CFG_DEFAULTS, ...(c || {}), names: { ...(c?.names || {}) }, hints: { ...(c?.hints || {}) } })
async function updateCfg($, fn) {
  const saved = await storeGet($, 'cfg')
  cfg = normCfg(fn(normCfg(saved && typeof saved === 'object' ? saved : cfg)))
  $.ui.invalidate('ui.render')
  await storeSet($, 'cfg', cfg)
}
async function loadCfg($) {
  const saved = await storeGet($, 'cfg')
  cfg = normCfg(saved && typeof saved === 'object' ? saved : null)
  $.ui.invalidate('ui.render')
}

// Other sessions' docs. A quick pass re-reads only new sessions and those active in the last
// ACTIVE_MS (an idle session's doc does not change); a full pass every FULL_MS, or on the
// Refresh button, re-reads everything and drops docs older than KEEP_DAYS.
const ACTIVE_MS = 10 * 60000
const FULL_MS = 5 * 60000
async function refreshOthers($, full = false) {
  const keys = await storeKeys($)
  const now = await $.clock.now()
  if (now - lastFullRefresh > FULL_MS) full = true
  if (full) lastFullRefresh = now
  const next = {}
  for (const k of keys) {
    if (!k.startsWith('s:') || k === 's:' + sid) continue
    const cached = others[k]
    if (!full && cached && now - (cached.upd || 0) > ACTIVE_MS) {
      next[k] = cached
      continue
    }
    const v = await storeGet($, k)
    if (!v || !v.days) continue
    if (now - (v.upd || 0) > KEEP_DAYS * 86400000) {
      await storeDelete($, k)
      continue
    }
    next[k] = v
  }
  others = next
  dataVersion++
  $.ui.invalidate('ui.render')
}

// ---- migration --------------------------------------------------------------------------
// Until 0.4.0 the plugin was called usage-panel, and the host keeps one store per plugin name:
// copy the old store's keys in once, never overwriting a key this store already has.

async function migrateStore($) {
  if (await storeGet($, 'migrated')) return
  try {
    const dir = (await configPaths($)).dir + '/plugins/store'
    const have = new Set(await storeKeys($))
    for (const f of await $.fs.list(dir)) {
      if (f.kind !== 'file' || !/^usage-panel_.*\.json$/.test(f.name)) continue
      const old = JSON.parse(await $.fs.read(dir + '/' + f.name))
      for (const [k, v] of Object.entries(old || {})) {
        if (!have.has(k)) await storeSet($, k, v)
      }
    }
  } catch {}
  await storeSet($, 'migrated', true)
}

// ---- backup -----------------------------------------------------------------------------
// Two copies of the whole store in <config dir>/muxue-meter-backup/, outside the engine's own
// folders. A store without 'migrated' is new, or was wiped when its broken file was removed:
// before anything else reads it, and before any copy is taken of it, it gets back what the newest
// good copy holds.

async function backupPaths($) {
  const p = await configPaths($)
  return p ? [1, 2].map((n) => p.dir + '/muxue-meter-backup/store-' + n + '.json') : []
}
async function readBackup($, path) {
  try {
    const b = JSON.parse(await $.fs.read(path))
    return b && b.v === 1 && typeof b.at === 'number' && b.data && typeof b.data === 'object' ? b : null
  } catch {
    return null
  }
}

// Restores a wiped store from the newest good copy, then runs the migration; true when a copy was
// restored. What the store has gained since stays: a session's doc keeps the newer of the two,
// cfg the copy's settings with the names and hints written since added.
async function ensureStore($) {
  const keys = await storeKeys($)
  if (keys.includes('migrated')) return false
  const copies = []
  for (const path of await backupPaths($)) copies.push(await readBackup($, path))
  const bak = copies.filter(Boolean).sort((a, b) => b.at - a.at)[0]
  if (bak) {
    for (const [k, v] of Object.entries(bak.data)) {
      const cur = keys.includes(k) ? await storeGet($, k) : undefined
      if (cur === undefined) {
        await storeSet($, k, v)
      } else if (k === 'cfg') {
        const b = normCfg(v)
        const c = normCfg(cur)
        await storeSet($, k, { ...b, names: { ...b.names, ...c.names }, hints: { ...b.hints, ...c.hints } })
      } else if (k.startsWith('s:') && (v?.upd || 0) > (cur?.upd || 0)) {
        await storeSet($, k, v)
      }
    }
  }
  await migrateStore($)
  return !!bak
}
// ensureStore for a running session: a restored cfg replaces the one in memory.
async function keepStore($) {
  if (await ensureStore($)) await loadCfg($)
}
// Every 15 s: a store wiped meanwhile is restored, this session's saved doc read if it could not
// be yet, and the other sessions read again.
async function refreshTick($) {
  if (sid && !docLoaded) await loadDoc($)
  else await keepStore($)
  await refreshOthers($)
}

// Takes a copy once the newer one is BACKUP_EVERY old, over the older or a broken one, so the other
// always holds the last good copy; never of a wiped store, nor of one that cannot be read.
async function backupIfDue($) {
  await keepStore($)
  const paths = await backupPaths($)
  if (!paths.length) return
  const now = await $.clock.now()
  const copies = []
  for (const path of paths) copies.push(await readBackup($, path))
  if (copies.some((b) => b && now - b.at < BACKUP_EVERY)) return
  const data = {}
  for (const k of await storeKeys($)) data[k] = await storeGet($, k)
  const broken = copies.findIndex((b) => !b)
  const slot = broken >= 0 ? broken : copies[0].at <= copies[1].at ? 0 : 1
  await $.fs.write(paths[slot], JSON.stringify({ v: 1, at: now, data }))
}

// ---- update check -----------------------------------------------------------------------

let version = null // installed version, from plugin.json
let latest = null // published version newer than the installed one, or null

// "1.2.10" > "1.2.9"; a pre-release suffix is ignored.
const newer = (a, b) => {
  const pa = String(a).split('-')[0].split('.').map(Number)
  const pb = String(b).split('-')[0].split('.').map(Number)
  for (let k = 0; k < 3; k++) {
    if ((pa[k] || 0) !== (pb[k] || 0)) return (pa[k] || 0) > (pb[k] || 0)
  }
  return false
}

// The command the card shows for an update, for the person to copy and run themselves.
const updateCommand = ($) => 'git -C "' + $.plugin.root + '" pull --ff-only'

async function checkUpdate($) {
  if (!UPDATE_URL) return
  if (!version) {
    version = JSON.parse(await $.fs.read($.plugin.root + '/.claude-plugin/plugin.json'))?.version || null
    if (!version) return
  }
  const now = await $.clock.now()
  let saved = await storeGet($, 'upd')
  if (!saved || now - (saved.at || 0) > UPDATE_EVERY) {
    // Record the attempt first, so a failing or offline check is not retried by every session.
    saved = { at: now, version: saved?.version || null }
    try {
      const res = await $.http.fetch(UPDATE_URL)
      if (res.ok) saved.version = JSON.parse(res.text)?.version || null
    } catch {}
    await storeSet($, 'upd', saved)
  }
  const next = saved.version && newer(saved.version, version) ? saved.version : null
  if (next !== latest) {
    latest = next
    $.ui.invalidate('ui.render')
  }
}

// ---- cache lifetime ---------------------------------------------------------------------
// A cache write costs more when it is kept for an hour than for five minutes. The response says how
// much was written for each; should the engine not pass that on, it follows from what Claude Code asks
// for, in its order (code.claude.com/docs/en/prompt-caching): the variable that forces 5m, the main
// conversation's or the subagents' own variable, their setting, the variable that asks for 1h, and the
// default, 1h only for the main conversation of a subscription within its plan. Read again for every
// request, so a changed setting counts from the next one. A lifetime set in one subagent's own file
// (experimental.cacheTtl) is not seen here.

const isOn = (v) => /^(1|true|yes|on)$/i.test(v || '')
async function cacheTtl($, isSub) {
  if (isOn(await $.env.get('FORCE_PROMPT_CACHING_5M'))) return '5m'
  let settings = {}
  try {
    settings = (await $.settings.read()) || {}
  } catch {}
  const asked = isSub
    ? [await $.env.get('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL'), settings.subagentPromptCacheTtl]
    : [await $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL'), settings.promptCacheTtl]
  const ttl = asked.find((v) => v === '5m' || v === '1h')
  if (ttl) return ttl
  if (isOn(await $.env.get('ENABLE_PROMPT_CACHING_1H'))) return '1h'
  return !isSub && (await withinPlan($, settings)) ? '1h' : '5m'
}
// Whether requests are paid by a subscription's plan: it has rate-limit windows, none of them full (past
// that they draw on usage credits). Before the first response there is no reading to go by: then an
// account is taken for a subscription's unless an API key or another provider is set up.
async function withinPlan($, settings) {
  const windows = ((await $.session.usage()).rateLimits || []).filter((w) => WINDOWS[w.kind])
  if (windows.length) {
    const now = await $.clock.now()
    return !windows.some((w) => w.percentUsed >= 100 && Date.parse(w.resetsAt || '') > now)
  }
  if (answered || settings.apiKeyHelper) return false
  const other =
    (await $.env.get('ANTHROPIC_API_KEY')) ||
    (await $.env.get('ANTHROPIC_AUTH_TOKEN')) ||
    (await $.env.get('CLAUDE_CODE_USE_BEDROCK')) ||
    (await $.env.get('CLAUDE_CODE_USE_VERTEX')) ||
    (await $.env.get('CLAUDE_CODE_USE_FOUNDRY'))
  return !other && (await currentAccount($)) !== 'unknown'
}
async function hourWrites($, usage, isSub) {
  const cw = usage.cache_creation_input_tokens || 0
  if (!cw) return 0
  const told = usage.cache_creation?.ephemeral_1h_input_tokens
  if (typeof told === 'number') return Math.min(told, cw)
  return (await cacheTtl($, isSub)) === '1h' ? cw : 0
}

// ---- recording --------------------------------------------------------------------------

async function record($, model, usage, gen, isSub) {
  if (!usage) return
  await ensureSession($)
  const day = await today($)
  // Read afresh, not from the 5-second cache: right after a /login the response, and the
  // rate-limit readings that follow it, belong to the new account.
  acctReadAt = 0
  const acct = await currentAccount($)
  const spent = {
    i: usage.input_tokens || 0,
    o: usage.output_tokens || 0,
    cr: usage.cache_read_input_tokens || 0,
    cw: usage.cache_creation_input_tokens || 0,
    c1: await hourWrites($, usage, isSub),
    n: 1,
  }
  answered = true
  const now = await $.clock.now()
  const byAcct = (doc.days[day] ||= {})
  const byModel = (byAcct[acct] ||= {})
  const row = (byModel[model] ||= emptyRow())
  for (const [k, v] of Object.entries(spent)) row[k] = (row[k] || 0) + v
  if (acct !== 'unknown') {
    const bucket = (doc.b[Math.floor(now / BUCKET_MS)] ||= {})
    const cell = (bucket[acct] ||= { u: 0, s: [] })
    const usd = rowUsd(model, spent)
    cell.u += usd
    // A cell from before 0.7.11 has no list, and one that held only the newer spends would pass for all.
    cell.s?.push([now, usd])
    if (!priceOf(model)) cell.x = 1
    lastTurnAcct = acct
  }
  const out = usage.output_tokens || 0
  if (gen && gen.ms >= MIN_TPS_MS && out >= MIN_TPS_TOKENS && out / (gen.ms / 1000) <= MAX_TPS) {
    row.gms += gen.ms
    row.gtok += usage.output_tokens
    await $.state.set(S_TPS, { value: usage.output_tokens / (gen.ms / 1000), model })
  }
  dataVersion++
  scheduleFlush($)
  $.ui.invalidate('ui.render')
}

// ---- aggregation ------------------------------------------------------------------------

function lastDays(n, now) {
  const out = new Set()
  for (let k = 0; k < n; k++) out.add(dayKey(new Date(now - k * 86400000)))
  return out
}

// range: number of days. acctSel: 'all' or an account hash.
// Recomputed only when the data, the day or the arguments change: a render calls it a few times.
let dataVersion = 0
const aggMemo = new Map()
function aggregate(range, acctSel, now) {
  const key = range + '|' + acctSel + '|' + dayKey(new Date(now)) + '|' + shownAcct() + '|' + dataVersion
  if (!aggMemo.has(key)) {
    if (aggMemo.size > 20) aggMemo.clear()
    aggMemo.set(key, aggregateNow(range, acctSel, now))
  }
  return aggMemo.get(key)
}
function aggregateNow(range, acctSel, now) {
  const days = lastDays(range, now)
  const tot = emptyTotals()
  const byModel = {}
  const byDay = {}
  const accts = new Set()
  for (const s of allDocs()) {
    for (const [day, byAcct] of Object.entries(s.days || {})) {
      for (const [acct, models] of Object.entries(byAcct)) {
        accts.add(acct)
        if (!days.has(day)) continue
        if (acctSel !== 'all' && acct !== acctSel) continue
        for (const [model, r] of Object.entries(models)) {
          const usd = rowUsd(model, r)
          if (!priceOf(model)) tot.unpriced = true
          const m = (byModel[model] ||= emptyTotals())
          for (const t of [tot, m]) {
            t.i += r.i
            t.o += r.o
            t.cr += r.cr
            t.cw += r.cw
            t.n += r.n
            t.gms += r.gms
            t.gtok += r.gtok
            t.usd += usd
          }
          byDay[day] = (byDay[day] || 0) + usd
        }
      }
    }
  }
  // The current account is listed even before it has recorded anything.
  const cur = shownAcct()
  if (cur !== 'unknown') accts.add(cur)
  return { tot, byModel, byDay, accts: [...accts].sort() }
}

function sessionTotals() {
  const t = emptyTotals()
  for (const byAcct of Object.values(doc.days)) {
    for (const models of Object.values(byAcct)) {
      for (const [model, r] of Object.entries(models)) {
        if (!priceOf(model)) t.unpriced = true
        t.i += r.i
        t.o += r.o
        t.cr += r.cr
        t.cw += r.cw
        t.n += r.n
        t.gms += r.gms
        t.gtok += r.gtok
        t.usd += rowUsd(model, r)
      }
    }
  }
  return t
}

// ---- quota estimate ---------------------------------------------------------------------

// ---- account check ----
// A session's account is only a label, and either source can name another account than the
// credentials really in use: ~/.claude.json can lag behind the CLI's credentials, and a desktop
// session has run for hours on another account under its old CLAUDE_CODE_ACCOUNT_UUID (src
// 'env'). Its usage and readings then land under the wrong account. The seven-day window tells
// accounts apart: its reset time is the account's own and stays put for a week, so one account
// cannot hold two overlapping weeks. Only an account that does is checked. Each week goes to the
// account the sessions saw it under, an env session outweighing any number of file ones, the
// weeks with the clearest lead first, and never to an account already given an overlapping week.
// A session's entries under a checked account whose newest week went to another are moved there,
// or, when the week has no owner, have their quota data left out (their tokens stay). A session
// can change accounts midway (a /login, or a login swapped under it): its value recorded before it
// first read that week, back to the week's start, was the old account's and stays (see cutOf).
const weeksOf = (s, a) =>
  [s.rl?.[a]?.seven_day, s.base?.[a]?.seven_day].filter((v) => v && typeof v.r === 'number').map((v) => v.r)
// Two different weeks of one account that overlap: impossible for the same account.
const clash = (r1, r2) => !sameWindow({ r: r1 }, { r: r2 }) && Math.abs(r1 - r2) < WINDOWS.seven_day - 10 * 60000
const ENV_VOTE = 1000

// Map(doc -> { acct: true account, or null when unknown }) for the docs filed under a wrong one.
export function acctFixes(docs) {
  const claims = []
  for (const s of docs) {
    const accts = new Set([...Object.keys(s.rl || {}), ...Object.keys(s.base || {})])
    for (const a of accts) for (const r of weeksOf(s, a)) claims.push({ s, a, r, env: s.src === 'env' })
  }
  const checked = new Set()
  for (const c of claims) for (const d of claims) if (c.a === d.a && clash(c.r, d.r)) checked.add(c.a)
  if (!checked.size) return new Map()

  // Weeks: runs of reset times a few seconds apart. A session votes once per week and account.
  const weeks = []
  const weekOf = new Map()
  for (const c of [...claims].sort((x, y) => x.r - y.r)) {
    let w = weeks[weeks.length - 1]
    if (!w || !sameWindow({ r: w.hi }, c)) weeks.push((w = { r: c.r, hi: c.r, votes: new Map() }))
    w.hi = c.r
    weekOf.set(c, w)
    const byDoc = w.votes.get(c.a) || new Map()
    byDoc.set(c.s, c.env ? ENV_VOTE : 1)
    w.votes.set(c.a, byDoc)
  }
  for (const w of weeks) {
    w.cands = [...w.votes].map(([a, byDoc]) => ({ a, n: [...byDoc.values()].reduce((x, y) => x + y, 0) }))
    w.cands.sort((x, y) => y.n - x.n || (x.a < y.a ? -1 : 1))
    w.lead = w.cands[0].n - (w.cands[1]?.n || 0)
  }
  const given = new Map() // acct -> the weeks it was given
  for (const w of [...weeks].sort((x, y) => y.lead - x.lead || y.cands[0].n - x.cands[0].n || y.r - x.r)) {
    const c = w.cands.find(({ a }) => !(given.get(a) || []).some((o) => clash(o.r, w.r)))
    w.owner = c ? c.a : null
    if (c) given.set(c.a, [...(given.get(c.a) || []), w])
  }

  // Each doc's newest week per checked account decides where that account's entries go.
  const newestWeek = new Map()
  for (const c of claims) {
    if (!checked.has(c.a)) continue
    const m = newestWeek.get(c.s) || {}
    if (!m[c.a] || c.r > m[c.a].r) m[c.a] = { r: c.r, w: weekOf.get(c) }
    newestWeek.set(c.s, m)
  }
  const fixes = new Map()
  for (const [s, m] of newestWeek) {
    for (const [a, { w }] of Object.entries(m)) if (w.owner !== a) fixes.set(s, { ...(fixes.get(s) || {}), [a]: w.owner })
  }
  return fixes
}

// A copy of a doc with each fixed account's entries filed under the true one (or, for an unknown
// one, its tokens kept and its quota data dropped).
export function refiled(s, fix) {
  // Tokens of an account whose true one is unknown stay where they are.
  const known = Object.fromEntries(Object.entries(fix).filter(([, to]) => to))
  // Built from the source keys, so a swap (a -> b, b -> a) does not move an entry twice.
  const move = (byAcct, map, merge, keep = (v) => v) => {
    const out = {}
    for (const [from, v0] of Object.entries(byAcct)) {
      const to = from in map ? map[from] : from
      const v = to && keep(v0, from, to)
      if (v) out[to] = to in out ? merge(out[to], v) : v
    }
    return out
  }
  // An estimate divides spend by fill: it holds only for the account it was made for (a), or,
  // untagged (before 0.7.5), the one it was filed under.
  const ownEst = (byKind, from, to) => {
    const out = Object.fromEntries(Object.entries(byKind || {}).filter(([, e]) => (e?.a ?? from) === to))
    return Object.keys(out).length ? out : null
  }
  const newest = (x, y) => {
    const out = { ...x }
    for (const [k, v] of Object.entries(y)) if (!out[k] || (v?.at || 0) > (out[k].at || 0)) out[k] = v
    return out
  }
  const each = (o, fn) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k, fn(v, k)]))
  // Per fixed account, the span whose buckets stay: from the start of the week that decided the
  // move to the bucket of the session's first reading of it (base; rl is its latest, same week).
  // Day rows have no time of day, so they move whole.
  const cutOf = (a) => {
    const b = s.base?.[a]?.seven_day
    const r = s.rl?.[a]?.seven_day
    if (!b || typeof b.at !== 'number' || typeof b.r !== 'number' || (r && !sameWindow(b, r))) return null
    return { lo: b.r - WINDOWS.seven_day, hi: Math.floor(b.at / BUCKET_MS) * BUCKET_MS }
  }
  const cuts = Object.fromEntries(Object.keys(fix).map((a) => [a, cutOf(a)]))
  const fixAt = (t) => Object.fromEntries(Object.entries(fix).filter(([a]) => !(cuts[a] && cuts[a].lo <= t && t < cuts[a].hi)))
  return {
    ...s,
    days: each(s.days, (byAcct) => move(byAcct, known, sumRows)),
    b: each(s.b, (byAcct, k) => move(byAcct, fixAt(Number(k) * BUCKET_MS), sumCell)),
    rl: move(s.rl || {}, fix, newest),
    base: move(s.base || {}, fix, newest),
    est: move(s.est || {}, fix, newest, ownEst),
  }
}

// Every session's doc, this one included, with the account fixes applied.
let viewMemo = { v: -1, docs: [], fixes: new Map() }
function allDocs() {
  if (viewMemo.v !== dataVersion) {
    const docs = [...Object.values(others), doc]
    const fixes = acctFixes(docs)
    viewMemo = { v: dataVersion, fixes, docs: docs.map((s) => (fixes.has(s) ? refiled(s, fixes.get(s)) : s)) }
  }
  return viewMemo.docs
}
// The account this session really runs on: curAcct unless the check above moved it.
const shownAcct = () => {
  allDocs()
  const to = viewMemo.fixes.get(doc)?.[curAcct]
  return to === undefined ? curAcct : to || 'unknown'
}

// The value an account recorded after start, up to end, over every session. The buckets holding the
// two are cut by their single spends; one without them (from before 0.7.11) counts whole at the end,
// and not at all at the start.
function windowUsd(docs, acct, start, end) {
  let usd = 0
  const lo = Math.floor(start / BUCKET_MS)
  const hi = Math.floor(end / BUCKET_MS)
  for (const s of docs) {
    for (const [k, byAcct] of Object.entries(s.b || {})) {
      const n = Number(k)
      const c = byAcct[acct]
      if (!c || n < lo || n > hi) continue
      if (c.s && (n === lo || n === hi)) {
        for (const [at, u] of c.s) if (at > start && at <= end) usd += u
      } else if (n > lo) {
        usd += c.u || 0
      }
    }
  }
  return usd
}
// The newest of a field's entries for an account and window, over every session.
const newest = (field, acct, kind) =>
  allDocs()
    .map((s) => s[field]?.[acct]?.[kind])
    // An estimate whose d is not EST_V was made by an older way of estimating that could be far off:
    // those are left out. So is one made for another account (a) than the one it is filed under.
    .filter((v) => v && typeof v.at === 'number' && (field !== 'est' || (v.d === EST_V && (v.a ?? acct) === acct)))
    .sort((a, b) => b.at - a.at)[0] || null

// Two readings of the same window: resetsAt may move by a few seconds between responses.
const sameWindow = (a, b) => Math.abs(a.r - b.r) < 10 * 60000
// Every reading any session kept of this window, oldest first.
const readingsOf = (docs, acct, kind, rd) =>
  docs
    .flatMap((s) => [s.base?.[acct]?.[kind], s.rl?.[acct]?.[kind]])
    .filter((v) => v && typeof v.at === 'number' && typeof v.p === 'number' && sameWindow(v, rd))
    .sort((a, b) => a.at - b.at || a.p - b.p)
// Whether a fill that went from one value to a lower one was emptied (a reset card). Sessions running
// side by side can disagree by a point or so, which is not that.
const emptied = (from, to) => to < from && (to === 0 || from - to >= MIN_PCT)
// When the window was last reset early: its fill was emptied while resetsAt stayed put, so the
// value recorded before it belongs to the old fill. 0 when it never was.
function resetAt(rds) {
  let at = 0
  let top = 0
  for (const v of rds) {
    const reset = emptied(top, v.p)
    if (reset) at = v.at
    top = reset ? v.p : Math.max(top, v.p)
  }
  return at
}
// The earliest reading of this window since its last early reset.
const baseline = (docs, acct, kind, rd) => {
  const rds = readingsOf(docs, acct, kind, rd)
  const since = resetAt(rds)
  return rds.find((v) => v.at >= since) || null
}

// A window's size in API-equivalent dollars, from a reading (rd): the value recorded since the
// window's first reading divided by the points the fill rose since. Only that span counts: before
// the first reading the plugin may not have been recording (no session open, or usage elsewhere,
// such as claude.ai, that fills the same window), and the window's start is known only roughly.
// No estimate until the rise is MIN_PCT points, or with nothing recorded.
export function estimate(docs, acct, kind, rd) {
  const base = baseline(docs, acct, kind, rd)
  if (!base) return { q: null }
  const pts = rd.p - base.p
  const usd = windowUsd(docs, acct, base.at, rd.at)
  if (pts >= MIN_PCT && usd > 0) return { q: usd / (pts / 100) }
  // How many more points of fill until there is enough to divide by.
  return { q: null, need: pts < MIN_PCT ? Math.round((MIN_PCT - pts) * 10) / 10 : 0 }
}

// When the readings that arrive now were true. The engine passes them on when a response ends, but
// they came with its headers, as it began: after a response of several minutes they are that old, and
// another session may have read a higher fill since. Any other reading is taken as current.
const readingTime = (now) => (lastAnswer && now - lastAnswer.end < 10000 ? lastAnswer.heard : now)

// Readings belong to the account that made the last response; before any response in this
// session (a reading the engine still holds from startup), to the session's account.
async function saveReadings($, rateLimits) {
  const acct = lastTurnAcct || (await currentAccount($))
  if (acct === 'unknown' || !Array.isArray(rateLimits)) return
  await ensureSession($)
  const now = await $.clock.now()
  const at = readingTime(now)
  const changed = new Set()
  for (const rl of rateLimits) {
    const r = Date.parse(rl?.resetsAt || '')
    if (!WINDOWS[rl?.kind] || !Number.isFinite(r) || typeof rl.percentUsed !== 'number') continue
    const rd = { p: rl.percentUsed, r, at }
    const last = doc.rl[acct]?.[rl.kind]
    // Overtaken: a request that began later (a subagent's) has already brought a newer reading.
    if (last && last.at > at) continue
    ;(doc.rl[acct] ||= {})[rl.kind] = rd
    const base = (doc.base[acct] ||= {})
    // A new window, or the same one reset early: start over from this reading.
    const reset = last && sameWindow(last, rd) && emptied(last.p, rd.p)
    if (!base[rl.kind] || !sameWindow(base[rl.kind], rd) || reset) base[rl.kind] = rd
    changed.add(rl.kind)
  }
  if (!changed.size) return
  dataVersion++
  // Estimated under the account the readings really belong to (see acctFixes), kept under this
  // session's own label like the rest of its doc.
  allDocs()
  const to = viewMemo.fixes.get(doc)?.[acct]
  const real = to === undefined ? acct : to
  for (const kind of real ? changed : []) {
    const rd = doc.rl[acct][kind]
    const { q } = estimate(allDocs(), real, kind, rd)
    if (q !== null) (doc.est[acct] ||= {})[kind] = { q, r: rd.r, at: now, d: EST_V, a: real }
  }
  dataVersion++
  scheduleFlush($)
  $.ui.invalidate('ui.render')
}

// Per window: the live reading and its estimate (while the window has not reset), and the last
// estimate made at MIN_PCT or more, which stands in while the fill is too low to divide by.
const quotaMemo = new Map()
function quotaRows(acct, now) {
  const key = acct + '|' + dataVersion + '|' + Math.floor(now / 60000)
  if (quotaMemo.has(key)) return quotaMemo.get(key)
  if (quotaMemo.size > 20) quotaMemo.clear()
  const rows = []
  for (const kind of Object.keys(WINDOWS)) {
    const rd = newest('rl', acct, kind)
    const live = rd && rd.r > now ? rd : null
    const prev = newest('est', acct, kind)
    if (!live && !prev) continue
    rows.push({ kind, live, est: live ? estimate(allDocs(), acct, kind, live) : null, prev })
  }
  quotaMemo.set(key, rows)
  return rows
}
// Accounts with a reading or an estimate, the current one first.
const quotaAccts = () => {
  const set = new Set()
  for (const s of allDocs()) for (const f of ['rl', 'est']) for (const a of Object.keys(s[f] || {})) set.add(a)
  const cur = shownAcct()
  return [...set].sort((a, b) => (b === cur) - (a === cur) || a.localeCompare(b))
}

const pctOf = (p) => (Number.isInteger(p) ? p : p.toFixed(1)) + '%'
const fmtDur = (ms) => {
  const m = Math.max(0, Math.round(ms / 60000))
  if (m >= 1440) return Math.floor(m / 1440) + 'd' + Math.floor((m % 1440) / 60) + 'h'
  if (m >= 60) return Math.floor(m / 60) + 'h' + (m % 60) + 'm'
  return m + 'm'
}

const cacheHit = (t) => {
  const denom = t.i + t.cr + t.cw
  return denom > 0 ? t.cr / denom : null
}
const avgTps = (t) => (t.gms > 0 ? t.gtok / (t.gms / 1000) : null)
// A total that leaves out a model with no price is a lower bound: shown as "≥ $x".
const usdOf = (t) => (t.unpriced ? '≥' : '') + fmtUsd(t.usd)

// Display width in cells: CJK, kana, Hangul and full-width forms take two.
const strWidth = (s) => {
  let w = 0
  for (const ch of s) w += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1
  return w
}
// ---- i18n -------------------------------------------------------------------------------
// cfg.lang is 'auto' (follow the system language) or one of the codes below.
// To add a language: add an entry here, a name in LANG_NAMES, and a case in detectLang.

const LANG_NAMES = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
  es: 'Español',
  de: 'Deutsch',
  fr: 'Français',
  pt: 'Português',
  ru: 'Русский',
}
const LANG_ORDER = Object.keys(LANG_NAMES)

const STR = {
  en: {
    session: 'Session', today: 'Today', hit: 'Cache hit', vHide: 'Hide', vBrief: 'Brief', vFull: 'Detailed',
    d1: '1d', d7: '7d', d30: '30d', acct: 'Account', all: 'All', cur: 'current', acctN: 'Account {id}',
    edit: 'Rename', rnPh: 'Type a name, press Enter', save: 'Save',
    nodata: 'No data for the last {n} days yet. It starts counting after your next message.',
    sum: 'Last {n} days · API-equivalent value {usd} · {req} requests',
    total: 'Total', inAll: 'Input (all)', inp: 'Uncached input', out: 'Output (incl. thinking)', cr: 'Cache read', cw: 'Cache write', tps: 'TPS',
    models: 'Share by model (by value)', nopr: 'no price', daily: 'Daily value',
    tpsAvg: 'Average TPS by model',
    exact: 'Exact', kmb: 'K/M/B', refresh: 'Refresh', cmd: 'Expand or collapse the usage window',
    upd: "New version {v}", updHow: "Update: run this in a terminal, then /reload-plugins", updShow: "How to update",
    quota: 'Quota estimate (API-equivalent value)', w5h: '5h', w7d: 'Week', qPred: 'Predicted {w} quota {q}', qNeed: '(after {n} more)', 
    qEmpty: 'No rate-limit reading yet (subscription accounts only); it appears after your next message.', tUsage: 'Overview', tQuota: 'Quota', tModels: 'Models', tDaily: 'Daily',
    stErr: "Usage is not being saved", stHow: "The data file is damaged. Delete it, and the meter restores itself from its backup within minutes:",
    atisNone: 'none',
  },
  'zh-CN': {
    session: '当前会话', today: '今日', hit: '缓存命中', vHide: '收起', vBrief: '简略', vFull: '详细',
    d1: '1天', d7: '7天', d30: '30天', acct: '账户', all: '全部', cur: '当前', acctN: '账户 {id}',
    edit: '改名', rnPh: '输入名称后回车', save: '保存',
    nodata: '最近 {n} 天还没有数据，发一条消息后开始统计',
    sum: '最近 {n} 天 · API 等价价值 {usd} · {req} 次请求',
    total: '总计', inAll: '实际输入', inp: '未缓存输入', out: '输出（含思考）', cr: '缓存读', cw: '缓存写', tps: 'TPS',
    models: '各模型占比（按价值）', nopr: '无价格', daily: '每日价值',
    tpsAvg: '各模型平均 TPS',
    exact: '精确值', kmb: 'K/M/B', refresh: '刷新', cmd: '展开或收起用量小窗口',
    upd: "新版本 {v}", updHow: "更新方法：在终端运行下面的命令，然后 /reload-plugins", updShow: "更新方法",
    quota: '额度估算（API 等价价值）', w5h: '5小时', w7d: '每周', qPred: '预测{w}额度 {q}', qNeed: '（再用 {n} 后估算）', 
    qEmpty: '还没有限额读数（仅订阅账户），发一条消息后出现', tUsage: '概览', tQuota: '额度', tModels: '模型', tDaily: '每日',
    stErr: "用量无法保存", stHow: "数据文件已损坏。删除下面的文件后，几分钟内会自动从备份恢复：",
    atisNone: '无',
  },
  'zh-TW': {
    session: '目前工作階段', today: '今日', hit: '快取命中', vHide: '收合', vBrief: '簡略', vFull: '詳細',
    d1: '1天', d7: '7天', d30: '30天', acct: '帳號', all: '全部', cur: '目前', acctN: '帳號 {id}',
    edit: '改名', rnPh: '輸入名稱後按 Enter', save: '儲存',
    nodata: '最近 {n} 天還沒有資料，傳送一則訊息後開始統計',
    sum: '最近 {n} 天 · API 等價價值 {usd} · {req} 次請求',
    total: '總計', inAll: '實際輸入', inp: '未快取輸入', out: '輸出（含思考）', cr: '快取讀取', cw: '快取寫入', tps: 'TPS',
    models: '各模型占比（依價值）', nopr: '無價格', daily: '每日價值',
    tpsAvg: '各模型平均 TPS',
    exact: '精確值', kmb: 'K/M/B', refresh: '重新整理', cmd: '展開或收合用量小視窗',
    upd: "新版本 {v}", updHow: "更新方式：在終端機執行下面的指令，然後 /reload-plugins", updShow: "更新方式",
    quota: '額度估算（API 等價價值）', w5h: '5小時', w7d: '每週', qPred: '預測{w}額度 {q}', qNeed: '（再用 {n} 後估算）', 
    qEmpty: '還沒有限額讀數（僅訂閱帳號），傳送一則訊息後出現', tUsage: '概覽', tQuota: '額度', tModels: '模型', tDaily: '每日',
    stErr: "用量無法儲存", stHow: "資料檔已損毀。刪除下面的檔案後，幾分鐘內會自動從備份還原：",
    atisNone: '無',
  },
  ja: {
    session: 'セッション', today: '今日', hit: 'キャッシュ命中', vHide: '隠す', vBrief: '簡易', vFull: '詳細',
    d1: '1日', d7: '7日', d30: '30日', acct: 'アカウント', all: 'すべて', cur: '現在', acctN: 'アカウント {id}',
    edit: '名前変更', rnPh: '名前を入力して Enter', save: '保存',
    nodata: '直近 {n} 日のデータはまだありません。次のメッセージから集計します。',
    sum: '直近 {n} 日 · API 換算額 {usd} · {req} 回のリクエスト',
    total: '合計', inAll: '実質入力', inp: '非キャッシュ入力', out: '出力（思考含む）', cr: 'キャッシュ読取', cw: 'キャッシュ書込', tps: 'TPS',
    models: 'モデル別の割合（金額ベース）', nopr: '価格なし', daily: '日別の金額',
    tpsAvg: 'モデル別の平均 TPS',
    exact: '正確な値', kmb: 'K/M/B', refresh: '更新', cmd: '使用量ウィンドウを開閉',
    upd: "新バージョン {v}", updHow: "更新方法：ターミナルで次のコマンドを実行し、/reload-plugins", updShow: "更新方法",
    quota: '利用枠の推定（API 換算額）', w5h: '5時間', w7d: '週', qPred: '{w}の予測枠 {q}', qNeed: '（あと {n} で推定）', 
    qEmpty: '上限の読み取りはまだありません（サブスクリプションのみ）。次のメッセージ後に表示されます。', tUsage: '概要', tQuota: '利用枠', tModels: 'モデル', tDaily: '日別',
    stErr: "使用量を保存できません", stHow: "データファイルが壊れています。下のファイルを削除すると、数分以内にバックアップから自動で復元されます：",
    atisNone: 'なし',
  },
  ko: {
    session: '현재 세션', today: '오늘', hit: '캐시 적중', vHide: '숨기기', vBrief: '간략', vFull: '자세히',
    d1: '1일', d7: '7일', d30: '30일', acct: '계정', all: '전체', cur: '현재', acctN: '계정 {id}',
    edit: '이름 변경', rnPh: '이름 입력 후 Enter', save: '저장',
    nodata: '최근 {n}일 데이터가 아직 없습니다. 다음 메시지부터 집계합니다.',
    sum: '최근 {n}일 · API 환산 가치 {usd} · 요청 {req}회',
    total: '합계', inAll: '실제 입력', inp: '비캐시 입력', out: '출력(사고 포함)', cr: '캐시 읽기', cw: '캐시 쓰기', tps: 'TPS',
    models: '모델별 비중 (가치 기준)', nopr: '가격 없음', daily: '일별 가치',
    tpsAvg: '모델별 평균 TPS',
    exact: '정확한 값', kmb: 'K/M/B', refresh: '새로고침', cmd: '사용량 창 열기/닫기',
    upd: "새 버전 {v}", updHow: "업데이트: 터미널에서 아래 명령을 실행한 뒤 /reload-plugins", updShow: "업데이트 방법",
    quota: '한도 추정 (API 환산 가치)', w5h: '5시간', w7d: '주간', qPred: '{w} 예상 한도 {q}', qNeed: '({n} 더 사용 후 추정)', 
    qEmpty: '아직 한도 정보가 없습니다(구독 계정만). 다음 메시지 후 표시됩니다.', tUsage: '개요', tQuota: '한도', tModels: '모델', tDaily: '일별',
    stErr: "사용량을 저장할 수 없음", stHow: "데이터 파일이 손상되었습니다. 아래 파일을 삭제하면 몇 분 안에 백업에서 자동으로 복원됩니다:",
    atisNone: '없음',
  },
  es: {
    session: 'Sesión', today: 'Hoy', hit: 'Acierto de caché', vHide: 'Ocultar', vBrief: 'Breve', vFull: 'Detalles',
    d1: '1 d', d7: '7 d', d30: '30 d', acct: 'Cuenta', all: 'Todas', cur: 'actual', acctN: 'Cuenta {id}',
    edit: 'Renombrar', rnPh: 'Escribe un nombre y pulsa Enter', save: 'Guardar',
    nodata: 'Aún no hay datos de los últimos {n} días. Empieza a contar con tu próximo mensaje.',
    sum: 'Últimos {n} días · valor equivalente en API {usd} · {req} solicitudes',
    total: 'Total', inAll: 'Entrada total', inp: 'Entrada sin caché', out: 'Salida (con razonamiento)', cr: 'Lectura de caché', cw: 'Escritura de caché', tps: 'TPS',
    models: 'Reparto por modelo (por valor)', nopr: 'sin precio', daily: 'Valor diario',
    tpsAvg: 'TPS medio por modelo',
    exact: 'Exacto', kmb: 'K/M/B', refresh: 'Actualizar', cmd: 'Mostrar u ocultar la ventana de uso',
    upd: "Nueva versión {v}", updHow: "Para actualizar: ejecuta esto en una terminal y luego /reload-plugins", updShow: "Cómo actualizar",
    quota: 'Cuota estimada (valor equivalente en API)', w5h: '5 h', w7d: 'Semana', qPred: 'Cuota prevista ({w}) {q}', qNeed: '(tras {n} más)', 
    qEmpty: 'Aún no hay lectura de límites (solo cuentas de suscripción); aparece tras tu próximo mensaje.', tUsage: 'Resumen', tQuota: 'Cuota', tModels: 'Modelos', tDaily: 'Diario',
    stErr: "El uso no se está guardando", stHow: "El archivo de datos está dañado. Bórralo y el medidor se restaurará desde su copia de seguridad en unos minutos:",
    atisNone: 'ninguno',
  },
  de: {
    session: 'Sitzung', today: 'Heute', hit: 'Cache-Treffer', vHide: 'Ausblenden', vBrief: 'Kurz', vFull: 'Details',
    d1: '1 T', d7: '7 T', d30: '30 T', acct: 'Konto', all: 'Alle', cur: 'aktuell', acctN: 'Konto {id}',
    edit: 'Umbenennen', rnPh: 'Namen eingeben, Enter drücken', save: 'Speichern',
    nodata: 'Noch keine Daten für die letzten {n} Tage. Die Zählung beginnt mit der nächsten Nachricht.',
    sum: 'Letzte {n} Tage · API-Gegenwert {usd} · {req} Anfragen',
    total: 'Gesamt', inAll: 'Eingabe gesamt', inp: 'Eingabe ohne Cache', out: 'Ausgabe (inkl. Denken)', cr: 'Cache gelesen', cw: 'Cache geschrieben', tps: 'TPS',
    models: 'Anteil je Modell (nach Wert)', nopr: 'kein Preis', daily: 'Tageswert',
    tpsAvg: 'Durchschnittliche TPS je Modell',
    exact: 'Exakt', kmb: 'K/M/B', refresh: 'Aktualisieren', cmd: 'Nutzungsfenster ein- oder ausklappen',
    upd: "Neue Version {v}", updHow: "Aktualisieren: dies in einem Terminal ausführen, dann /reload-plugins", updShow: "So aktualisieren",
    quota: 'Kontingent geschätzt (API-Gegenwert)', w5h: '5 Std', w7d: 'Woche', qPred: 'Prognose {w}-Kontingent {q}', qNeed: '(nach weiteren {n})', 
    qEmpty: 'Noch kein Limit-Wert (nur Abo-Konten); erscheint nach der nächsten Nachricht.', tUsage: 'Übersicht', tQuota: 'Kontingent', tModels: 'Modelle', tDaily: 'Täglich',
    stErr: "Nutzung wird nicht gespeichert", stHow: "Die Datendatei ist beschädigt. Lösche sie, dann stellt sich die Anzeige in wenigen Minuten aus der Sicherung wieder her:",
    atisNone: 'keiner',
  },
  fr: {
    session: 'Session', today: "Aujourd'hui", hit: 'Succès du cache', vHide: 'Masquer', vBrief: 'Bref', vFull: 'Détails',
    d1: '1 j', d7: '7 j', d30: '30 j', acct: 'Compte', all: 'Tous', cur: 'actuel', acctN: 'Compte {id}',
    edit: 'Renommer', rnPh: 'Saisissez un nom, puis Entrée', save: 'Enregistrer',
    nodata: "Pas encore de données sur les {n} derniers jours. Le suivi commence au prochain message.",
    sum: '{n} derniers jours · valeur équivalente API {usd} · {req} requêtes',
    total: 'Total', inAll: 'Entrée totale', inp: 'Entrée hors cache', out: 'Sortie (réflexion incl.)', cr: 'Lecture du cache', cw: 'Écriture du cache', tps: 'TPS',
    models: 'Répartition par modèle (en valeur)', nopr: 'sans prix', daily: 'Valeur par jour',
    tpsAvg: 'TPS moyen par modèle',
    exact: 'Exact', kmb: 'K/M/B', refresh: 'Actualiser', cmd: "Afficher ou masquer la fenêtre d'utilisation",
    upd: "Nouvelle version {v}", updHow: "Mise à jour : lancez ceci dans un terminal, puis /reload-plugins", updShow: "Comment mettre à jour",
    quota: 'Quota estimé (valeur équivalente API)', w5h: '5 h', w7d: 'Semaine', qPred: 'Quota prévu ({w}) {q}', qNeed: '(après {n} de plus)', 
    qEmpty: 'Pas encore de relevé des limites (comptes abonnés seulement) ; il apparaît après le prochain message.', tUsage: 'Aperçu', tQuota: 'Quota', tModels: 'Modèles', tDaily: 'Par jour',
    stErr: "L’usage n’est pas enregistré", stHow: "Le fichier de données est endommagé. Supprimez-le et le compteur se restaurera depuis sa sauvegarde en quelques minutes :",
    atisNone: 'aucun',
  },
  pt: {
    session: 'Sessão', today: 'Hoje', hit: 'Acerto de cache', vHide: 'Ocultar', vBrief: 'Breve', vFull: 'Detalhes',
    d1: '1 d', d7: '7 d', d30: '30 d', acct: 'Conta', all: 'Todas', cur: 'atual', acctN: 'Conta {id}',
    edit: 'Renomear', rnPh: 'Digite um nome e pressione Enter', save: 'Salvar',
    nodata: 'Ainda não há dados dos últimos {n} dias. A contagem começa na próxima mensagem.',
    sum: 'Últimos {n} dias · valor equivalente na API {usd} · {req} solicitações',
    total: 'Total', inAll: 'Entrada total', inp: 'Entrada sem cache', out: 'Saída (inclui raciocínio)', cr: 'Leitura de cache', cw: 'Gravação de cache', tps: 'TPS',
    models: 'Participação por modelo (por valor)', nopr: 'sem preço', daily: 'Valor diário',
    tpsAvg: 'TPS médio por modelo',
    exact: 'Exato', kmb: 'K/M/B', refresh: 'Atualizar', cmd: 'Expandir ou recolher a janela de uso',
    upd: "Nova versão {v}", updHow: "Para atualizar: execute isto num terminal e depois /reload-plugins", updShow: "Como atualizar",
    quota: 'Cota estimada (valor equivalente na API)', w5h: '5 h', w7d: 'Semana', qPred: 'Cota prevista ({w}) {q}', qNeed: '(após mais {n})', 
    qEmpty: 'Ainda não há leitura de limites (só contas de assinatura); aparece após a próxima mensagem.', tUsage: 'Resumo', tQuota: 'Cota', tModels: 'Modelos', tDaily: 'Diário',
    stErr: "O uso não está sendo salvo", stHow: "O arquivo de dados está danificado. Apague-o e o medidor se restaura do backup em poucos minutos:",
    atisNone: 'nenhum',
  },
  ru: {
    session: 'Сессия', today: 'Сегодня', hit: 'Попадания в кэш', vHide: 'Скрыть', vBrief: 'Кратко', vFull: 'Подробно',
    d1: '1 д', d7: '7 д', d30: '30 д', acct: 'Аккаунт', all: 'Все', cur: 'текущий', acctN: 'Аккаунт {id}',
    edit: 'Переименовать', rnPh: 'Введите имя и нажмите Enter', save: 'Сохранить',
    nodata: 'Данных за последние {n} дн. пока нет. Подсчёт начнётся со следующего сообщения.',
    sum: 'Последние {n} дн. · эквивалент по API {usd} · запросов: {req}',
    total: 'Всего', inAll: 'Ввод всего', inp: 'Ввод без кэша', out: 'Вывод (с рассуждениями)', cr: 'Чтение кэша', cw: 'Запись кэша', tps: 'TPS',
    models: 'Доля по моделям (по стоимости)', nopr: 'нет цены', daily: 'Стоимость по дням',
    tpsAvg: 'Средний TPS по моделям',
    exact: 'Точно', kmb: 'K/M/B', refresh: 'Обновить', cmd: 'Показать или скрыть окно использования',
    upd: "Новая версия {v}", updHow: "Обновление: выполните это в терминале, затем /reload-plugins", updShow: "Как обновить",
    quota: 'Оценка лимита (эквивалент по API)', w5h: '5 ч', w7d: 'Неделя', qPred: 'Прогноз лимита ({w}) {q}', qNeed: '(ещё {n})', 
    qEmpty: 'Данных о лимитах пока нет (только для подписки); появятся после следующего сообщения.', tUsage: 'Обзор', tQuota: 'Лимит', tModels: 'Модели', tDaily: 'По дням',
    stErr: "Использование не сохраняется", stHow: "Файл данных повреждён. Удалите его, и счётчик восстановится из резервной копии в течение нескольких минут:",
    atisNone: 'нет',
  },
}

let autoLang = 'en'
const activeLang = () => (cfg.lang !== 'auto' && STR[cfg.lang] ? cfg.lang : autoLang)
const tr = (key, vars) => {
  const s = (STR[activeLang()] || STR.en)[key] ?? STR.en[key] ?? key
  return vars ? s.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? vars[k] : '')) : s
}

// System language: the JS runtime's locale first, then the usual environment variables.
async function detectLang($) {
  let loc = ''
  try {
    loc = Intl.DateTimeFormat().resolvedOptions().locale || ''
  } catch {}
  if (!loc) loc = (await $.env.get('LC_ALL')) || (await $.env.get('LANG')) || ''
  loc = loc.toLowerCase().replace('_', '-')
  if (loc.startsWith('zh')) return /tw|hk|mo|hant/.test(loc) ? 'zh-TW' : 'zh-CN'
  const base = loc.slice(0, 2)
  return STR[base] ? base : 'en'
}

// An account's name: the one given by renaming, else its masked e-mail, else "Account xxxx".
const acctName = (a) => cfg.names[a] || (cfg.hints || {})[a] || tr('acctN', { id: a.slice(0, 4) })
const acctLabel = (a) => acctName(a) + (a === shownAcct() ? ' (' + tr('cur') + ')' : '')

// The band's three views: 'hidden' (the view switch alone), 'brief' (the status line) and
// 'full' (the status line and the detail card).
const VIEWS = [
  ['hidden', 'vHide'],
  ['brief', 'vBrief'],
  ['full', 'vFull'],
]
const setView = async ($, view) => {
  await $.state.set(S_VIEW, view)
  await $.state.set(S_EDITING, false)
}
// /meter: open the card, or back to the status line when it is open.
const toggleView = async ($) => setView($, ((await $.state.get(S_VIEW)).value ?? 'brief') === 'full' ? 'brief' : 'full')

// ---- atis -------------------------------------------------------------------------------
// Claude Code writes {"type":"atis-latch","atis":"…"} into the transcript before every request;
// the value is empty in most sessions. The band shows the latest one, read from the file's end.

const ATIS_CHUNK = 256 * 1024
const ATIS_LINE = /\{"type":"atis-latch","atis":"([^"]*)"/g

// The latest atis value in the transcript, or null when it holds none (or none is kept).
async function readAtis($) {
  const { transcriptPath } = await $.session.info()
  if (!transcriptPath) return null
  const { size } = await $.fs.stat(transcriptPath)
  for (let end = size; end > 0; ) {
    const offset = Math.max(0, end - ATIS_CHUNK)
    // A little past the chunk's end, so a line cut at the edge is still whole in one chunk.
    const text = await $.fs.read(transcriptPath, { offset, length: Math.min(end + 200, size) - offset })
    let found = null
    for (const m of text.matchAll(ATIS_LINE)) found = m[1]
    if (found !== null) return found
    end = offset
  }
  return null
}

async function refreshAtis($) {
  const atis = await readAtis($)
  if (atis !== null && atis !== (await $.state.get(S_ATIS)).value) await $.state.set(S_ATIS, atis)
}
const atisText = (atis, n) => 'atis ' + (atis === '' ? tr('atisNone') : atis.slice(0, n))

// ---- module -----------------------------------------------------------------------------

export function register(on) {
  on('session.start', async ($, e, next) => {
    // Each step on its own: one that fails must not keep the others' data or the timers from
    // loading, or the band would count this session alone until the next reload.
    const step = async (fn) => {
      try {
        await fn()
      } catch {}
    }
    await step(() => ensureStore($))
    await step(() => loadCfg($))
    await step(async () => (autoLang = await detectLang($)))
    await step(() => ensureSession($))
    await step(() => currentAccount($))
    await step(() => learnHints($))
    await step(() => refreshOthers($, true))
    // Readings the engine already holds (after a reload); later ones come with session.measure.
    await step(async () => saveReadings($, (await $.session.usage()).rateLimits))
    await step(() => backupIfDue($))
    await step(() => refreshAtis($))
    await step(() => {
      checkUpdate($).catch(() => {})
      $.clock.every(3600000, () => checkUpdate($).catch(() => {}))
      $.clock.every(15000, () => refreshTick($).catch(() => {}))
      $.clock.every(BACKUP_CHECK, () => backupIfDue($).catch(() => {}))
    })
    try {
      await $.command.register({ name: 'meter', description: tr('cmd'), immediate: true })
    } catch {}
    return next(e)
  })

  on('command.run', { command: 'meter' }, async ($) => {
    await toggleView($)
    return {}
  })

  // /clear, /resume and /branch change the session id: start from that session's own doc.
  on('classic.SessionStart', { source: ['clear', 'resume', 'fork'] }, async ($, e, next) => {
    try {
      // Write what the previous session recorded since the last flush before switching away; a
      // store that cannot be written must not keep this session on the previous one's doc.
      await flush($).catch(() => {})
      sid = null
      await ensureSession($)
      // The session just left is now one of the others: read it at once so its usage stays counted.
      await refreshOthers($)
    } catch {}
    // Another transcript now: drop the old session's value until the new one is read.
    try {
      await $.state.set(S_ATIS, null)
      await refreshAtis($)
    } catch {}
    return next(e)
  })

  // A rate-limit window moved a whole point (or appeared): keep the reading for the estimate.
  on('session.measure', async ($, e, next) => {
    try {
      if (e.changed.includes('rateLimits')) await saveReadings($, e.rateLimits)
    } catch {}
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    let first = 0
    let heard = 0
    let stopAt = 0
    let stopUsage = null
    const stream = next(e)
    for await (const c of stream) {
      try {
        // Timing starts at the response's first chunk of any kind (the engine's envelope included),
        // not its first text: thinking that is not streamed as text would otherwise drop out of
        // the time while its tokens stay in output_tokens, and the speed would come out tenfold.
        if (c.kind === 'stop') {
          stopAt = await $.clock.now()
          stopUsage = c.usage
          lastAnswer = { heard: heard || first || stopAt, end: stopAt }
        } else if (!first) {
          first = await $.clock.now()
        } else if (!heard) {
          // The first chunk can be the engine's own, from before the response's headers.
          heard = await $.clock.now()
        }
      } catch {}
      yield c
    }
    const result = await stream.result
    try {
      const usage = stopUsage || result.usage
      if (usage) {
        const gen = first && stopAt ? { ms: stopAt - first } : null
        const model = modelKey(usage.model || e.model, usage)
        await record($, model, usage, gen, !!e.agentId)
      }
    } catch {}
    // The request just made wrote its atis line before it went out.
    refreshAtis($).catch(() => {})
    return result
  })

  on('session.end', async ($, e, next) => {
    try {
      await flush($)
    } catch {}
    return next(e)
  })

  // ---- the small window above the prompt ------------------------------------------------
  // Hidden: nothing here, a small entry in the prompt footer instead (SessionMode, below). Brief:
  // one status line. Full: the same strip grows into a card with the detail view. Nothing is
  // drawn in a side pane. Everything is sized to bodyColumns.

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const els = $.ui.resolve(e)
    const { Box, Text, Button, Select, Code } = els
    const cols = e.props.bodyColumns || e.viewport?.columns || 100
    const savedView = (await $.state.get(S_VIEW)).value
    const view = VIEWS.some(([v]) => v === savedView) ? savedView : 'brief'
    if (view === 'hidden') return next(e)
    const expanded = view === 'full'
    const editingName = (await $.state.get(S_EDITING)).value ?? false
    const tab = (await $.state.get(S_TAB)).value ?? 'usage'
    const tps = (await $.state.get(S_TPS)).value ?? null
    const atis = (await $.state.get(S_ATIS)).value ?? null
    const now = await $.clock.now()
    const s = sessionTotals()
    const cur = shownAcct()
    const dayAgg = aggregate(1, cur === 'unknown' ? 'all' : cur, now)
    const day = dayAgg.tot
    const hit = cacheHit(s)
    const multi = dayAgg.accts.length > 1

    // The status text at three widths; the widest that fits beside the toggle is shown.
    // No emoji in it: terminals disagree on their width (the embedded terminal of the desktop app
    // draws ⚡ in one cell, the engine counts two), and partial redraws then leave old frames behind.
    const hitText = hit === null ? '—' : fmtPct(hit)
    const tpsText = tps ? tps.value.toFixed(1) + ' tok/s' : '— tok/s'
    const todayLabel = tr('today') + (multi ? ' (' + acctName(cur) + ')' : '')
    // The current account's rate-limit fill, "5h 6% · Week 91%", while a window is live.
    const fills = cur === 'unknown' ? [] : quotaRows(cur, now).filter((q) => q.live)
    const fillWide = fills.map((q) => tr(q.kind === 'five_hour' ? 'w5h' : 'w7d') + ' ' + pctOf(q.live.p))
    const fillShort = fills.length ? [fills.map((q) => pctOf(q.live.p)).join('/')] : []
    const full = [
      (tps ? shortModel(tps.model) + ' ' : '') + tpsText,
      tr('session') + ' ' + usdOf(s),
      todayLabel + ' ' + usdOf(day),
      tr('hit') + ' ' + hitText,
    ]
    const mid = [tpsText, tr('session') + ' ' + usdOf(s), tr('today') + ' ' + usdOf(day), tr('hit') + ' ' + hitText]
    const compact = [(tps ? tps.value.toFixed(0) : '—') + ' t/s', usdOf(s) + '/' + usdOf(day), hitText]
    // The atis value at the end of every width, shortened in the narrow ones.
    const atisWide = atis === null ? [] : [atisText(atis, 8)]
    const atisShort = atis === null ? [] : [atisText(atis, 4)]
    // Narrower and narrower: the model name, then the cache hit, go before the fills; the cryptic
    // compact form is the last resort.
    const variants = [
      [...full, ...fillWide, ...atisWide],
      [...mid, ...fillWide, ...atisWide],
      [...mid.slice(0, 3), ...fillWide, ...atisWide],
      [...mid.slice(0, 3), ...fillShort, ...atisShort],
      [...compact, ...fillShort, ...atisShort],
      [...compact, ...atisShort],
    ].map((p) => p.join(' · '))
    const badge =
      (latest ? strWidth('⬆ ' + tr('upd', { v: 'v' + latest })) + 2 + (expanded ? 0 : strWidth(tr('updShow')) + 2) : 0) +
      (storeErr ? strWidth(tr('stErr')) + 2 : 0)
    const langW = expanded ? strWidth(cfg.lang === 'auto' ? 'Auto · ' + LANG_NAMES[autoLang] : LANG_NAMES[cfg.lang] || '') + 8 : 0
    // The view switch: its labels and the gaps between them and before it.
    // The current view is drawn in brackets, 2 cells more.
    const switchW = VIEWS.reduce((w, [, label]) => w + strWidth(tr(label)) + 2, 0) + 4
    const room = cols - switchW - badge - langW
    const status = variants.find((v) => strWidth(v) <= room) || variants[variants.length - 1]

    const left = Box({
      key: 'usage-left',
      flexDirection: 'row',
      columnGap: 2,
      children: [
        Text({ dimColor: true, wrap: 'truncate-end', children: [status] }),
        ...(storeErr ? [Text({ color: 'error', children: [tr('stErr')] })] : []),
        ...(latest ? [Text({ color: 'yellow', children: ['⬆ ' + tr('upd', { v: 'v' + latest })] })] : []),
        // Opens the card, where the update command is.
        ...(latest && !expanded
          ? [Button({ key: 'upd', label: tr('updShow'), plain: true, onPress: () => setView($, 'full') })]
          : []),
      ],
    })

    // At the right end of the top line: the language picker while the card is open, then the view switch.
    const langOptions = [
      { value: 'auto', label: 'Auto · ' + LANG_NAMES[autoLang] },
      ...LANG_ORDER.map((code) => ({ value: code, label: LANG_NAMES[code] })),
    ]
    const right = Box({
      key: 'usage-right',
      flexDirection: 'row',
      columnGap: 2,
      children: [
        ...(expanded
          ? [
              Select({
                key: 'lang',
                label: '🌐',
                options: langOptions,
                value: cfg.lang,
                onSelect: (v) => updateCfg($, (c) => ({ ...c, lang: v })),
              }),
            ]
          : []),
        // The current view is drawn at full strength and in brackets, the other two dim.
        ...VIEWS.map(([v, label]) =>
          Button({
            key: 'view-' + v,
            label: view === v ? '[' + tr(label) + ']' : tr(label),
            plain: true,
            dimColor: view !== v,
            onPress: () => setView($, v),
          }),
        ),
      ],
    })
    const line = Box({
      key: 'usage-line',
      flexDirection: 'row',
      justifyContent: 'space-between',
      columnGap: 2,
      children: [left, right],
    })

    const children = [line]
    if (expanded && latest) {
      // Shown, never run: the person copies it into their own terminal.
      children.push(Text({ color: 'yellow', children: [tr('updHow')] }))
      children.push(Code({ source: updateCommand($), language: 'sh' }))
    }
    if (expanded && storeErr) {
      // The engine names the file it cannot parse; any other failure is shown as it came.
      const broken = storeErr.match(/file (.+?\.json)/)?.[1]
      children.push(Text({ color: 'error', children: [broken ? tr('stHow') : storeErr] }))
      if (broken) children.push(Code({ source: broken }))
    }
    if (expanded) children.push(detailView($, els, now, cols, editingName, tab))
    const rest = await next(e)
    if (rest) children.push(rest)
    return children.length === 1 ? line : Box({ flexDirection: 'column', children })
  })

  // The hidden view's entry, at the left of the prompt footer's mode labels: speed, session
  // value and the update mark; a press brings the status line back. The desktop app's footer
  // (2026-10) draws a hook's tree on a row of its own under it and no longer draws mode labels
  // given as strings, so the entry stays a tree there too.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const savedView = (await $.state.get(S_VIEW)).value
    if (savedView !== 'hidden') return next(e)
    const { Box, Button } = $.ui.resolve(e)
    const tps = (await $.state.get(S_TPS)).value ?? null
    const atis = (await $.state.get(S_ATIS)).value ?? null
    const label =
      (tps ? tps.value.toFixed(0) : '—') +
      ' t/s · ' +
      usdOf(sessionTotals()) +
      (atis === null ? '' : ' · ' + atisText(atis, 4)) +
      (latest ? ' ⬆' : '') +
      (storeErr ? ' !' : '')
    const entry = Button({ key: 'meter-show', label, plain: true, dimColor: true, onPress: () => setView($, 'brief') })
    const rest = await next(e)
    return rest ? Box({ flexDirection: 'row', columnGap: 2, children: [entry, rest] }) : entry
  })
}

// The expanded card: a row of tabs, then range and account, then one tab's content: totals,
// quota estimate, per-model share and TPS, or per-day value. One tab at a time keeps the card
// within the band's rows (a taller tree scrolls inside the band).
// cols is the band's width; the card's inside is 4 cells narrower (border and padding).
function detailView($, { Box, Text, Button, Input, Select }, now, cols, editingName, tab) {
  const inner = Math.max(30, cols - 4)
  const wide = inner >= 66
  const range = Number(cfg.range)
  // A saved account that no longer has any data falls back to "all".
  const probe = aggregate(range, cfg.acct, now)
  const acctSel = cfg.acct === 'all' || probe.accts.includes(cfg.acct) ? cfg.acct : 'all'
  const agg = acctSel === cfg.acct ? probe : aggregate(range, 'all', now)
  const t = agg.tot
  const tok = (n) => (cfg.exact ? fmtExact(n) : fmtTok(n))

  const cell = (width, text, opts = {}) =>
    Box({ width, children: [Text({ ...opts, wrap: 'truncate-end', children: [String(text)] })] })
  // Numbers are right-aligned so their digits line up down a column.
  const num = (width, text) => Box({ width, justifyContent: 'flex-end', children: [Text({ children: [String(text)] })] })
  const row = (children) => Box({ flexDirection: 'row', columnGap: 1, children })
  // Drawn as two boxes, not █/░ glyphs: the desktop draws those wider than one cell, so a
  // glyph bar overran its column and covered the value beside it.
  const bar = (width, frac) => {
    const n = Math.max(0, Math.min(width, Math.round(frac * width)))
    return Box({
      width,
      height: 1,
      overflow: 'hidden',
      backgroundColor: 'gray',
      children: n > 0 ? [Box({ width: n, height: 1, backgroundColor: 'cyan', children: [Text({ children: [' '] })] })] : [],
    })
  }
  const setCfg = (patch) => updateCfg($, (c) => ({ ...c, ...patch }))
  const rangeBtn = (value, label, hotkey) =>
    Button({ key: 'range-' + value, label, hotkey, plain: true, dimColor: cfg.range !== value, onPress: () => setCfg({ range: value }) })

  const TABS = [
    ['usage', 'tUsage'],
    ['quota', 'tQuota'],
    ['models', 'tModels'],
    ['daily', 'tDaily'],
  ]
  const tabs = Box({
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: 2,
    children: TABS.map(([id, label]) =>
      Button({
        key: 'tab-' + id,
        label: (tab === id ? '▸ ' : '  ') + tr(label),
        plain: true,
        dimColor: tab !== id,
        onPress: async () => {
          await $.state.set(S_EDITING, false)
          await $.state.set(S_TAB, id)
        },
      }),
    ),
  })
  // The quota windows are the engine's own, so the day range does not apply to that tab.
  const headerItems = [
    ...(tab === 'quota' ? [] : [rangeBtn('1', tr('d1'), '1'), rangeBtn('7', tr('d7'), '2'), rangeBtn('30', tr('d30'), '3')]),
    Select({
      key: 'acct',
      label: tr('acct'),
      options: [{ value: 'all', label: tr('all') }, ...agg.accts.map((a) => ({ value: a, label: acctLabel(a) }))],
      value: acctSel,
      onSelect: async (v) => {
        await $.state.set(S_EDITING, false)
        return setCfg({ acct: v })
      },
    }),
  ]
  // Renaming: a pencil button opens the field; saving writes the name and closes it again.
  if (acctSel !== 'all' && !editingName) {
    headerItems.push(
      Button({ key: 'edit-name', label: '✎ ' + tr('edit'), plain: true, onPress: () => $.state.set(S_EDITING, true) }),
    )
  }
  headerItems.push(
    Button({ key: 'unit', label: cfg.exact ? tr('exact') : tr('kmb'), plain: true, onPress: () => setCfg({ exact: !cfg.exact }) }),
    Button({ key: 'refresh', label: tr('refresh'), plain: true, onPress: () => refreshOthers($, true) }),
  )
  const header = Box({ flexDirection: 'row', flexWrap: 'wrap', columnGap: 2, children: headerItems })

  const rename =
    acctSel !== 'all' && editingName
      ? [
          Input({
            key: 'rename',
            label: tr('edit'),
            placeholder: (cfg.hints || {})[acctSel] || tr('rnPh'),
            value: cfg.names[acctSel] || '',
            submitLabel: tr('save'),
            autoFocus: true,
            onSubmit: async (v) => {
              await $.state.set(S_EDITING, false)
              return updateCfg($, (c) => {
                if (v.trim()) c.names[acctSel] = v.trim()
                else delete c.names[acctSel]
                return c
              })
            },
          }),
        ]
      : []

  const card = (children) => Box({ flexDirection: 'column', borderStyle: 'round', paddingX: 1, children })

  // Quota estimate, per account with a reading: the selected one, or all of them under "all".
  // A row: predicted quota, fill, bar. While the fill is too low to divide by (or the
  // window has reset) the last estimate stands in; with none at all the value is "—".
  const quota = []
  const qAccts = quotaAccts().filter((a) => acctSel === 'all' || a === acctSel)
  for (const a of qAccts) {
    const rows = quotaRows(a, now)
    if (!rows.length) continue
    quota.push(Text({ bold: true, children: [tr('quota') + (qAccts.length > 1 || acctSel === 'all' ? ' · ' + acctName(a) : '')] }))
    for (const { kind, live, est, prev } of rows) {
      const w = tr(kind === 'five_hour' ? 'w5h' : 'w7d')
      const q = est?.q ?? prev?.q ?? null
      const need = q === null && est?.need ? ' ' + tr('qNeed', { n: pctOf(est.need) }) : ''
      const barW = Math.max(6, Math.min(20, Math.floor(inner / 5)))
      const text = tr('qPred', { w, q: q === null ? '—' : fmtUsd(q) }) + need
      quota.push(
        row([
          cell(Math.max(10, Math.min(28, inner - 6 - barW - 2)), text),
          num(6, live ? pctOf(live.p) : '—'),
          bar(barW, live ? Math.min(1, live.p / 100) : 0),
        ]),
      )
    }
  }
  if (!quota.length) quota.push(Text({ dimColor: true, wrap: 'wrap', children: [tr('qEmpty')] }))

  const top = [tabs, header, ...rename]
  if (tab === 'quota') return card([...top, ...quota])
  // Nothing recorded yet: say so in one line instead of drawing empty tables.
  if (t.n === 0) return card([...top, Text({ dimColor: true, children: [tr('nodata', { n: range })] })])

  // Totals: three columns when there is room, two otherwise.
  // The API splits a request's input three ways: cache read, cache write and the rest after
  // the last cache breakpoint (usually a few tokens). "Input (all)" is their sum, what the
  // model actually read; output tokens include thinking.
  const hit = cacheHit(t)
  const inAll = t.i + t.cr + t.cw
  const stats = [
    [tr('inAll'), tok(inAll)],
    [tr('out'), tok(t.o)],
    [tr('hit'), hit === null ? '—' : fmtPct(hit)],
    [tr('cr'), tok(t.cr)],
    [tr('cw'), tok(t.cw)],
    [tr('inp'), tok(t.i)],
  ]
  const perRow = inner >= 90 ? 3 : 2
  const statW = Math.floor((inner - (perRow - 1)) / perRow)
  const statRows = []
  for (let k = 0; k < stats.length; k += perRow) {
    statRows.push(row(stats.slice(k, k + perRow).map(([label, v]) => cell(statW, label + ' ' + v))))
  }
  const sumLine = tr('sum', { n: range, usd: usdOf(t), req: t.n }) + ' · ' + tr('total') + ' ' + tok(inAll + t.o)
  const summary = [Text({ bold: true, children: [sumLine] }), ...statRows]

  // Per-model rows: name, share, bar, value, and tokens when there is room. The bar takes
  // whatever width the other columns leave.
  const nameW = wide ? 20 : 14
  const fixed = nameW + 7 + 9 + (wide ? 10 : 0)
  const gaps = wide ? 4 : 3
  const barW = Math.max(6, Math.min(30, inner - fixed - gaps))
  const models = Object.entries(agg.byModel).sort((a, b) => b[1].usd - a[1].usd)
  const modelRows = models.map(([m, r]) => {
    const share = t.usd > 0 ? r.usd / t.usd : 0
    const cells = [
      cell(nameW, shortModel(m) + (priceOf(m) ? '' : ' ⚠ ' + tr('nopr'))),
      num(7, (share * 100).toFixed(1) + '%'),
      bar(barW, share),
      num(9, fmtUsd(r.usd)),
    ]
    if (wide) cells.push(num(10, tok(r.i + r.o + r.cr + r.cw)))
    return row(cells)
  })

  // Average TPS per model, fastest first; models with no measurable generation are left out.
  const tpsRows = models
    .map(([m, r]) => [m, avgTps(r)])
    .filter(([, v]) => v !== null)
    .sort((a, b) => b[1] - a[1])
    .map(([m, v]) => row([cell(nameW, shortModel(m)), num(9, v.toFixed(0) + ' t/s')]))
  const tpsSection = tpsRows.length ? [Text({ bold: true, children: [tr('tpsAvg')] }), ...tpsRows] : []

  let daily = []
  {
    const dayList = []
    for (let k = range - 1; k >= 0; k--) dayList.push(dayKey(new Date(now - k * 86400000)))
    const withData = dayList.filter((d) => (agg.byDay[d] || 0) > 0)
    const max = Math.max(0, ...withData.map((d) => agg.byDay[d]))
    const dayBarW = Math.max(6, Math.min(30, inner - 7 - 9 - 2))
    if (withData.length) {
      daily = [
        Text({ bold: true, children: [tr('daily')] }),
        ...withData.map((d) => row([cell(7, d.slice(5)), bar(dayBarW, agg.byDay[d] / max), num(9, fmtUsd(agg.byDay[d]))])),
      ]
    }
  }

  if (tab === 'models') return card([...top, Text({ bold: true, children: [tr('models')] }), ...modelRows, ...tpsSection])
  if (tab === 'daily') return card([...top, ...daily])
  return card([...top, ...summary])
}
