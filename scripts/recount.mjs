// Reprices what the meter recorded before 0.7.11, which counted every cache write at the five-minute
// price: the transcripts say how much was written for an hour. The value in the five-minute buckets
// and the saved quota estimates are made again from that. Tokens are never added or removed, a session
// without a transcript stays as it is, and running it twice changes nothing more.
//
//   node scripts/recount.mjs            say what would change
//   node scripts/recount.mjs --write    change it, after a copy of the store in muxue-meter-backup/
//
// A session that is still open holds its record in memory and writes it back over this one with its
// next response: run it again once that session is closed.

import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { acctFixes, BUCKET_MS, EST_V, estimate, modelKey, refiled, rowUsd } from '../hooks/register.js'

const KEEP_BUCKETS = 8 * 86400000
const HOUR = 3600000

const dayOf = (t) => {
  const d = new Date(t)
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-')
}
const bucketOf = (t) => Math.floor(t / BUCKET_MS)
const total = (list, f) => list.reduce((n, v) => n + f(v), 0)

// One response from a transcript line, or null: when it ended, its row, and its value at the prices
// before (usd5m) and now (usd).
export function response(line) {
  if (!line.includes('"usage"')) return null
  let o
  try {
    o = JSON.parse(line)
  } catch {
    return null
  }
  const u = o.message?.usage
  if (o.type !== 'assistant' || !u || !/^claude-/.test(o.message.model || '')) return null
  const model = modelKey(o.message.model, u)
  const row = {
    i: u.input_tokens || 0,
    o: u.output_tokens || 0,
    cr: u.cache_read_input_tokens || 0,
    cw: u.cache_creation_input_tokens || 0,
    c1: u.cache_creation?.ephemeral_1h_input_tokens || 0,
  }
  return { id: o.message.id, t: Date.parse(o.timestamp), model, row, usd5m: rowUsd(model, { ...row, c1: 0 }), usd: rowUsd(model, row) }
}

// A copy of a session's doc, repriced from its responses.
export function repriced(doc, responses, now) {
  const out = structuredClone(doc)
  const written = {}
  for (const r of responses) {
    const w = (written[dayOf(r.t) + ' ' + r.model] ||= { cw: 0, c1: 0 })
    w.cw += r.row.cw
    w.c1 += r.row.c1
  }
  const accts = new Set()
  let recorded = 0
  for (const [day, byAcct] of Object.entries(out.days || {})) {
    for (const [acct, models] of Object.entries(byAcct)) {
      accts.add(acct)
      for (const [model, row] of Object.entries(models)) {
        recorded += row.n
        const w = written[day + ' ' + model]
        if (w?.cw) row.c1 = Math.round((row.cw * w.c1) / w.cw)
      }
    }
  }

  // Everything recorded, on one account: the buckets are made again, with their single spends.
  if (accts.size === 1 && Math.abs(responses.length - recorded) <= recorded * 0.01) {
    const [acct] = accts
    const recent = responses.filter((r) => r.t > now - KEEP_BUCKETS)
    if (acct === 'unknown' || !recent.length) return out
    const x = new Set(Object.entries(out.b || {}).filter(([, byAcct]) => byAcct[acct]?.x).map(([k]) => k))
    out.b = {}
    for (const r of recent.sort((a, b) => a.t - b.t)) {
      const k = bucketOf(r.t)
      const cell = ((out.b[k] ||= {})[acct] ||= { u: 0, s: [], ...(x.has(String(k)) ? { x: 1 } : {}) })
      cell.u += r.usd
      cell.s.push([r.t, r.usd])
    }
    return out
  }

  // Otherwise each bucket grows by as much as its responses did, unless it already has: marked (r), or
  // recorded at the present prices, its value nearer to theirs.
  for (const [k, byAcct] of Object.entries(out.b || {})) {
    const own = responses.filter((r) => bucketOf(r.t) === Number(k))
    const before = total(own, (r) => r.usd5m)
    const after = total(own, (r) => r.usd)
    const cells = Object.values(byAcct)
    const u = total(cells, (c) => c.u || 0)
    if (!before || cells.some((c) => c.r) || Math.abs(u - after) <= Math.abs(u - before)) continue
    for (const cell of cells) {
      cell.u *= after / before
      cell.r = 1
      delete cell.s
    }
  }
  return out
}

// Saved estimates made again in the present way from the repriced docs; one whose reading is gone is
// dropped. Then the single spends no estimate can need any more.
export function finish(docs, now) {
  const list = Object.values(docs)
  const fixes = acctFixes(list)
  const view = list.map((s) => (fixes.has(s) ? refiled(s, fixes.get(s)) : s))
  for (const s of list) {
    for (const [acct, byKind] of Object.entries(s.est || {})) {
      const to = fixes.get(s)?.[acct]
      const real = to === undefined ? acct : to
      for (const [kind, e] of Object.entries(byKind)) {
        const rd = s.rl?.[acct]?.[kind]
        const { q } = real && rd && Math.abs(rd.r - e.r) < 600000 ? estimate(view, real, kind, rd) : { q: null }
        if (q === null) delete byKind[kind]
        else byKind[kind] = { q, r: e.r, at: e.at, d: EST_V, a: real }
      }
    }
  }
  const cut = new Set()
  for (const s of list) {
    for (const f of [s.base, s.rl]) for (const byKind of Object.values(f || {})) for (const v of Object.values(byKind)) cut.add(bucketOf(v.at))
  }
  for (const s of list) {
    for (const [k, byAcct] of Object.entries(s.b || {})) {
      if ((Number(k) + 1) * BUCKET_MS > now - HOUR || cut.has(Number(k))) continue
      for (const cell of Object.values(byAcct)) delete cell.s
    }
  }
}

const valueOf = (doc) =>
  total(Object.values(doc.days || {}), (byAcct) =>
    total(Object.values(byAcct), (models) => total(Object.entries(models), ([m, r]) => rowUsd(m, r))),
  )

async function transcripts(root, sids) {
  const files = []
  const under = async (dir, sid) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (e.isDirectory()) await under(join(dir, e.name), sid)
      else if (e.name.endsWith('.jsonl')) files.push({ sid, path: join(dir, e.name) })
    }
  }
  for (const project of await readdir(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const dir = join(root, project.name)
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const sid = e.name.replace(/\.jsonl$/, '')
      if (!sids.has(sid)) continue
      if (e.isDirectory()) await under(join(dir, e.name), sid)
      else files.push({ sid, path: join(dir, e.name) })
    }
  }
  const bySid = {}
  const next = async () => {
    for (let f = files.pop(); f; f = files.pop()) {
      const found = (bySid[f.sid] ||= new Map())
      for await (const line of createInterface({ input: createReadStream(f.path) })) {
        // A response is written once per content block, each time with its usage so far.
        const r = response(line)
        if (r) found.set(r.id, r)
      }
    }
  }
  await Promise.all(Array.from({ length: 8 }, next))
  return Object.fromEntries(Object.entries(bySid).map(([sid, m]) => [sid, [...m.values()]]))
}

async function main(write) {
  const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const stores = (await readdir(join(dir, 'plugins', 'store'))).filter((f) => /^muxue-meter_.*\.json$/.test(f))
  for (const name of stores) {
    const file = join(dir, 'plugins', 'store', name)
    const now = Date.now()
    const read = async () => JSON.parse(await readFile(file, 'utf8'))
    const store = await read()
    const keys = Object.keys(store).filter((k) => k.startsWith('s:') && store[k]?.days)
    const found = await transcripts(join(dir, 'projects'), new Set(keys.map((k) => k.slice(2))))
    const docs = {}
    for (const k of keys) docs[k] = repriced(store[k], found[k.slice(2)] || [], now)
    finish(docs, now)
    const changed = keys.filter((k) => JSON.stringify(docs[k]) !== JSON.stringify(store[k]))
    const used = keys.filter((k) => valueOf(store[k]) > 0)
    console.log(name)
    console.log(`  sessions with usage: ${used.length}, without a transcript: ${used.filter((k) => !found[k.slice(2)]?.length).length}`)
    console.log(`  value: $${total(keys, (k) => valueOf(store[k])).toFixed(2)} -> $${total(keys, (k) => valueOf(docs[k])).toFixed(2)}`)
    console.log(`  sessions to change: ${changed.length}`)
    if (!write || !changed.length) continue

    const backups = join(dir, 'muxue-meter-backup')
    await mkdir(backups, { recursive: true })
    const copy = join(backups, 'before-recount-' + now + '.json')
    await copyFile(file, copy)
    console.log('  copy: ' + copy)
    // Open sessions write this file too: only the sessions that have not moved since are replaced, in
    // the file as it is now, and what one of those writes brought back is replaced again.
    let left = changed
    for (let k = 0; k < 5 && left.length; k++) {
      const fresh = await read()
      for (const key of left) if (fresh[key]?.upd === store[key].upd) fresh[key] = docs[key]
      const tmp = file + '.recount'
      await writeFile(tmp, JSON.stringify(fresh, null, 2))
      await rename(tmp, file)
      await new Promise((done) => setTimeout(done, 2000))
      const after = await read()
      left = left.filter((key) => after[key]?.upd === store[key].upd && JSON.stringify(after[key]) !== JSON.stringify(docs[key]))
    }
    const after = await read()
    const moved = changed.filter((key) => JSON.stringify(after[key]) !== JSON.stringify(docs[key]))
    console.log(`  changed: ${changed.length - moved.length}` + (moved.length ? `, in use meanwhile and left: ${moved.map((k) => k.slice(2, 10)).join(' ')}` : ''))
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main(process.argv.includes('--write'))
