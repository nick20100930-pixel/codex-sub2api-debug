'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const appScript = fs.readFileSync(
  path.join(__dirname, '..', 'gui', 'app.js'),
  'utf8'
)

function createFakeElement(id) {
  return {
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    className: '',
    disabled: false,
    checked: false,
    listeners: {},
    addEventListener(type, handler) {
      this.listeners[type] = handler
    },
    async click() {
      if (typeof this.listeners.click === 'function') {
        return this.listeners.click({ target: this })
      }
    }
  }
}

function createLocalStorage() {
  const store = new Map()
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null
    },
    setItem(key, value) {
      store.set(key, String(value))
    },
    removeItem(key) {
      store.delete(key)
    }
  }
}

function createGuiHarness(fetchImpl) {
  const elementIds = [
    'baseUrl',
    'email',
    'password',
    'pageSize',
    'confirm-delete',
    'scan-button',
    'delete-button',
    'copy-json',
    'status-pill',
    'message-box',
    'results-body',
    'raw-json',
    'metric-total',
    'metric-candidates',
    'metric-deleted',
    'summary-mode',
    'summary-time',
    'summary-backup'
  ]

  const elements = Object.fromEntries(elementIds.map((id) => [id, createFakeElement(id)]))
  const document = {
    getElementById(id) {
      return elements[id]
    }
  }
  const localStorage = createLocalStorage()
  const navigator = {
    clipboard: {
      async writeText() {}
    }
  }

  const context = {
    document,
    localStorage,
    navigator,
    fetch: fetchImpl,
    console: {
      log() {},
      warn() {},
      error() {}
    },
    JSON,
    Date,
    Intl,
    Promise,
    String,
    Number,
    Boolean,
    Object,
    Array,
    setTimeout,
    clearTimeout
  }
  context.window = context

  vm.runInNewContext(appScript, context, {
    filename: 'app.js'
  })

  return {
    elements,
    async flush() {
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
  }
}

test('GUI app updates summary after scan success', async () => {
  const fetchCalls = []
  const harness = createGuiHarness(async (url, options) => {
    fetchCalls.push({ url, options })
    return {
      ok: true,
      async json() {
        return {
          mode: 'scan',
          scanned_at: '2026-03-22T12:00:00.000Z',
          total_accounts: 2,
          candidates_count: 1,
          candidates: [
            {
              id: 42,
              name: 'demo@example.com',
              status: 'active',
              schedulable: true,
              codex_7d_used_percent: 100,
              codex_7d_reset_at: '2026-03-29T12:00:00.000Z',
              result: 'delete_candidate'
            }
          ]
        }
      }
    }
  })

  harness.elements['baseUrl'].value = 'https://example-sub2api.com'
  harness.elements['email'].value = 'admin@example.com'
  harness.elements['password'].value = 'secret'
  harness.elements['pageSize'].value = '100'

  await harness.elements['scan-button'].click()
  await harness.flush()

  assert.equal(fetchCalls.length, 1)
  assert.match(String(fetchCalls[0].url), /\/api\/scan$/)
  assert.equal(harness.elements['status-pill'].textContent, 'Scanned')
  assert.match(harness.elements['message-box'].textContent, /命中 1 个候选/)
  assert.equal(harness.elements['metric-total'].textContent, '2')
  assert.equal(harness.elements['metric-candidates'].textContent, '1')
  assert.match(harness.elements['results-body'].innerHTML, /demo@example\.com/)
  assert.equal(harness.elements['scan-button'].disabled, false)
  assert.equal(harness.elements['delete-button'].disabled, false)
})

test('GUI app recovers from delete timeout errors', async () => {
  const harness = createGuiHarness(async () => ({
    ok: false,
    async json() {
      return {
        error: 'Request timed out after 100ms'
      }
    }
  }))

  harness.elements['baseUrl'].value = 'https://example-sub2api.com'
  harness.elements['email'].value = 'admin@example.com'
  harness.elements['password'].value = 'secret'
  harness.elements['pageSize'].value = '100'
  harness.elements['confirm-delete'].checked = true

  await harness.elements['delete-button'].click()
  await harness.flush()

  assert.equal(harness.elements['status-pill'].textContent, 'Error')
  assert.match(harness.elements['message-box'].textContent, /timed out/i)
  assert.equal(harness.elements['scan-button'].disabled, false)
  assert.equal(harness.elements['delete-button'].disabled, false)
})
