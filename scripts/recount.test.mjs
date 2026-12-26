import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUCKET_MS, EST_V } from '../hooks/register.js'
import { finish, repriced, response } from './recount.mjs'

const NOW = new Date(2026, 11, 26, 12, 0, 0).getTime()
const MIN = 60000
const bucket = (t) => Math.floor(t / BUCKET_MS)
// Opus 5.6 writing 1M tokens to the cache: $5 for five minutes, $8 for an hour.
const line = (id, t, hour) =>
  JSON.stringify({
    type: 'assistant',
    timestamp: new Date(t).toISOString(),
    message: {
      id,
      model: 'claude-opus-5-6',
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 1e6,
        cache_creation: { ephemeral_1h_input_tokens: hour ? 1e6 : 0, ephemeral_5m_input_tokens: hour ? 0 : 1e6 },
      },
    },
  })
const row = (n) => ({ i: 0, o: 0, cr: 0, cw: n * 1e6, n, gms: 0, gtok: 0 })

test('reads responses only', () => {
  assert.equal(response('{"type":"user","message":{"usage":1}}'), null)
  assert.equal(response('not json "usage"'), null)
  const r = response(line('a', NOW, true))
  assert.deepEqual([r.usd5m, r.usd, r.row.c1], [5, 8, 1e6])
})

test('prices what was written for an hour, in the rows and the buckets, once', () => {
  const at = NOW - 60 * MIN
  const responses = [response(line('main', at, true)), response(line('agent', at + 10 * MIN, false))]
  const doc = {
    days: { '2026-12-26': { a: { 'claude-opus-5-6': row(2) } } },
    b: { [bucket(at)]: { a: { u: 5 } }, [bucket(at + 10 * MIN)]: { a: { u: 5 } } },
  }
  const out = repriced(doc, responses, NOW)
  assert.equal(out.days['2026-12-26'].a['claude-opus-5-6'].c1, 1e6)
  assert.equal(out.days['2026-12-26'].a['claude-opus-5-6'].cw, 2e6)
  assert.deepEqual(out.b[bucket(at)].a, { u: 8, s: [[at, 8]] })
  assert.equal(out.b[bucket(at + 10 * MIN)].a.u, 5)
  assert.deepEqual(repriced(out, responses, NOW), out)
})

test('on two accounts, or with responses the meter missed, buckets are only scaled, once', () => {
  const at = NOW - 60 * MIN
  const responses = [response(line('x', at, true)), response(line('missed', at + 30 * MIN, true))]
  const doc = { days: { '2026-12-26': { a: { 'claude-opus-5-6': row(1) } } }, b: { [bucket(at)]: { a: { u: 5 } } } }
  const out = repriced(doc, responses, NOW)
  assert.deepEqual(out.b, { [bucket(at)]: { a: { u: 8, r: 1 } } })
  assert.equal(out.days['2026-12-26'].a['claude-opus-5-6'].n, 1)
  assert.deepEqual(repriced(out, responses, NOW), out)
})

test('a bucket holding less than its responses is still scaled only once', () => {
  const at = NOW - 60 * MIN
  const responses = [response(line('x', at, true)), response(line('y', at + 1000, true)), response(line('z', at + 2000, true))]
  const doc = { days: { '2026-12-26': { a: { 'claude-opus-5-6': row(1) } } }, b: { [bucket(at)]: { a: { u: 5 } } } }
  const out = repriced(doc, responses, NOW)
  assert.equal(out.b[bucket(at)].a.u, 8)
  assert.deepEqual(repriced(out, responses, NOW), out)
})

test('without a transcript a session stays as it is', () => {
  const doc = { days: { '2026-12-26': { a: { 'claude-opus-5-6': row(1) } } }, b: { 1: { a: { u: 5 } } } }
  assert.deepEqual(repriced(doc, [], NOW), doc)
})

test('estimates are made again, and one whose reading is gone is dropped', () => {
  const at = NOW - 60 * MIN
  const r = NOW + 120 * MIN
  const docs = {
    's:1': {
      days: {},
      b: { [bucket(at)]: { a: { u: 8, s: [[at + 1000, 8]] } }, [bucket(at - 60 * MIN)]: { a: { u: 1, s: [[at - 60 * MIN, 1]] } } },
      base: { a: { five_hour: { p: 0, r, at } } },
      rl: { a: { five_hour: { p: 16, r, at: at + 20 * MIN } } },
      est: { a: { five_hour: { q: 1, r, at: at + 20 * MIN, d: 1 }, seven_day: { q: 9, r, at, d: 1 } } },
    },
  }
  finish(docs, NOW)
  assert.deepEqual(docs['s:1'].est.a, { five_hour: { q: 50, r, at: at + 20 * MIN, d: EST_V, a: 'a' } })
  assert.equal(docs['s:1'].b[bucket(at)].a.s.length, 1)
  assert.equal(docs['s:1'].b[bucket(at - 60 * MIN)].a.s, undefined)
})
