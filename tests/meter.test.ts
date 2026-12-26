import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

// Run with: claude plugin test .
// Every test runs on both surfaces that take input, and none depends on the host OS: the
// Windows and macOS/Linux account paths are both driven through mocked env vars and files.

const SURFACES = ['terminal', 'desktop'] as const
const NOW = Date.UTC(2026, 9, 2, 3, 0, 0)

const band = (columns = 120) =>
  ({
    component: 'AbovePrompt',
    props: { hasSurvey: false, isWorking: false, maxRows: 30, bodyColumns: columns, scroll: { offset: 0, bodyRows: 30 }, view: {} },
  }) as const

const footer = () => ({ component: 'SessionMode', props: { modes: ['focus'] } }) as const

const hash = async (uuid: string) => {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(uuid))
  return Array.from(new Uint8Array(buf))
    .slice(0, 4)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

type World = {
  env: Record<string, string>
  files?: Record<string, string>
  store?: Record<string, unknown>
  published?: string | null
  rateLimits?: { kind: string; percentUsed: number; resetsAt?: string }[]
  // While `on`, every store call is refused as the engine refuses a store file it cannot parse;
  // `wiped` turned on with it off, the store comes back empty, as when the broken file is deleted.
  broken?: { on: boolean; wiped?: boolean }
  // The key of every store write, in order.
  sets?: string[]
  // Every $.fs.write, in order, its path without a drive letter; what is written can be read back.
  written?: { path: string; text: string }[]
  // The session's transcript, at TRANSCRIPT; none kept when left out.
  transcript?: string
  // The merged settings, as $.settings.read answers them.
  settings?: Record<string, unknown>
}

const TRANSCRIPT = '/Users/me/.claude/projects/work/session-1.jsonl'
const latch = (atis: string) => JSON.stringify({ type: 'atis-latch', atis, sessionId: 'session-1' }) + '\n'

const BROKEN_FILE = 'C:\\Users\\me\\.claude\\plugins\\store\\muxue-meter_inline-0123456789ab.json'

// mock.store with the two above: a store in memory that can be broken and mended, and its writes.
function memStore(on: On, entries: Record<string, unknown>, w: World) {
  const data: Record<string, unknown> = { ...entries }
  const refused = () => {
    if (w.broken?.on) return { deny: 'muxue-meter@inline: store file ' + BROKEN_FILE + " is malformed (JSON Parse error: Unrecognized token '\\u0000')" }
    if (w.broken?.wiped) {
      for (const k of Object.keys(data)) delete data[k]
      w.broken.wiped = false
    }
    return null
  }
  on('store.get', ($, e) => refused() ?? { value: data[e.key] })
  on('store.set', ($, e) => {
    if (refused()) return refused()
    data[e.key] = JSON.parse(JSON.stringify(e.value))
    w.sets?.push(e.key)
    return { value: undefined }
  })
  on('store.delete', ($, e) => refused() ?? (delete data[e.key], { value: undefined }))
  on('store.keys', () => refused() ?? { value: Object.keys(data) })
}

// Answers every noun the plugin calls beneath it. Files are matched by path suffix, so the
// same table serves C:\Users\x and /Users/x homes.
function world(on: On, w: World) {
  const clock = mock.clock(on, { now: NOW })
  if (w.broken || w.sets) memStore(on, w.store ?? {}, w)
  else mock.store(on, w.store ?? {})
  mock.env(on, w.env)
  const files: Record<string, string> = {
    '/.claude-plugin/plugin.json': JSON.stringify({ version: '0.4.0' }),
    ...(w.transcript === undefined ? {} : { [TRANSCRIPT]: w.transcript }),
    ...(w.files ?? {}),
  }
  on('session.info', () => ({ value: { transcriptPath: w.transcript === undefined ? '' : TRANSCRIPT } as any }))
  on('fs.stat', ($, e) => {
    const hit = Object.keys(files).find((k) => e.path.replace(/\\/g, '/').endsWith(k))
    if (!hit) throw new Error('ENOENT: ' + e.path)
    return { value: { kind: 'file', size: files[hit].length, mtimeMs: NOW, isLink: false } as any }
  })
  on('fs.write', ($, e) => {
    const path = e.path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
    files[path] = e.text
    w.written?.push({ path, text: e.text })
    return { value: undefined }
  })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  // The engine's own drawing: the footer's mode labels joined by ' & ', nothing elsewhere.
  on('ui.render', ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    return e.component === 'SessionMode' ? Text({ children: [e.props.modes.join(' & ')] }) : Box({ children: [] })
  })
  on('settings.read', () => ({ value: w.settings ?? {} }))
  on('session.id', () => ({ value: 'session-1' }))
  on('fs.read', ($, e) => {
    const hit = Object.keys(files).find((k) => e.path.replace(/\\/g, '/').endsWith(k))
    if (!hit) throw new Error('ENOENT: ' + e.path)
    const text = files[hit]
    const from = e.offset ?? 0
    return { value: e.length === undefined ? text.slice(from) : text.slice(from, from + e.length) }
  })
  on('fs.list', () => ({ value: [] }))
  on('http.fetch', () =>
    w.published
      ? { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ version: w.published }) } }
      : { value: { status: 404, ok: false, headers: {}, text: '' } },
  )
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 200000 }, rateLimits: w.rateLimits ?? [] } }))
  on('session.measure', ($, e) => ({ changed: e.changed }))
  return clock
}

const start = ($: any, surface: string) => $.session.start({ cwd: '/work', surface, isInteractive: true })

test('desktop session: account from CLAUDE_CODE_ACCOUNT_UUID, labelled by masked e-mail', async ($, on) => {
  world(on, { env: { USERPROFILE: 'C:\\Users\\me', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop', CLAUDE_CODE_USER_EMAIL: 'alice@example.com' } })
  const id = await hash('uuid-desktop')
  await start($, 'desktop')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    const acct = await ui.find({ key: 'acct' })
    expect(acct?.props.options).toContainEqual({ value: id, label: expect.stringContaining('al…@example.com') })
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('macOS / Linux CLI session: no USERPROFILE, account read from $HOME/.claude.json', async ($, on) => {
  world(on, {
    env: { HOME: '/Users/mac' },
    files: { '/Users/mac/.claude.json': JSON.stringify({ oauthAccount: { accountUuid: 'uuid-cli', emailAddress: 'bob@example.org' } }) },
  })
  const id = await hash('uuid-cli')
  await start($, 'terminal')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    const acct = await ui.find({ key: 'acct' })
    expect(acct?.props.options).toContainEqual({ value: id, label: expect.stringContaining('bo…@example.org') })
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('CLI session with CLAUDE_CONFIG_DIR: account read from that directory, not the home one', async ($, on) => {
  world(on, {
    env: { USERPROFILE: 'C:\\Users\\mac', CLAUDE_CONFIG_DIR: 'C:\\Users\\mac\\.claude-b' },
    files: {
      '/Users/mac/.claude.json': JSON.stringify({ oauthAccount: { accountUuid: 'uuid-home', emailAddress: 'home@example.org' } }),
      '/Users/mac/.claude-b/.claude.json': JSON.stringify({ oauthAccount: { accountUuid: 'uuid-b', emailAddress: 'bee@example.org' } }),
    },
  })
  const id = await hash('uuid-b')
  await start($, 'terminal')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    const acct = await ui.find({ key: 'acct' })
    expect(acct?.props.options).toContainEqual({ value: id, label: expect.stringContaining('be…@example.org') })
    expect(acct?.props.options).not.toContainEqual(expect.objectContaining({ label: expect.stringContaining('ho…@example.org') }))
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('a newer published version shows the update badge', async ($, on) => {
  world(on, { env: { HOME: '/Users/mac' }, published: '0.5.0' })
  await start($, 'desktop')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    expect(await ui.find({ type: 'Text', text: /v0\.5\.0/ })).toBeDefined()
    // The command is shown in the card only, never run.
    expect(await ui.find({ type: 'Code' })).toBeUndefined()
    await ui.press({ key: 'upd' })
    const cmd = await ui.find({ type: 'Code' })
    expect(cmd?.props.source).toMatch(/^git -C ".+" pull --ff-only$/)
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('no update badge when the published version is not newer', async ($, on) => {
  world(on, { env: { HOME: '/Users/mac' }, published: '0.4.0' })
  await start($, 'desktop')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    expect(await ui.find({ type: 'Text', text: /⬆/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('narrow band: the status line drops to its compact form', async ($, on) => {
  world(on, { env: { HOME: '/Users/mac' } })
  await start($, 'desktop')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band(40) })
    expect(await ui.find({ type: 'Text', text: /^— t\/s · \$0\.00\/\$0\.00/ })).toBeDefined()
    await ui.unmount()
  }
})

test('atis: the status line and the footer entry show the latest atis-latch value', async ($, on) => {
  // The value sits far from the file's end, past one read chunk, and an older one comes before it.
  const filler = JSON.stringify({ type: 'user', text: 'x'.repeat(300 * 1024) }) + '\n'
  const w: World = { env: { HOME: '/Users/mac' }, transcript: latch('') + latch('9f4d1e78cfdce6ee') + filler }
  world(on, w)
  await start($, 'desktop')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    expect(await ui.find({ type: 'Text', text: / · atis 9f4d1e78$/ })).toBeDefined()
    await ui.press({ key: 'view-hidden' })
    const foot = await $.ui.mount({ plugin: 'muxue-meter', surface, ...footer() })
    expect((await foot.find({ key: 'meter-show' }))?.props.label).toContain(' · atis 9f4d')
    await foot.press({ key: 'meter-show' })
    await foot.unmount()
    await ui.unmount()
  }
})

test('atis: the latest value wins, and an empty one shows a word for none', async ($, on) => {
  world(on, {
    env: { HOME: '/Users/mac' },
    store: { cfg: { names: {}, hints: {}, range: '7', acct: 'all', exact: false, lang: 'en' } },
    transcript: latch('9f4d1e78cfdce6ee') + latch(''),
  })
  await start($, 'desktop')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    expect(await ui.find({ type: 'Text', text: / · atis none$/ })).toBeDefined()
    await ui.unmount()
  }
})

test('atis: nothing is shown without a transcript', async ($, on) => {
  world(on, { env: { HOME: '/Users/mac' } })
  await start($, 'desktop')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    expect(await ui.find({ type: 'Text', text: /atis/ })).toBeUndefined()
    await ui.unmount()
  }
})

test('view switch: hidden leaves the band to an entry in the footer, brief the status line, full the card', async ($, on) => {
  world(on, { env: { HOME: '/Users/mac' }, store: { cfg: { names: {}, hints: {}, range: '7', acct: 'all', exact: false, lang: 'en' } } })
  await start($, 'desktop')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    for (const key of ['view-hidden', 'view-brief', 'view-full']) expect(await ui.find({ key })).toBeDefined()
    // Brief by default: the status line, no card.
    expect(await ui.find({ type: 'Text', text: /Session \$/ })).toBeDefined()
    expect(await ui.find({ key: 'acct' })).toBeUndefined()
    const foot = await $.ui.mount({ plugin: 'muxue-meter', surface, ...footer() })
    expect(await foot.find({ key: 'meter-show' })).toBeUndefined()
    await ui.press({ key: 'view-hidden' })
    expect(await ui.find({ type: 'Text', text: /Session \$/ })).toBeUndefined()
    expect(await ui.find({ key: 'view-brief' })).toBeUndefined()
    // The footer entry, beside the engine's own labels, brings the status line back.
    expect(await foot.find({ type: 'Text', text: /^focus$/ })).toBeDefined()
    await foot.press({ key: 'meter-show' })
    expect(await foot.find({ key: 'meter-show' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Session \$/ })).toBeDefined()
    await foot.unmount()
    await ui.press({ key: 'view-full' })
    expect(await ui.find({ type: 'Text', text: /Session \$/ })).toBeDefined()
    expect(await ui.find({ key: 'acct' })).toBeDefined()
    // /meter from the card goes back to the status line.
    await $.command.run({ command: 'meter', args: '' } as any)
    expect(await ui.find({ key: 'acct' })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Session \$/ })).toBeDefined()
    await ui.unmount()
  }
})

test('a rename keeps names another session saved meanwhile', async ($, on) => {
  const other = await hash('uuid-other')
  world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' },
    store: {
      cfg: { names: { [other]: 'work' }, hints: {}, range: '7', acct: 'all', exact: false, lang: 'en' },
      's:old': { upd: NOW, days: { '2026-10-02': { [other]: { 'claude-opus-5-5': { i: 1, o: 1, cr: 0, cw: 0, n: 1, gms: 0, gtok: 0 } } } } },
    },
  })
  const id = await hash('uuid-desktop')
  await start($, 'desktop')
  const ui = await $.ui.mount({ plugin: 'muxue-meter', surface: 'desktop', ...band() })
  await ui.press({ key: 'view-full' })
  await ui.select({ key: 'acct', value: id })
  await ui.press({ key: 'edit-name' })
  await ui.input({ key: 'rename', text: 'home' })
  const acct = await ui.find({ key: 'acct' })
  expect(acct?.props.options).toContainEqual({ value: id, label: expect.stringContaining('home') })
  expect(acct?.props.options).toContainEqual({ value: other, label: 'work' })
  await ui.unmount()
})

// ---- quota estimate ----------------------------------------------------------------------

const H = 3600000
const BUCKET = 5 * 60000
const bucket = (t: number) => String(Math.floor(t / BUCKET))
const iso = (t: number) => new Date(t).toISOString()
const enCfg = { names: {}, hints: {}, range: '7', acct: 'all', exact: false, lang: 'en' }
const measure = ($: any, rateLimits: unknown[]) =>
  $.session.measure({ context: { window: 200000 }, rateLimits, changed: ['rateLimits'] })

test('quota: value recorded since the first reading divided by the rise of the fill', async ($, on) => {
  const id = await hash('uuid-desktop')
  world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' },
    store: {
      cfg: enCfg,
      // Another session of the same account read both windows at 0% two hours ago; $10 came
      // after that, $99 before it (not part of the rise).
      's:old': {
        upd: NOW,
        days: {},
        base: {
          [id]: {
            five_hour: { p: 0, r: NOW + 2 * H, at: NOW - 2 * H },
            seven_day: { p: 0, r: NOW + 72 * H, at: NOW - 2 * H },
          },
        },
        b: { [bucket(NOW - H)]: { [id]: { u: 10 } }, [bucket(NOW - 4 * H)]: { [id]: { u: 99 } } },
      },
    },
  })
  await start($, 'desktop')
  await measure($, [
    { kind: 'five_hour', percentUsed: 20, resetsAt: iso(NOW + 2 * H) },
    { kind: 'seven_day', percentUsed: 2, resetsAt: iso(NOW + 72 * H) },
  ])
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'tab-quota' })
    expect(await ui.find({ type: 'Text', text: /^Predicted 5h quota \$50\.00$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Predicted Week quota — \(after 3% more\)$/ })).toBeDefined()
    // Another tab: the quota rows give way, and the collapsed line still carries the fill.
    await ui.press({ key: 'tab-usage' })
    expect(await ui.find({ type: 'Text', text: /Predicted/ })).toBeUndefined()
    await ui.press({ key: 'view-brief' })
    expect(await ui.find({ type: 'Text', text: /· 5h 20% · Week 2%$/ })).toBeDefined()
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('quota: recording that started mid-window divides only what came after the first reading', async ($, on) => {
  const id = await hash('uuid-desktop')
  world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' },
    store: {
      cfg: enCfg,
      // Recording began an hour ago, inside a window already 88% full ($100 before the first
      // reading at 88%, $5 after it). Dividing $105 by 92% would give a tiny, wrong quota.
      's:old': {
        upd: NOW,
        days: {},
        base: { [id]: { five_hour: { p: 88, r: NOW + 3 * H, at: NOW - 40 * 60000 } } },
        b: { [bucket(NOW - 50 * 60000)]: { [id]: { u: 100 } }, [bucket(NOW - 20 * 60000)]: { [id]: { u: 5 } } },
      },
    },
  })
  await start($, 'terminal')
  // Only 4 points since the first reading: too few to divide by.
  await measure($, [{ kind: 'five_hour', percentUsed: 92, resetsAt: iso(NOW + 3 * H) }])
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'tab-quota' })
    expect(await ui.find({ type: 'Text', text: /^Predicted 5h quota — \(after 1% more\)$/ })).toBeDefined()
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
  // 10 points since the first reading: $5 / 10% = $50.
  await measure($, [{ kind: 'five_hour', percentUsed: 98, resetsAt: iso(NOW + 3 * H + 3000) }])
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'tab-quota' })
    expect(await ui.find({ type: 'Text', text: /^Predicted 5h quota \$50\.00$/ })).toBeDefined()
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('quota: an estimate saved by 0.5.0 drafts (a part divided by the whole fill) is ignored', async ($, on) => {
  const id = await hash('uuid-desktop')
  world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' },
    store: { cfg: enCfg, 's:old': { upd: NOW, days: {}, est: { [id]: { seven_day: { q: 1.41, low: true, r: NOW + H, at: NOW - H } } } } },
  })
  await start($, 'desktop')
  await measure($, [{ kind: 'seven_day', percentUsed: 92, resetsAt: iso(NOW + 6 * H) }])
  const ui = await $.ui.mount({ plugin: 'muxue-meter', surface: 'desktop', ...band() })
  await ui.press({ key: 'view-full' })
  await ui.press({ key: 'tab-quota' })
  expect(await ui.find({ type: 'Text', text: /^Predicted Week quota — \(after 5% more\)$/ })).toBeDefined()
  await ui.unmount()
})

test('tabs are labelled in the chosen language; the toggle and language picker share the top line', async ($, on) => {
  world(on, { env: { HOME: '/Users/mac' }, store: { cfg: { ...enCfg, lang: 'zh-CN' } } })
  await start($, 'desktop')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    for (const [key, label] of [['tab-usage', '概览'], ['tab-quota', '额度'], ['tab-models', '模型'], ['tab-daily', '每日']]) {
      expect((await ui.find({ key }))?.props.label).toContain(label)
    }
    const right = await ui.find({ key: 'usage-right' })
    expect(right).toBeDefined()
    expect(await ui.find({ key: 'lang' })).toBeDefined()
    await ui.press({ key: 'view-brief' })
    expect(await ui.find({ key: 'lang' })).toBeUndefined()
    await ui.unmount()
  }
})

test('quota: each account keeps its own readings; selecting one hides the others', async ($, on) => {
  const id = await hash('uuid-desktop')
  const other = await hash('uuid-other')
  world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' },
    store: {
      cfg: { ...enCfg, names: { [other]: 'work' } },
      's:old': {
        upd: NOW,
        days: { '2026-10-02': { [other]: { 'claude-opus-5-5': { i: 1, o: 1, cr: 0, cw: 0, n: 1, gms: 0, gtok: 0 } } } },
        base: { [other]: { five_hour: { p: 0, r: NOW + H, at: NOW - 2 * H } } },
        b: { [bucket(NOW - H)]: { [other]: { u: 30 } } },
        rl: { [other]: { five_hour: { p: 60, r: NOW + H, at: NOW - 10 * 60000 } } },
      },
    },
  })
  await start($, 'desktop')
  // This session's account: nothing recorded, so it has no estimate and must not borrow the other's $30.
  await measure($, [{ kind: 'five_hour', percentUsed: 10, resetsAt: iso(NOW + 4 * H) }])
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'tab-quota' })
    expect(await ui.find({ type: 'Text', text: /^Predicted 5h quota \$50\.00$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Predicted 5h quota — \(after 5% more\)$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /· work$/ })).toBeDefined()
    await ui.select({ key: 'acct', value: id })
    expect(await ui.find({ type: 'Text', text: /\$50\.00/ })).toBeUndefined()
    await ui.select({ key: 'acct', value: 'all' })
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('quota: a resumed session keeps its own saved estimate', async ($, on) => {
  const id = await hash('uuid-desktop')
  world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' },
    store: {
      cfg: enCfg,
      's:session-1': { upd: NOW - 6 * H, days: {}, b: {}, est: { [id]: { five_hour: { q: 42, r: NOW - 5 * H, at: NOW - 6 * H, d: 2 } } } },
    },
  })
  await start($, 'desktop')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'tab-quota' })
    expect(await ui.find({ type: 'Text', text: /^Predicted 5h quota \$42\.00$/ })).toBeDefined()
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})


test("quota: a new window starts over from its own first reading", async ($, on) => {
  const id = await hash('uuid-desktop')
  world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' },
    store: {
      cfg: enCfg,
      // The last window ended an hour ago (its baseline at 40%); the new one was first read at 0%
      // 30 minutes ago, in another session.
      's:old': {
        upd: NOW,
        days: {},
        base: { [id]: { five_hour: { p: 40, r: NOW - H, at: NOW - 3 * H } } },
        rl: { [id]: { five_hour: { p: 95, r: NOW - H, at: NOW - 2 * H } } },
        b: { [bucket(NOW - 2 * H)]: { [id]: { u: 70 } }, [bucket(NOW - 20 * 60000)]: { [id]: { u: 6 } } },
      },
      's:new': { upd: NOW, days: {}, base: { [id]: { five_hour: { p: 0, r: NOW + 4.5 * H, at: NOW - 30 * 60000 } } } },
    },
  })
  await start($, 'desktop')
  await measure($, [{ kind: 'five_hour', percentUsed: 6, resetsAt: iso(NOW + 4.5 * H) }])
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'tab-quota' })
    // $6 in the new window over its 6%; the old window's $70 and its baseline play no part.
    expect(await ui.find({ type: 'Text', text: /^Predicted 5h quota \$100$/ })).toBeDefined()
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('quota: a window reset early (its fill fell, resetsAt kept) starts over from the fall', async ($, on) => {
  const id = await hash('uuid-desktop')
  world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' },
    store: {
      cfg: enCfg,
      // The week was first read at 0% three days ago and filled to 96% ($300); a reset card then
      // emptied it without moving resetsAt, and another session read it at 0% two hours ago.
      's:before': {
        upd: NOW,
        days: {},
        base: { [id]: { seven_day: { p: 0, r: NOW + 48 * H, at: NOW - 72 * H } } },
        rl: { [id]: { seven_day: { p: 96, r: NOW + 48 * H, at: NOW - 3 * H } } },
        b: { [bucket(NOW - 24 * H)]: { [id]: { u: 300 } } },
      },
      's:after': {
        upd: NOW,
        days: {},
        base: { [id]: { seven_day: { p: 0, r: NOW + 48 * H + 3000, at: NOW - 2 * H } } },
        b: { [bucket(NOW - H)]: { [id]: { u: 25 } } },
      },
    },
  })
  await start($, 'desktop')
  await measure($, [{ kind: 'seven_day', percentUsed: 10, resetsAt: iso(NOW + 48 * H) }])
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'tab-quota' })
    // $25 since the reset over 10%; the $300 from before it is not divided by the new fill.
    expect(await ui.find({ type: 'Text', text: /^Predicted Week quota \$250$/ })).toBeDefined()
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('quota: a session open across an early reset starts over from its first reading after it', async ($, on) => {
  const id = await hash('uuid-desktop')
  const clock = world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' },
    store: { cfg: enCfg, 's:other': { upd: NOW, days: {}, b: { [bucket(NOW - H)]: { [id]: { u: 200 } }, [bucket(NOW + H)]: { [id]: { u: 20 } } } } },
  })
  await start($, 'desktop')
  await measure($, [{ kind: 'seven_day', percentUsed: 80, resetsAt: iso(NOW + 48 * H) }])
  // A reset card empties the week; resetsAt stays put.
  await clock.advance(30 * 60000)
  await measure($, [{ kind: 'seven_day', percentUsed: 0, resetsAt: iso(NOW + 48 * H) }])
  await clock.advance(2 * H)
  await measure($, [{ kind: 'seven_day', percentUsed: 8, resetsAt: iso(NOW + 48 * H) }])
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'tab-quota' })
    // $20 since the 0% reading over 8%.
    expect(await ui.find({ type: 'Text', text: /^Predicted Week quota \$250$/ })).toBeDefined()
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('quota: a CLI session whose ~/.claude.json names another account is filed under the true one', async ($, on) => {
  const named = await hash('uuid-cli')
  const real = await hash('uuid-real')
  world(on, {
    env: { HOME: '/Users/mac' },
    files: { '/Users/mac/.claude.json': JSON.stringify({ oauthAccount: { accountUuid: 'uuid-cli', emailAddress: 'bob@example.org' } }) },
    store: {
      cfg: { ...enCfg, names: { [named]: 'named', [real]: 'real' } },
      // Desktop sessions (account from the env var) saw each account's own week.
      's:a': {
        upd: NOW,
        src: 'env',
        days: { '2026-10-02': { [named]: { 'claude-opus-5-5': { i: 1, o: 1, cr: 0, cw: 0, n: 1, gms: 0, gtok: 0 } } } },
        base: { [named]: { seven_day: { p: 10, r: NOW + 100 * H, at: NOW - H } } },
      },
      's:b': {
        upd: NOW,
        src: 'env',
        days: {},
        base: { [real]: { five_hour: { p: 0, r: NOW + 3 * H, at: NOW - 2 * H }, seven_day: { p: 30, r: NOW + 50 * H, at: NOW - 2 * H } } },
      },
      // This CLI session, under the named account, already spent $10 an hour ago.
      's:session-1': {
        upd: NOW,
        src: 'file',
        days: {},
        b: { [bucket(NOW - H)]: { [named]: { u: 10 } } },
        base: { [named]: { seven_day: { p: 31, r: NOW + 50 * H, at: NOW - 90 * 60000 } } },
      },
    },
  })
  await start($, 'terminal')
  // Its readings carry the real account's week: they, and the $10, are the real account's.
  await measure($, [
    { kind: 'five_hour', percentUsed: 20, resetsAt: iso(NOW + 3 * H) },
    { kind: 'seven_day', percentUsed: 35, resetsAt: iso(NOW + 50 * H) },
  ])
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    const acct = await ui.find({ key: 'acct' })
    expect(acct?.props.options).toContainEqual({ value: real, label: 'real (current)' })
    await ui.press({ key: 'tab-quota' })
    expect(await ui.find({ type: 'Text', text: /· real$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Predicted 5h quota \$50\.00$/ })).toBeDefined()
    // The named account keeps only its own week, at 10%, with nothing to divide.
    await ui.select({ key: 'acct', value: named })
    expect(await ui.find({ type: 'Text', text: /\$50\.00/ })).toBeUndefined()
    await ui.select({ key: 'acct', value: 'all' })
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('quota: a session that changed accounts midway keeps what it spent before on the old one', async ($, on) => {
  const named = await hash('uuid-cli')
  const real = await hash('uuid-real')
  world(on, {
    env: { HOME: '/Users/mac' },
    files: { '/Users/mac/.claude.json': JSON.stringify({ oauthAccount: { accountUuid: 'uuid-cli', emailAddress: 'bob@example.org' } }) },
    store: {
      cfg: { ...enCfg, names: { [named]: 'named', [real]: 'real' } },
      // Desktop sessions saw each account's own week and 5h window.
      's:a': {
        upd: NOW,
        src: 'env',
        days: {},
        base: { [named]: { five_hour: { p: 0, r: NOW + 2 * H, at: NOW - 4 * H }, seven_day: { p: 10, r: NOW + 100 * H, at: NOW - 4 * H } } },
        rl: { [named]: { five_hour: { p: 40, r: NOW + 2 * H, at: NOW - 30 * 60000 }, seven_day: { p: 10, r: NOW + 100 * H, at: NOW - 30 * 60000 } } },
      },
      's:b': {
        upd: NOW,
        src: 'env',
        days: {},
        base: { [real]: { five_hour: { p: 0, r: NOW + H, at: NOW - 4 * H }, seven_day: { p: 30, r: NOW + 50 * H, at: NOW - 4 * H } } },
      },
      // This CLI session spent $10 on the named account, then was switched to the real one and
      // first read its week 90 minutes ago, after which it spent $5.
      's:session-1': {
        upd: NOW,
        src: 'file',
        days: {},
        b: { [bucket(NOW - 3 * H)]: { [named]: { u: 10 } }, [bucket(NOW - H)]: { [named]: { u: 5 } } },
        base: { [named]: { seven_day: { p: 31, r: NOW + 50 * H, at: NOW - 90 * 60000 } } },
      },
    },
  })
  await start($, 'terminal')
  await measure($, [
    { kind: 'five_hour', percentUsed: 10, resetsAt: iso(NOW + H) },
    { kind: 'seven_day', percentUsed: 35, resetsAt: iso(NOW + 50 * H) },
  ])
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'tab-quota' })
    // Real: $5 over 10 points. Named: $10 over 40 points.
    expect(await ui.find({ type: 'Text', text: /^Predicted 5h quota \$50\.00$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^Predicted 5h quota \$25\.00$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /\$150\.00/ })).toBeUndefined()
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('a session whose own saved doc is unreadable still counts the other sessions', async ($, on) => {
  const other = await hash('uuid-other')
  world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' },
    store: {
      cfg: enCfg,
      's:session-1': 'not a doc',
      's:old': { upd: NOW, days: { '2026-10-02': { [other]: { 'claude-sonnet-5-5': { i: 0, o: 1e6, cr: 0, cw: 0, n: 1, gms: 0, gtok: 0 } } } } },
    },
  })
  await start($, 'desktop')
  const ui = await $.ui.mount({ plugin: 'muxue-meter', surface: 'desktop', ...band() })
  await ui.press({ key: 'view-full' })
  expect(await ui.find({ type: 'Text', text: /API-equivalent value \$10\.00/ })).toBeDefined()
  await ui.unmount()
})

test('expanded at desktop width: the status line keeps labels instead of the compact form', async ($, on) => {
  world(on, { env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' }, store: { cfg: { ...enCfg, lang: 'zh-CN' } } })
  await start($, 'desktop')
  await measure($, [
    { kind: 'five_hour', percentUsed: 14, resetsAt: iso(NOW + 2 * H) },
    { kind: 'seven_day', percentUsed: 92, resetsAt: iso(NOW + 6 * H) },
  ])
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band(100) })
    await ui.press({ key: 'view-full' })
    expect(await ui.find({ type: 'Text', text: /当前会话 \$0\.00 · 今日 \$0\.00 .*5小时 14% · 每周 92%$/ })).toBeDefined()
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('an impossible speed (a timing glitch) is neither shown nor recorded', async ($, on) => {
  const clock = world(on, { env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' }, store: { cfg: enCfg } })
  const usage = { model: 'claude-opus-5-5', input_tokens: 10, output_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  // 1000 tokens whose first chunk came 0.5 s before the stop: 2000 tok/s, more than any model streams.
  on('turn.step', async function* ($: any, e: any, next: any) {
    await clock.advance(10000)
    yield { kind: 'text', index: 0, text: 'hi' }
    await clock.advance(500)
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: 't', index: 0, answer: 'hi', toolUses: [], stopReason: 'end_turn', usage }
  } as any)
  await start($, 'desktop')
  const stream: any = $.turn.step({ turnId: 't', index: 0, model: 'claude-opus-5-5', messageCount: 1 } as any)
  for await (const _ of stream) {
  }
  await stream.result
  const ui = await $.ui.mount({ plugin: 'muxue-meter', surface: 'desktop', ...band() })
  expect(await ui.find({ type: 'Text', text: /^— tok\/s · Session \$0\.0\d/ })).toBeDefined()
  await ui.press({ key: 'view-full' })
  await ui.press({ key: 'tab-models' })
  expect(await ui.find({ type: 'Text', text: /t\/s$/ })).toBeUndefined()
  await ui.unmount()
})

test("a subagent's requests count toward the session, and several at once keep their own timing", async ($, on) => {
  const clock = world(on, { env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' }, store: { cfg: enCfg } })
  // Sonnet 5.5 output at $10 per million: 100k tokens = $1.00 per request.
  const usage = { model: 'claude-sonnet-5-5', input_tokens: 0, output_tokens: 100000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  on('turn.step', async function* ($: any, e: any, next: any) {
    yield { kind: 'text', index: 0, text: 'x' }
    await clock.advance(1000)
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer: 'x', toolUses: [], stopReason: 'end_turn', usage }
  } as any)
  await start($, 'desktop')
  const run = async (input: any) => {
    const stream: any = $.turn.step(input)
    for await (const _ of stream) {
    }
    await stream.result
  }
  await Promise.all([
    run({ turnId: 't', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 }),
    run({ turnId: 't', index: 0, model: 'claude-sonnet-5-5', messageCount: 1, agentId: 'agent-1' }),
    run({ turnId: 't', index: 0, model: 'claude-sonnet-5-5', messageCount: 1, agentId: 'agent-2' }),
  ])
  const ui = await $.ui.mount({ plugin: 'muxue-meter', surface: 'desktop', ...band() })
  expect(await ui.find({ type: 'Text', text: /Session \$3\.00/ })).toBeDefined()
  await ui.unmount()
})

test('Haiku 5.5 is priced by prompt length, and Sonnet 5.5 cache reads at $0.10', async ($, on) => {
  const clock = world(on, { env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' }, store: { cfg: enCfg } })
  const usages: Record<string, any> = {
    // 1M output at $0.50: a short prompt.
    a: { model: 'claude-haiku-5-5', input_tokens: 0, output_tokens: 1e6, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    // 150k prompt (over 100k, counting the cache read): 50k input at $0.50 + 100k cache read at $0.05 + 1M output at $2.50.
    b: { model: 'claude-haiku-5-5', input_tokens: 50000, output_tokens: 1e6, cache_read_input_tokens: 100000, cache_creation_input_tokens: 0 },
    // 10M cache read at $0.10.
    c: { model: 'claude-sonnet-5-5', input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1e7, cache_creation_input_tokens: 0 },
  }
  on('turn.step', async function* ($: any, e: any, next: any) {
    const usage = usages[e.turnId]
    yield { kind: 'text', index: 0, text: 'x' }
    await clock.advance(1000)
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: 0, answer: 'x', toolUses: [], stopReason: 'end_turn', usage }
  } as any)
  await start($, 'desktop')
  for (const turnId of Object.keys(usages)) {
    const stream: any = $.turn.step({ turnId, index: 0, model: usages[turnId].model, messageCount: 1 } as any)
    for await (const _ of stream) {
    }
    await stream.result
  }
  // 0.50 + (0.025 + 0.005 + 2.50) + 1.00
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    expect(await ui.find({ type: 'Text', text: /Session \$4\.03/ })).toBeDefined()
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'tab-models' })
    expect(await ui.find({ type: 'Text', text: /haiku-5-5@long/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /no price/ })).toBeUndefined()
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('Opus 5.6, Sonnet 5.6 and fast mode have their own prices, and an unlisted version has none', async ($, on) => {
  const clock = world(on, { env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' }, store: { cfg: enCfg } })
  const none = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  const usages: Record<string, any> = {
    // 1M output at $20 + 10M cache read at $0.20 (Opus 5 would be $25 and $0.50).
    a: { ...none, model: 'claude-opus-5-6', output_tokens: 1e6, cache_read_input_tokens: 1e7 },
    // 10M cache read at $0.10 (Sonnet 5 would be $0.20).
    b: { ...none, model: 'claude-sonnet-5-6', cache_read_input_tokens: 1e7 },
    // 1M output at $80.
    c: { ...none, model: 'claude-fable-5-2', output_tokens: 1e6, speed: 'fast' },
    // Dated ids: Opus 4.5 at $25, Opus 4 at $75.
    d: { ...none, model: 'claude-opus-4-5-20251101', output_tokens: 1e6 },
    e: { ...none, model: 'claude-opus-4-20250514', output_tokens: 1e6 },
    // Not in the table: no price, rather than Opus 5's.
    f: { ...none, model: 'claude-opus-5-99', output_tokens: 1e6 },
  }
  on('turn.step', async function* ($: any, e: any, next: any) {
    const usage = usages[e.turnId]
    yield { kind: 'text', index: 0, text: 'x' }
    await clock.advance(1000)
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: 0, answer: 'x', toolUses: [], stopReason: 'end_turn', usage }
  } as any)
  await start($, 'desktop')
  for (const turnId of Object.keys(usages)) {
    const stream: any = $.turn.step({ turnId, index: 0, model: usages[turnId].model, messageCount: 1 } as any)
    for await (const _ of stream) {
    }
    await stream.result
  }
  // (20 + 2) + 1 + 80 + 25 + 75
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    expect(await ui.find({ type: 'Text', text: /Session ≥\$203/ })).toBeDefined()
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'tab-models' })
    expect(await ui.find({ type: 'Text', text: /opus-5-99 ⚠/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /(opus-5-6|sonnet-5-6|fable-5-2|opus-4).* ⚠/ })).toBeUndefined()
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('Fable 5.2 and Mythos 5.2 are priced at $8 / $40, cache read $0.20', async ($, on) => {
  const clock = world(on, { env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' }, store: { cfg: enCfg } })
  const usages: Record<string, any> = {
    // 1M output at $40.
    a: { model: 'claude-fable-5-2', input_tokens: 0, output_tokens: 1e6, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    // 1M input at $8 + 10M cache read at $0.20 (Fable 5.1 would be $10 and $0.25).
    b: { model: 'claude-mythos-5-2', input_tokens: 1e6, output_tokens: 0, cache_read_input_tokens: 1e7, cache_creation_input_tokens: 0 },
  }
  on('turn.step', async function* ($: any, e: any, next: any) {
    const usage = usages[e.turnId]
    yield { kind: 'text', index: 0, text: 'x' }
    await clock.advance(1000)
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: 0, answer: 'x', toolUses: [], stopReason: 'end_turn', usage }
  } as any)
  await start($, 'desktop')
  for (const turnId of Object.keys(usages)) {
    const stream: any = $.turn.step({ turnId, index: 0, model: usages[turnId].model, messageCount: 1 } as any)
    for await (const _ of stream) {
    }
    await stream.result
  }
  // 40 + (8 + 2)
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    expect(await ui.find({ type: 'Text', text: /Session \$50\.00/ })).toBeDefined()
    await ui.unmount()
  }
})

// An account shows up in the picker only with tokens recorded: one request under it.
const used = (a: string) => ({ '2026-10-02': { [a]: { 'claude-opus-5-5': { i: 1, o: 1, cr: 0, cw: 0, n: 1, gms: 0, gtok: 0 } } } })

test('quota: a desktop session on another account than its env var is filed under the true one', async ($, on) => {
  const x = await hash('uuid-x')
  const y = await hash('uuid-y')
  world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-x' },
    store: {
      cfg: { ...enCfg, names: { [x]: 'xx', [y]: 'yy' } },
      // X's own week, and its 5h window still open at 99%.
      's:x': {
        upd: NOW,
        src: 'env',
        days: {},
        base: { [x]: { seven_day: { p: 50, r: NOW + 30 * H, at: NOW - 50 * H } } },
        rl: { [x]: { five_hour: { p: 99, r: NOW + 2 * H, at: NOW - 2 * H - 180000 }, seven_day: { p: 99, r: NOW + 30 * H, at: NOW - 2 * H - 180000 } } },
      },
      // A session still labelled X by its env var but running on Y: its readings carry Y's
      // week and an already closed 5h window, and are newer than X's own.
      's:stale': {
        upd: NOW,
        src: 'env',
        days: {},
        rl: { [x]: { five_hour: { p: 24, r: NOW - H, at: NOW - 2 * H }, seven_day: { p: 28, r: NOW + 80 * H, at: NOW - 2 * H } } },
        est: { [x]: { five_hour: { q: 31.9, r: NOW - H, at: NOW - 2 * H, d: 1 } } },
      },
      's:y': {
        upd: NOW,
        src: 'env',
        days: used(y),
        rl: { [y]: { five_hour: { p: 40, r: NOW + 3 * H, at: NOW - H }, seven_day: { p: 30, r: NOW + 80 * H, at: NOW - H } } },
      },
    },
  })
  await start($, 'desktop')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'tab-quota' })
    await ui.select({ key: 'acct', value: x })
    expect(await ui.find({ type: 'Text', text: /^99%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^28%$/ })).toBeUndefined()
    // The estimate made against X's spend does not follow the readings to Y.
    await ui.select({ key: 'acct', value: y })
    expect(await ui.find({ type: 'Text', text: /^40%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /\$31\.90/ })).toBeUndefined()
    await ui.select({ key: 'acct', value: 'all' })
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('quota: when env sessions contradict each other, the weeks most of them saw decide', async ($, on) => {
  const x = await hash('uuid-x')
  const y = await hash('uuid-y')
  const env = (a: string, r: number) => ({ upd: NOW, src: 'env', days: used(a), rl: { [a]: { seven_day: { p: 10, r, at: NOW - H } } } })
  world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-x' },
    store: {
      cfg: { ...enCfg, names: { [x]: 'xx', [y]: 'yy' } },
      's:x1': env(x, NOW + 30 * H),
      's:x2': env(x, NOW + 30 * H),
      's:y1': env(y, NOW + 80 * H),
      's:y2': env(y, NOW + 80 * H),
      // One env session of each account saw the other's week.
      's:bad-x': env(x, NOW + 80 * H),
      's:bad-y': env(y, NOW + 30 * H),
      // A CLI session rightly filed under Y, on Y's week.
      's:cli': {
        upd: NOW,
        src: 'file',
        days: used(y),
        rl: { [y]: { five_hour: { p: 37, r: NOW + 3 * H, at: NOW - 30 * 60000 }, seven_day: { p: 31, r: NOW + 80 * H, at: NOW - 30 * 60000 } } },
      },
    },
  })
  await start($, 'desktop')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    await ui.press({ key: 'tab-quota' })
    await ui.select({ key: 'acct', value: y })
    expect(await ui.find({ type: 'Text', text: /^37%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^31%$/ })).toBeDefined()
    await ui.select({ key: 'acct', value: x })
    expect(await ui.find({ type: 'Text', text: /^37%$/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /^10%$/ })).toBeDefined()
    await ui.select({ key: 'acct', value: 'all' })
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

// ---- store damage and backup -------------------------------------------------------------

const BACKUP = '/Users/mac/.claude/muxue-meter-backup/store-'
const copy = (at: number, data: Record<string, unknown>) => JSON.stringify({ v: 1, at, data })
// The texts drawn in the error colour (the prompt is in the system's language: cfg is unreadable).
const errorTexts = async (ui: any) => (await ui.findAll({ type: 'Text' })).filter((t: any) => t.props.color === 'error')
const brokenFile = async (ui: any) => (await ui.findAll({ type: 'Code' })).find((c: any) => c.props.source === BROKEN_FILE)

test('a damaged store: the band says usage is not saved and names the file, until the store works again', async ($, on) => {
  const broken = { on: true }
  const written: { path: string; text: string }[] = []
  const clock = world(on, {
    env: { HOME: '/Users/mac' },
    store: { cfg: enCfg, migrated: true },
    broken,
    written,
    files: { [BACKUP + '1.json']: copy(NOW - 2 * H, { migrated: true, cfg: enCfg }) },
  })
  await start($, 'terminal')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    // The status line and its warning, no instructions yet.
    expect(await errorTexts(ui)).toHaveLength(1)
    expect(await brokenFile(ui)).toBeUndefined()
    // The card adds what to do and the file to delete.
    await ui.press({ key: 'view-full' })
    expect(await errorTexts(ui)).toHaveLength(2)
    expect(await brokenFile(ui)).toBeDefined()
    await ui.press({ key: 'view-hidden' })
    const foot = await $.ui.mount({ plugin: 'muxue-meter', surface, ...footer() })
    expect((await foot.find({ key: 'meter-show' }))?.props.label).toMatch(/ !$/)
    await foot.press({ key: 'meter-show' })
    await foot.unmount()
    await ui.unmount()
  }
  // A store that cannot be read is never copied over a good copy.
  await clock.advance(10 * 60000)
  expect(written).toEqual([])
  // The file is removed: the next refresh finds the store working again.
  broken.on = false
  await clock.advance(15000)
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    expect(await errorTexts(ui)).toHaveLength(0)
    await ui.press({ key: 'view-full' })
    expect(await errorTexts(ui)).toHaveLength(0)
    expect(await brokenFile(ui)).toBeUndefined()
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
})

test('a wiped store gets back the newest good copy, keeping the names written since', async ($, on) => {
  const id = await hash('uuid-desktop')
  const other = await hash('uuid-other')
  const written: { path: string; text: string }[] = []
  world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' },
    // Wiped (no 'migrated'); a name was given since.
    store: { cfg: { ...enCfg, names: { [id]: 'home' } } },
    written,
    files: {
      [BACKUP + '1.json']: copy(NOW - 3 * H, { migrated: true, cfg: { ...enCfg, names: { [other]: 'stale' } } }),
      [BACKUP + '2.json']: copy(NOW - H, {
        migrated: true,
        cfg: { ...enCfg, names: { [other]: 'work' } },
        's:old': { upd: NOW - H, days: used(other) },
      }),
    },
  })
  await start($, 'desktop')
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    await ui.press({ key: 'view-full' })
    const acct = await ui.find({ key: 'acct' })
    expect(acct?.props.options).toContainEqual({ value: other, label: 'work' })
    expect(acct?.props.options).toContainEqual({ value: id, label: expect.stringContaining('home') })
    await ui.press({ key: 'view-brief' })
    await ui.unmount()
  }
  // The copy taken next holds the restored store and goes over the older copy, never the newer.
  expect(written.map((w) => w.path)).toEqual([BACKUP + '1.json'])
  const data = JSON.parse(written[0].text).data
  expect(data['s:old']).toBeDefined()
  expect(data.cfg.names).toEqual({ [other]: 'work', [id]: 'home' })
})

test('copies are taken every 30 minutes, each over the older one', async ($, on) => {
  const written: { path: string; text: string }[] = []
  const clock = world(on, { env: { HOME: '/Users/mac' }, store: { cfg: enCfg, migrated: true }, written })
  await start($, 'terminal')
  expect(written.map((w) => w.path)).toEqual([BACKUP + '1.json'])
  await clock.advance(25 * 60000)
  expect(written.length).toBe(1)
  await clock.advance(5 * 60000)
  await clock.advance(30 * 60000)
  expect(written.map((w) => w.path)).toEqual([BACKUP + '1.json', BACKUP + '2.json', BACKUP + '1.json'])
  expect(JSON.parse(written[2].text)).toMatchObject({ v: 1, at: NOW + 60 * 60000, data: { migrated: true, cfg: enCfg } })
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    expect(await errorTexts(ui)).toHaveLength(0)
    await ui.unmount()
  }
})

test('a session writes its usage at most every 30 seconds', async ($, on) => {
  const sets: string[] = []
  const clock = world(on, { env: { HOME: '/Users/mac' }, store: { cfg: enCfg, migrated: true }, sets })
  const writes = () => sets.filter((k) => k.startsWith('s:')).length
  const usage = { model: 'claude-opus-5-5', input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  on('turn.step', async function* ($: any, e: any, next: any) {
    yield { kind: 'text', index: 0, text: 'x' }
    await clock.advance(1000)
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: 0, answer: 'x', toolUses: [], stopReason: 'end_turn', usage }
  } as any)
  await start($, 'terminal')
  // Three responses within 18 seconds: nothing written yet.
  for (let k = 0; k < 3; k++) {
    const stream: any = $.turn.step({ turnId: 't' + k, index: 0, model: 'claude-opus-5-5', messageCount: 1 } as any)
    for await (const _ of stream) {
    }
    await stream.result
    await clock.advance(5000)
  }
  expect(writes()).toBe(0)
  await clock.advance(30000)
  expect(writes()).toBe(1)
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    expect(await ui.find({ type: 'Text', text: /Session \$/ })).toBeDefined()
    await ui.unmount()
  }
})

test('a session resumed while the store was broken keeps its earlier usage once the file is deleted', async ($, on) => {
  const id = await hash('uuid-desktop')
  const broken = { on: true, wiped: false }
  const written: { path: string; text: string }[] = []
  // Sonnet 5.5 output at $10 per million: 100k tokens = $1.00, once before the crash, once after.
  const row = { i: 0, o: 100000, cr: 0, cw: 0, n: 1, gms: 0, gtok: 0 }
  const before = { upd: NOW - H, days: { '2026-10-01': { [id]: { 'claude-sonnet-5-5': row } } } }
  const clock = world(on, {
    env: { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' },
    store: { cfg: enCfg, migrated: true, 's:session-1': before },
    broken,
    written,
    files: { [BACKUP + '1.json']: copy(NOW - H, { migrated: true, cfg: enCfg, 's:session-1': before }) },
  })
  const usage = { model: 'claude-sonnet-5-5', input_tokens: 0, output_tokens: 100000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  on('turn.step', async function* ($: any, e: any, next: any) {
    yield { kind: 'text', index: 0, text: 'x' }
    await clock.advance(1000)
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: 0, answer: 'x', toolUses: [], stopReason: 'end_turn', usage }
  } as any)
  await start($, 'desktop')
  const stream: any = $.turn.step({ turnId: 't', index: 0, model: 'claude-sonnet-5-5', messageCount: 1 } as any)
  for await (const _ of stream) {
  }
  await stream.result
  // The broken file is deleted: the store comes back empty, is restored, and the session's own
  // saved doc is read with what it recorded meanwhile added; then flushed, then copied.
  broken.on = false
  broken.wiped = true
  await clock.advance(15000)
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface, ...band() })
    expect(await ui.find({ type: 'Text', text: /Session \$2\.00/ })).toBeDefined()
    expect(await errorTexts(ui)).toHaveLength(0)
    await ui.unmount()
  }
  await clock.advance(5 * 60000)
  const last = JSON.parse(written[written.length - 1].text).data['s:session-1']
  const outTokens = Object.values(last.days as Record<string, any>).reduce((n, byAcct) => n + byAcct[id]['claude-sonnet-5-5'].o, 0)
  expect(outTokens).toBe(200000)
})

// ---- cache lifetime ----------------------------------------------------------------------

// Answers every step with what `answers` holds under its turnId: the usage, and how long it takes
// after its headers (ms, a second when left out).
function answering(on: On, clock: any, answers: Record<string, { usage: any; ms?: number }>) {
  on('turn.step', async function* ($: any, e: any, next: any) {
    const { usage, ms = 1000 } = answers[e.turnId]
    yield { kind: 'text', index: 0, text: 'x' }
    yield { kind: 'text', index: 0, text: 'y' }
    await clock.advance(ms)
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: 0, answer: 'x', toolUses: [], stopReason: 'end_turn', usage }
  } as any)
}
const step = async ($: any, turnId: string, agentId?: string) => {
  const stream: any = $.turn.step({ turnId, index: 0, model: 'claude-opus-5-6', messageCount: 1, ...(agentId ? { agentId } : {}) } as any)
  for await (const _ of stream) {
  }
  await stream.result
}
const opus = (more: Record<string, unknown>) => ({
  model: 'claude-opus-5-6', input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...more,
})

// 1M tokens written to the cache by Opus 5.6: $5 for five minutes, $8 for an hour.
const PLAN = [{ kind: 'five_hour', percentUsed: 10, resetsAt: iso(NOW + 3 * H) }]
const ACCOUNT = { HOME: '/Users/mac', CLAUDE_CODE_ACCOUNT_UUID: 'uuid-desktop' }
const SUB_1H = 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL'
const CACHE_CASES: [string, Partial<World>, { main: number; sub: number }][] = [
  ['a subscription by default', { rateLimits: PLAN }, { main: 8, sub: 5 }],
  ['subagents set to 1h', { rateLimits: PLAN, settings: { subagentPromptCacheTtl: '1h' } }, { main: 8, sub: 8 }],
  ['the variable over the setting', { rateLimits: PLAN, settings: { subagentPromptCacheTtl: '5m' }, env: { ...ACCOUNT, [SUB_1H]: '1h' } }, { main: 8, sub: 8 }],
  ['an unknown value is ignored', { rateLimits: PLAN, settings: { subagentPromptCacheTtl: '2h', promptCacheTtl: '5m' } }, { main: 5, sub: 5 }],
  ['5m forced over everything', { rateLimits: PLAN, settings: { subagentPromptCacheTtl: '1h' }, env: { ...ACCOUNT, FORCE_PROMPT_CACHING_5M: '1' } }, { main: 5, sub: 5 }],
  ['1h asked for without a subscription', { env: { ...ACCOUNT, ANTHROPIC_API_KEY: 'k', ENABLE_PROMPT_CACHING_1H: '1' } }, { main: 8, sub: 8 }],
  ['an API key', { env: { ...ACCOUNT, ANTHROPIC_API_KEY: 'k' } }, { main: 5, sub: 5 }],
  ['usage credits, the window full', { rateLimits: [{ ...PLAN[0], percentUsed: 100 }] }, { main: 5, sub: 5 }],
]
for (const [what, w, price] of CACHE_CASES) {
  test('cache writes, ' + what + ': $' + price.main + ' in the main conversation, $' + price.sub + ' in a subagent', async ($, on) => {
    const clock = world(on, { env: ACCOUNT, store: { cfg: enCfg }, ...w })
    answering(on, clock, { t: { usage: opus({ cache_creation_input_tokens: 1e6 }) } })
    await start($, 'desktop')
    const ui = await $.ui.mount({ plugin: 'muxue-meter', surface: 'desktop', ...band() })
    await step($, 't')
    expect(await ui.find({ type: 'Text', text: new RegExp('Session \\$' + price.main + '\\.00') })).toBeDefined()
    await step($, 't', 'agent-1')
    expect(await ui.find({ type: 'Text', text: new RegExp('Session \\$' + (price.main + price.sub) + '\\.00') })).toBeDefined()
    await ui.unmount()
  })
}

test('cache writes: what the response says was kept for an hour goes before the settings', async ($, on) => {
  const clock = world(on, { env: ACCOUNT, store: { cfg: enCfg }, rateLimits: PLAN })
  const split = { ephemeral_1h_input_tokens: 500000, ephemeral_5m_input_tokens: 500000 }
  answering(on, clock, { t: { usage: opus({ cache_creation_input_tokens: 1e6, cache_creation: split }) } })
  await start($, 'desktop')
  await step($, 't', 'agent-1')
  const ui = await $.ui.mount({ plugin: 'muxue-meter', surface: 'desktop', ...band() })
  // $4 + $2.50
  expect(await ui.find({ type: 'Text', text: /Session \$6\.50/ })).toBeDefined()
  await ui.unmount()
})

// ---- quota estimate: cutting at the readings -----------------------------------------------

test('quota: what was spent just after the first reading counts, though they share a bucket', async ($, on) => {
  const id = await hash('uuid-desktop')
  const at = NOW - 60 * 60000
  world(on, {
    env: ACCOUNT,
    store: {
      cfg: enCfg,
      // $7 before the first reading, $13 a minute after it, $5 later: $18 over 30 points.
      's:old': {
        upd: NOW,
        days: {},
        base: { [id]: { five_hour: { p: 0, r: NOW + 2 * H, at: at + 60000 } } },
        b: {
          [bucket(at)]: { [id]: { u: 20, s: [[at + 30000, 7], [at + 120000, 13]] } },
          [bucket(at + 20 * 60000)]: { [id]: { u: 5 } },
        },
      },
    },
  })
  await start($, 'desktop')
  await measure($, [{ kind: 'five_hour', percentUsed: 30, resetsAt: iso(NOW + 2 * H) }])
  const ui = await $.ui.mount({ plugin: 'muxue-meter', surface: 'desktop', ...band() })
  await ui.press({ key: 'view-full' })
  await ui.press({ key: 'tab-quota' })
  expect(await ui.find({ type: 'Text', text: /^Predicted 5h quota \$60\.00$/ })).toBeDefined()
  await ui.unmount()
})

test('quota: a reading brought by a long response is as old as its headers, not an early reset', async ($, on) => {
  const id = await hash('uuid-desktop')
  const clock = world(on, {
    env: ACCOUNT,
    store: {
      cfg: enCfg,
      // Another session read 40% five minutes from now, $20 after the window's first reading at 0%.
      's:other': {
        upd: NOW,
        days: {},
        base: { [id]: { five_hour: { p: 0, r: NOW + 3 * H, at: NOW - H } } },
        rl: { [id]: { five_hour: { p: 40, r: NOW + 3 * H, at: NOW + 5 * 60000 } } },
        b: { [bucket(NOW - 30 * 60000)]: { [id]: { u: 20 } } },
      },
    },
  })
  // Eight minutes of answering: its headers said 10%.
  answering(on, clock, { t: { usage: opus({ output_tokens: 50000 }), ms: 8 * 60000 } })
  await start($, 'desktop')
  await step($, 't')
  await measure($, [{ kind: 'five_hour', percentUsed: 10, resetsAt: iso(NOW + 3 * H) }])
  const ui = await $.ui.mount({ plugin: 'muxue-meter', surface: 'desktop', ...band() })
  // The newest reading stays the other session's 40%, and its estimate $20 / 40%.
  expect(await ui.find({ type: 'Text', text: /· 5h 40%/ })).toBeDefined()
  await ui.press({ key: 'view-full' })
  await ui.press({ key: 'tab-quota' })
  expect(await ui.find({ type: 'Text', text: /^Predicted 5h quota \$50\.00$/ })).toBeDefined()
  await ui.unmount()
})

test('quota: sessions a point apart are not an early reset', async ($, on) => {
  const id = await hash('uuid-desktop')
  world(on, {
    env: ACCOUNT,
    store: {
      cfg: enCfg,
      's:a': {
        upd: NOW,
        days: {},
        base: { [id]: { five_hour: { p: 0, r: NOW + 3 * H, at: NOW - H } } },
        rl: { [id]: { five_hour: { p: 21, r: NOW + 3 * H, at: NOW - 60000 } } },
        b: { [bucket(NOW - 30 * 60000)]: { [id]: { u: 10 } } },
      },
    },
  })
  await start($, 'desktop')
  await measure($, [{ kind: 'five_hour', percentUsed: 20, resetsAt: iso(NOW + 3 * H) }])
  const ui = await $.ui.mount({ plugin: 'muxue-meter', surface: 'desktop', ...band() })
  await ui.press({ key: 'view-full' })
  await ui.press({ key: 'tab-quota' })
  expect(await ui.find({ type: 'Text', text: /^Predicted 5h quota \$50\.00$/ })).toBeDefined()
  await ui.unmount()
})

test('single spends are saved for the last hour and for buckets a reading falls in, and dropped elsewhere', async ($, on) => {
  const id = await hash('uuid-desktop')
  const cell = (t: number) => ({ [id]: { u: 1, s: [[t, 1]] } })
  const sets: string[] = []
  const written: { path: string; text: string }[] = []
  const clock = world(on, {
    env: ACCOUNT,
    sets,
    written,
    store: {
      cfg: enCfg,
      migrated: true,
      's:session-1': {
        upd: NOW,
        days: { '2026-10-02': { [id]: {} } },
        base: { [id]: { seven_day: { p: 0, r: NOW + 48 * H, at: NOW - 5 * H } } },
        b: { [bucket(NOW - 5 * H)]: cell(NOW - 5 * H), [bucket(NOW - 3 * H)]: cell(NOW - 3 * H), [bucket(NOW)]: cell(NOW) },
      },
    },
  })
  answering(on, clock, { t: { usage: opus({ output_tokens: 1000 }) } })
  await start($, 'desktop')
  await step($, 't')
  await clock.advance(36 * 60000)
  const saved = JSON.parse(written[written.length - 1].text).data['s:session-1'].b
  expect(saved[bucket(NOW - 5 * H)][id].s).toHaveLength(1)
  expect(saved[bucket(NOW - 3 * H)][id]).toEqual({ u: 1 })
  expect(saved[bucket(NOW)][id].s).toHaveLength(2)
})
