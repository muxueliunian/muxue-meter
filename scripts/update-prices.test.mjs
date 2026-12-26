import assert from 'node:assert/strict'
import { test } from 'node:test'
import { changes, merge, parsePage, render } from './update-prices.mjs'

const PAGE = `## Model pricing

| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |
| :---- | :---- | :---- | :---- | :---- | :---- |
| Claude Mythos 5.2 ([limited availability](https://example.com/1)) | $8 / MTok | $10 / MTok | $16 / MTok | $0.20 / MTok<sup>1</sup> | $40 / MTok |
| Claude Opus 5.6 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $20 / MTok |
| Claude Sonnet 4.5 ([retired, except on Amazon Bedrock (bedrock-runtime)](https://example.com/2)) | $3 / MTok | $3.75 / MTok | $6 / MTok | $0.30 / MTok | $15 / MTok |
| Claude Haiku 5.5 (for prompts up to 100,000 tokens) | $0.10 / MTok | $0.125 / MTok | $0.20 / MTok | $0.01 / MTok | $0.50 / MTok |
| Claude Haiku 5.5 (for prompts over 100,000 tokens) | $0.50 / MTok | $0.625 / MTok | $1 / MTok | $0.05 / MTok | $2.50 / MTok |

Notes.

### Fast mode pricing

| Model | Input | Output |
| ----- | ----- | ----- |
| Claude Opus 5.6 | $8 USD / MTok | $40 USD / MTok |

### Batch processing
`

test('reads standard, long-prompt and fast prices', () => {
  assert.deepEqual(parsePage(PAGE), {
    'mythos-5-2': { std: [8, 40, 10, 0.2, 16] },
    'opus-5-6': { std: [4, 20, 5, 0.2, 8], fast: [8, 40, 10, 0.4, 16] },
    'sonnet-4-5': { std: [3, 15, 3.75, 0.3, 6] },
    'haiku-5-5': { std: [0.1, 0.5, 0.125, 0.01, 0.2], long: { over: 100000, price: [0.5, 2.5, 0.625, 0.05, 1] } },
  })
})

test('keeps what the page dropped, and an unchanged page changes nothing', async () => {
  const old = { 'haiku-3-5': { std: [0.8, 4, 1, 0.08, 1.6] }, 'opus-5-6': { std: [5, 25, 6.25, 0.5, 10] } }
  const now = merge(old, parsePage(PAGE))
  assert.deepEqual(now['haiku-3-5'], old['haiku-3-5'])
  assert.equal(changes(old, now).length, 4)
  const { PRICES } = await import('data:text/javascript,' + encodeURIComponent(render(now)))
  assert.deepEqual(PRICES, now)
  assert.deepEqual(changes(PRICES, merge(PRICES, parsePage(PAGE))), [])
})

test('refuses a page it does not recognise', () => {
  const broken = {
    'renamed heading': ['## Model pricing', '## Models'],
    'renamed column': ['Cache hits and refreshes', 'Cache reads'],
    'renamed 1h column': ['1h cache writes', 'Long cache writes'],
    'fast table gone': ['### Fast mode pricing', '### Fast'],
    'other price format': ['$4 / MTok', 'from $4 / MTok'],
    'unknown model name': ['Claude Opus 5.6 |', 'Claude Next |'],
    'unknown note': ['limited availability', 'introductory price'],
    'long price without its limit': ['(for prompts up to 100,000 tokens)', '(for prompts up to 200,000 tokens)'],
    'implausible price': ['$20 / MTok', '$2 / MTok'],
  }
  for (const [what, [from, to]] of Object.entries(broken)) {
    assert.ok(PAGE.includes(from), what)
    assert.throws(() => parsePage(PAGE.replace(from, to)), undefined, what)
  }
})
