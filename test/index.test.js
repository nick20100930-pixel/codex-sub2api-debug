'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

const {
  pickCandidates,
  resolveCodexUsageWindow,
  runCli,
  writeBackupFile
} = require('../lib/sub2api-cleaner')

function makeAccount(id, overrides = {}) {
  return {
    id,
    name: `account-${id}@example.com`,
    platform: 'openai',
    type: 'oauth',
    status: 'active',
    schedulable: true,
    extra: {
      codex_7d_used_percent: 100,
      codex_7d_reset_at: '2026-03-29T12:00:00Z',
      codex_usage_updated_at: '2026-03-22T11:55:00Z'
    },
    ...overrides
  }
}

function createBufferWriter() {
  const chunks = []
  return {
    write(chunk) {
      chunks.push(String(chunk))
    },
    toString() {
      return chunks.join('')
    }
  }
}

async function startMockServer(options = {}) {
  const loginToken = options.loginToken || 'token-123'
  const pages = options.pages || [[]]
  const deleteFailures = new Map(Object.entries(options.deleteFailures || {}).map(([key, value]) => [Number(key), value]))
  const deleteDelays = new Map(Object.entries(options.deleteDelays || {}).map(([key, value]) => [Number(key), Number(value)]))
  const accountOverrides = new Map(Object.entries(options.accountOverrides || {}).map(([key, value]) => [Number(key), value]))
  const deleteCalls = []
  const flattenedAccounts = new Map(
    pages
      .flat()
      .map((account) => [account.id, account])
  )

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')

    if (req.method === 'POST' && url.pathname === '/api/v1/auth/login') {
      respondJson(res, 200, {
        code: 0,
        message: 'success',
        data: {
          access_token: loginToken
        }
      })
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/v1/admin/accounts') {
      const page = Number(url.searchParams.get('page') || '1')
      const pageSize = Number(url.searchParams.get('page_size') || '100')
      const items = pages[page - 1] || []
      const total = pages.reduce((count, current) => count + current.length, 0)
      respondJson(res, 200, {
        code: 0,
        message: 'success',
        data: {
          items,
          total,
          page,
          page_size: pageSize,
          pages: pages.length
        }
      })
      return
    }

    if (req.method === 'GET' && /^\/api\/v1\/admin\/accounts\/\d+$/.test(url.pathname)) {
      const id = Number(url.pathname.split('/').pop())
      const account = accountOverrides.has(id) ? accountOverrides.get(id) : flattenedAccounts.get(id)

      if (!account) {
        respondJson(res, 404, {
          message: 'not found'
        })
        return
      }

      respondJson(res, 200, {
        code: 0,
        message: 'success',
        data: account
      })
      return
    }

    if (req.method === 'DELETE' && /^\/api\/v1\/admin\/accounts\/\d+$/.test(url.pathname)) {
      const id = Number(url.pathname.split('/').pop())
      deleteCalls.push(id)

      const delayMs = deleteDelays.get(id)
      if (delayMs) {
        await new Promise((resolve) => setTimeout(resolve, delayMs))
      }

      if (deleteFailures.has(id)) {
        respondJson(res, 500, {
          message: deleteFailures.get(id)
        })
        return
      }

      respondJson(res, 200, {
        code: 0,
        message: 'success',
        data: {
          message: 'deleted'
        }
      })
      return
    }

    respondJson(res, 404, {
      message: 'not found'
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    deleteCalls,
    async close() {
      await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    }
  }
}

function respondJson(res, statusCode, body) {
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(body))
}

test('resolveCodexUsageWindow keeps canonical future 7d usage', () => {
  const result = resolveCodexUsageWindow(
    {
      codex_7d_used_percent: 100,
      codex_7d_reset_at: '2026-03-29T12:00:00Z'
    },
    '7d',
    new Date('2026-03-22T12:00:00Z')
  )

  assert.equal(result.usedPercent, 100)
  assert.equal(result.resetAt, '2026-03-29T12:00:00.000Z')
})

test('resolveCodexUsageWindow zeros expired windows', () => {
  const result = resolveCodexUsageWindow(
    {
      codex_7d_used_percent: 100,
      codex_7d_reset_at: '2026-03-21T12:00:00Z'
    },
    '7d',
    new Date('2026-03-22T12:00:00Z')
  )

  assert.equal(result.usedPercent, 0)
  assert.equal(result.resetAt, '2026-03-21T12:00:00.000Z')
})

test('resolveCodexUsageWindow derives resetAt from legacy reset_after_seconds', () => {
  const result = resolveCodexUsageWindow(
    {
      codex_primary_window_minutes: 10080,
      codex_primary_used_percent: 100,
      codex_primary_reset_after_seconds: 3600,
      codex_usage_updated_at: '2026-03-22T12:00:00Z'
    },
    '7d',
    new Date('2026-03-22T12:30:00Z')
  )

  assert.equal(result.usedPercent, 100)
  assert.equal(result.resetAt, '2026-03-22T13:00:00.000Z')
})

test('pickCandidates excludes non-openai-oauth accounts', () => {
  const candidates = pickCandidates(
    [
      makeAccount(1),
      makeAccount(2, { platform: 'gemini' }),
      makeAccount(3, { type: 'apikey' })
    ],
    new Date('2026-03-22T12:00:00Z')
  )

  assert.deepEqual(candidates.map((candidate) => candidate.id), [1])
})

test('pickCandidates excludes stale usage snapshots', () => {
  const candidates = pickCandidates(
    [
      makeAccount(1, {
        extra: {
          codex_7d_used_percent: 100,
          codex_7d_reset_at: '2026-03-29T12:00:00Z',
          codex_usage_updated_at: '2026-03-22T10:00:00Z'
        }
      })
    ],
    new Date('2026-03-22T12:00:00Z')
  )

  assert.deepEqual(candidates, [])
})

test('scan merges paginated account responses', async () => {
  const server = await startMockServer({
    pages: [
      [makeAccount(1)],
      [makeAccount(2)]
    ]
  })

  try {
    const stdout = createBufferWriter()
    const stderr = createBufferWriter()
    const exitCode = await runCli(['scan', '--json', '--page-size', '1'], {
      env: {
        SUB2API_BASE_URL: server.baseUrl,
        SUB2API_EMAIL: 'admin@example.com',
        SUB2API_PASSWORD: 'secret'
      },
      stdout,
      stderr,
      now: () => new Date('2026-03-22T12:00:00Z')
    })

    assert.equal(exitCode, 0)
    assert.equal(stderr.toString(), '')

    const output = JSON.parse(stdout.toString())
    assert.equal(output.total_accounts, 2)
    assert.equal(output.candidates_count, 2)
    assert.deepEqual(output.candidates.map((candidate) => candidate.id), [1, 2])
  } finally {
    await server.close()
  }
})

test('writeBackupFile stores sanitized records outside repo by default', async () => {
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sub2api-repo-'))
  const homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sub2api-home-'))

  try {
    const backupPath = await writeBackupFile(
      [
        {
          ...makeAccount(1),
          codex_7d_used_percent: 100,
          codex_7d_reset_at: '2026-03-29T12:00:00Z',
          codex_usage_updated_at: '2026-03-22T11:55:00Z',
          account: {
            ...makeAccount(1),
            credentials: {
              access_token: 'secret-access',
              refresh_token: 'secret-refresh'
            }
          }
        }
      ],
      {
        cwd: repoDir,
        homeDir,
        now: () => new Date('2026-03-22T12:34:56Z'),
        scannedAt: '2026-03-22T12:00:00Z'
      }
    )

    assert.ok(backupPath.startsWith(path.join(homeDir, '.sub2api-cleaner', 'backups')))
    assert.equal(backupPath.startsWith(repoDir), false)

    const backupPayload = JSON.parse(await fs.readFile(backupPath, 'utf8'))
    assert.equal(backupPayload.length, 1)
    assert.equal(Object.hasOwn(backupPayload[0], 'credentials'), false)
    assert.equal(JSON.stringify(backupPayload).includes('secret-access'), false)
    assert.equal(JSON.stringify(backupPayload).includes('secret-refresh'), false)
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true })
    await fs.rm(homeDir, { recursive: true, force: true })
  }
})

test('delete writes sanitized backup and reports partial failures', async () => {
  const server = await startMockServer({
    pages: [[makeAccount(1), makeAccount(2), makeAccount(3)]],
    deleteFailures: {
      2: 'delete failed'
    }
  })

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sub2api-cleaner-'))

  try {
    const stdout = createBufferWriter()
    const stderr = createBufferWriter()
    const exitCode = await runCli(['delete', '--confirm', '--json'], {
      env: {
        SUB2API_BASE_URL: server.baseUrl,
        SUB2API_EMAIL: 'admin@example.com',
        SUB2API_PASSWORD: 'secret'
      },
      cwd: tempDir,
      backupDir: path.join(tempDir, 'safe-backups'),
      stdout,
      stderr,
      now: () => new Date('2026-03-22T12:00:00Z')
    })

    assert.equal(exitCode, 1)
    assert.equal(stderr.toString(), '')

    const output = JSON.parse(stdout.toString())
    assert.equal(output.deleted.length, 2)
    assert.equal(output.failed.length, 1)
    assert.equal(output.skipped.length, 0)
    assert.equal(output.failed[0].id, 2)
    assert.deepEqual(server.deleteCalls, [1, 2, 3])

    const backupPath = output.backup_path
    const backupPayload = JSON.parse(await fs.readFile(backupPath, 'utf8'))
    assert.equal(backupPayload.length, 3)
    assert.equal(JSON.stringify(backupPayload).includes('access_token'), false)
    assert.equal(JSON.stringify(backupPayload).includes('refresh_token'), false)
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true })
    await server.close()
  }
})

test('delete skips accounts that no longer qualify after revalidation', async () => {
  const server = await startMockServer({
    pages: [[makeAccount(1)]],
    accountOverrides: {
      1: makeAccount(1, {
        extra: {
          codex_7d_used_percent: 0,
          codex_7d_reset_at: '2026-03-29T12:00:00Z',
          codex_usage_updated_at: '2026-03-22T11:59:30Z'
        }
      })
    }
  })

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sub2api-cleaner-'))

  try {
    const stdout = createBufferWriter()
    const stderr = createBufferWriter()
    const exitCode = await runCli(['delete', '--confirm', '--json'], {
      env: {
        SUB2API_BASE_URL: server.baseUrl,
        SUB2API_EMAIL: 'admin@example.com',
        SUB2API_PASSWORD: 'secret'
      },
      cwd: tempDir,
      backupDir: path.join(tempDir, 'safe-backups'),
      stdout,
      stderr,
      now: () => new Date('2026-03-22T12:00:00Z')
    })

    assert.equal(exitCode, 0)
    assert.equal(stderr.toString(), '')

    const output = JSON.parse(stdout.toString())
    assert.equal(output.deleted.length, 0)
    assert.equal(output.failed.length, 0)
    assert.equal(output.skipped.length, 1)
    assert.equal(output.skipped[0].reason, 'no_longer_eligible')
    assert.deepEqual(server.deleteCalls, [])
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true })
    await server.close()
  }
})

test('delete timeout continues with remaining accounts', async () => {
  const server = await startMockServer({
    pages: [[makeAccount(1), makeAccount(2), makeAccount(3)]],
    deleteDelays: {
      2: 50
    }
  })

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sub2api-cleaner-'))

  try {
    const stdout = createBufferWriter()
    const stderr = createBufferWriter()
    const exitCode = await runCli(['delete', '--confirm', '--json'], {
      env: {
        SUB2API_BASE_URL: server.baseUrl,
        SUB2API_EMAIL: 'admin@example.com',
        SUB2API_PASSWORD: 'secret'
      },
      cwd: tempDir,
      backupDir: path.join(tempDir, 'safe-backups'),
      stdout,
      stderr,
      now: () => new Date('2026-03-22T12:00:00Z'),
      requestTimeoutMs: 10
    })

    assert.equal(exitCode, 1)
    assert.equal(stderr.toString(), '')

    const output = JSON.parse(stdout.toString())
    assert.equal(output.deleted.length, 2)
    assert.equal(output.failed.length, 1)
    assert.match(output.failed[0].error, /timed out/i)
    assert.deepEqual(server.deleteCalls, [1, 2, 3])
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true })
    await server.close()
  }
})

test('delete without confirm is rejected before any deletion', async () => {
  const server = await startMockServer({
    pages: [[makeAccount(1)]]
  })

  try {
    const stdout = createBufferWriter()
    const stderr = createBufferWriter()
    const exitCode = await runCli(['delete'], {
      env: {
        SUB2API_BASE_URL: server.baseUrl,
        SUB2API_EMAIL: 'admin@example.com',
        SUB2API_PASSWORD: 'secret'
      },
      stdout,
      stderr
    })

    assert.equal(exitCode, 1)
    assert.equal(stdout.toString(), '')
    assert.match(stderr.toString(), /Deletion requires --confirm/)
    assert.deepEqual(server.deleteCalls, [])
  } finally {
    await server.close()
  }
})
