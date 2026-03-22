'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { createGuiServer } = require('../lib/gui-server')
const { CliError } = require('../lib/sub2api-cleaner')

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${address.port}`)
    })
  })
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
}

test('GUI server scan endpoint returns runner payload', async () => {
  const calls = []
  const server = createGuiServer({
    runner: async (action, body) => {
      calls.push({ action, body })
      return {
        mode: action,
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
  })

  const baseUrl = await listen(server)

  try {
    const response = await fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        baseUrl: 'https://example.com',
        email: 'admin@example.com',
        password: 'secret',
        pageSize: 50
      })
    })

    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.mode, 'scan')
    assert.equal(payload.candidates_count, 1)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].action, 'scan')
    assert.equal(calls[0].body.pageSize, 50)
  } finally {
    await close(server)
  }
})

test('GUI server delete endpoint requires confirm=true', async () => {
  const server = createGuiServer({
    runner: async () => {
      throw new Error('runner should not be called')
    }
  })

  const baseUrl = await listen(server)

  try {
    const response = await fetch(`${baseUrl}/api/delete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        baseUrl: 'https://example.com',
        email: 'admin@example.com',
        password: 'secret',
        confirm: false
      })
    })

    assert.equal(response.status, 400)
    const payload = await response.json()
    assert.match(payload.error, /confirm=true/)
  } finally {
    await close(server)
  }
})

test('GUI server preserves upstream status codes', async () => {
  const server = createGuiServer({
    runner: async () => {
      const error = new CliError('upstream unavailable')
      error.status = 503
      throw error
    }
  })

  const baseUrl = await listen(server)

  try {
    const response = await fetch(`${baseUrl}/api/scan`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        baseUrl: 'https://example.com',
        email: 'admin@example.com',
        password: 'secret'
      })
    })

    assert.equal(response.status, 503)
    const payload = await response.json()
    assert.match(payload.error, /upstream unavailable/)
  } finally {
    await close(server)
  }
})
