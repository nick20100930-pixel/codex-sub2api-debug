'use strict'

const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')

const DEFAULT_PAGE_SIZE = 100
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const DEFAULT_USAGE_SNAPSHOT_FRESHNESS_MS = 15 * 60 * 1000
const DEFAULT_SNAPSHOT_CLOCK_SKEW_MS = 60 * 1000

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message)
    this.name = 'CliError'
    this.exitCode = exitCode
  }
}

function parseArgs(argv) {
  const args = Array.isArray(argv) ? [...argv] : []
  const parsed = {
    command: 'scan',
    json: false,
    confirm: false,
    pageSize: DEFAULT_PAGE_SIZE,
    baseUrl: undefined,
    email: undefined,
    backupDir: undefined
  }

  let commandSet = false

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (!token) continue

    if (!token.startsWith('--')) {
      if (commandSet) {
        throw new CliError(`Unexpected argument: ${token}`)
      }
      if (token !== 'scan' && token !== 'delete') {
        throw new CliError(`Unknown command: ${token}`)
      }
      parsed.command = token
      commandSet = true
      continue
    }

    if (token === '--json') {
      parsed.json = true
      continue
    }

    if (token === '--confirm') {
      parsed.confirm = true
      continue
    }

    if (token === '--page-size') {
      index += 1
      parsed.pageSize = parsePositiveInteger(args[index], '--page-size')
      continue
    }

    if (token.startsWith('--page-size=')) {
      parsed.pageSize = parsePositiveInteger(token.slice('--page-size='.length), '--page-size')
      continue
    }

    if (token === '--base-url') {
      index += 1
      parsed.baseUrl = requireOptionValue(args[index], '--base-url')
      continue
    }

    if (token.startsWith('--base-url=')) {
      parsed.baseUrl = requireOptionValue(token.slice('--base-url='.length), '--base-url')
      continue
    }

    if (token === '--email') {
      index += 1
      parsed.email = requireOptionValue(args[index], '--email')
      continue
    }

    if (token.startsWith('--email=')) {
      parsed.email = requireOptionValue(token.slice('--email='.length), '--email')
      continue
    }

    if (token === '--backup-dir') {
      index += 1
      parsed.backupDir = requireOptionValue(args[index], '--backup-dir')
      continue
    }

    if (token.startsWith('--backup-dir=')) {
      parsed.backupDir = requireOptionValue(token.slice('--backup-dir='.length), '--backup-dir')
      continue
    }

    throw new CliError(`Unknown option: ${token}`)
  }

  return parsed
}

function requireOptionValue(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CliError(`Missing value for ${name}`)
  }
  return value.trim()
}

function parsePositiveInteger(value, name) {
  const normalized = requireOptionValue(value, name)
  const parsed = Number.parseInt(normalized, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new CliError(`${name} must be a positive integer`)
  }
  return parsed
}

function normalizeBaseUrl(baseUrl) {
  const normalized = requireOptionValue(baseUrl, 'base URL').replace(/\/+$/, '')
  try {
    return new URL(normalized).toString().replace(/\/$/, '')
  } catch {
    throw new CliError(`Invalid base URL: ${baseUrl}`)
  }
}

function getSystemTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function resolveConfig(parsedArgs, env) {
  const baseUrl = parsedArgs.baseUrl || env.SUB2API_BASE_URL
  const email = parsedArgs.email || env.SUB2API_EMAIL
  const password = env.SUB2API_PASSWORD
  const backupDir = parsedArgs.backupDir || env.SUB2API_BACKUP_DIR

  if (!baseUrl) {
    throw new CliError('Missing SUB2API_BASE_URL or --base-url')
  }
  if (!email) {
    throw new CliError('Missing SUB2API_EMAIL or --email')
  }
  if (!password) {
    throw new CliError('Missing SUB2API_PASSWORD')
  }

  return {
    baseUrl: normalizeBaseUrl(baseUrl),
    email: email.trim(),
    password,
    pageSize: parsedArgs.pageSize,
    backupDir: backupDir ? backupDir.trim() : undefined
  }
}

function asNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

function asString(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function asISOTime(value) {
  const raw = asString(value)
  if (!raw) return null
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString()
}

function getUsageSnapshotUpdatedAt(snapshot) {
  return asISOTime(snapshot?.codex_usage_updated_at)
}

function resolveLegacy7d(snapshot) {
  const primaryWindow = asNumber(snapshot.codex_primary_window_minutes)
  const secondaryWindow = asNumber(snapshot.codex_secondary_window_minutes)
  const primaryUsed = asNumber(snapshot.codex_primary_used_percent)
  const secondaryUsed = asNumber(snapshot.codex_secondary_used_percent)
  const primaryReset = asNumber(snapshot.codex_primary_reset_after_seconds)
  const secondaryReset = asNumber(snapshot.codex_secondary_reset_after_seconds)

  if (primaryWindow != null && primaryWindow >= 10000) {
    return { used: primaryUsed, resetAfterSeconds: primaryReset }
  }
  if (secondaryWindow != null && secondaryWindow >= 10000) {
    return { used: secondaryUsed, resetAfterSeconds: secondaryReset }
  }

  return { used: primaryUsed, resetAfterSeconds: primaryReset }
}

function resolveFromSeconds(snapshot, resetAfterSeconds) {
  if (resetAfterSeconds == null) return null

  const baseRaw = asString(snapshot.codex_usage_updated_at)
  const base = baseRaw ? new Date(baseRaw) : new Date()
  if (Number.isNaN(base.getTime())) return null

  return new Date(base.getTime() + Math.max(0, resetAfterSeconds) * 1000).toISOString()
}

function applyExpiredRule(window, now) {
  if (window.usedPercent == null || !window.resetAt) return window
  const resetDate = new Date(window.resetAt)
  if (Number.isNaN(resetDate.getTime())) return window
  if (resetDate.getTime() <= now.getTime()) {
    return { usedPercent: 0, resetAt: resetDate.toISOString() }
  }
  return window
}

function normalizeCandidateOptions(nowOrOptions) {
  if (nowOrOptions instanceof Date) {
    return {
      now: nowOrOptions,
      freshnessMs: DEFAULT_USAGE_SNAPSHOT_FRESHNESS_MS
    }
  }

  if (nowOrOptions && typeof nowOrOptions === 'object') {
    const normalizedNow = nowOrOptions.now instanceof Date ? nowOrOptions.now : new Date()
    return {
      now: normalizedNow,
      freshnessMs: Number.isFinite(Number(nowOrOptions.freshnessMs))
        ? Number(nowOrOptions.freshnessMs)
        : DEFAULT_USAGE_SNAPSHOT_FRESHNESS_MS
    }
  }

  return {
    now: new Date(),
    freshnessMs: DEFAULT_USAGE_SNAPSHOT_FRESHNESS_MS
  }
}

function hasFreshUsageSnapshot(snapshot, now, freshnessMs) {
  const updatedAt = getUsageSnapshotUpdatedAt(snapshot)
  if (!updatedAt) return false

  const updatedDate = new Date(updatedAt)
  if (Number.isNaN(updatedDate.getTime())) return false

  const ageMs = now.getTime() - updatedDate.getTime()
  return ageMs >= -DEFAULT_SNAPSHOT_CLOCK_SKEW_MS && ageMs <= freshnessMs
}

function resolveCodexUsageWindow(snapshot, window, now = new Date()) {
  if (!snapshot || typeof snapshot !== 'object') {
    return { usedPercent: null, resetAt: null }
  }

  const typedSnapshot = snapshot
  let usedPercent = null
  let resetAfterSeconds = null
  let resetAt = null

  if (window !== '7d') {
    throw new CliError(`Unsupported usage window: ${window}`)
  }

  usedPercent = asNumber(typedSnapshot.codex_7d_used_percent)
  resetAfterSeconds = asNumber(typedSnapshot.codex_7d_reset_after_seconds)
  resetAt = asISOTime(typedSnapshot.codex_7d_reset_at)

  if (usedPercent == null || (resetAfterSeconds == null && !resetAt)) {
    const legacy = resolveLegacy7d(typedSnapshot)
    if (usedPercent == null) usedPercent = legacy.used
    if (resetAfterSeconds == null) resetAfterSeconds = legacy.resetAfterSeconds
  }

  if (!resetAt) {
    resetAt = resolveFromSeconds(typedSnapshot, resetAfterSeconds)
  }

  return applyExpiredRule({ usedPercent, resetAt }, now)
}

function serializeCandidate(candidate) {
  return {
    id: candidate.id,
    name: candidate.name,
    status: candidate.status,
    schedulable: candidate.schedulable,
    codex_7d_used_percent: candidate.codex_7d_used_percent,
    codex_7d_reset_at: candidate.codex_7d_reset_at,
    codex_usage_updated_at: candidate.codex_usage_updated_at,
    result: candidate.result
  }
}

function buildCandidate(account, nowOrOptions = new Date()) {
  if (!account || account.platform !== 'openai' || account.type !== 'oauth') {
    return null
  }

  const options = normalizeCandidateOptions(nowOrOptions)
  if (!hasFreshUsageSnapshot(account.extra, options.now, options.freshnessMs)) {
    return null
  }

  const usageWindow = resolveCodexUsageWindow(account.extra, '7d', options.now)
  if (usageWindow.usedPercent == null || usageWindow.usedPercent < 100 || !usageWindow.resetAt) {
    return null
  }

  const resetDate = new Date(usageWindow.resetAt)
  if (Number.isNaN(resetDate.getTime()) || resetDate.getTime() <= options.now.getTime()) {
    return null
  }

  return {
    id: account.id,
    name: account.name,
    status: account.status ?? null,
    schedulable: Boolean(account.schedulable),
    codex_7d_used_percent: usageWindow.usedPercent,
    codex_7d_reset_at: usageWindow.resetAt,
    codex_usage_updated_at: getUsageSnapshotUpdatedAt(account.extra),
    result: 'delete_candidate',
    account
  }
}

function pickCandidates(accounts, nowOrOptions = new Date()) {
  return accounts
    .map((account) => buildCandidate(account, nowOrOptions))
    .filter(Boolean)
}

async function parseResponse(response) {
  const raw = await response.text()
  let parsed = null

  if (raw) {
    try {
      parsed = JSON.parse(raw)
    } catch {
      if (!response.ok) {
        const error = new CliError(`HTTP ${response.status}: ${raw.slice(0, 200)}`)
        error.status = response.status
        throw error
      }
      return raw
    }
  }

  if (!response.ok) {
    const message = parsed?.detail || parsed?.message || `HTTP ${response.status}`
    const error = new CliError(message)
    error.status = response.status
    error.payload = parsed
    throw error
  }

  if (parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, 'code')) {
    if (parsed.code !== 0) {
      throw new CliError(parsed.message || 'Sub2API request failed')
    }
    return parsed.data
  }

  return parsed
}

class Sub2APIClient {
  constructor({ baseUrl, email, password, fetchImpl, timezone, requestTimeoutMs }) {
    if (typeof fetchImpl !== 'function') {
      throw new CliError('A fetch implementation is required')
    }

    this.baseUrl = baseUrl
    this.email = email
    this.password = password
    this.fetchImpl = fetchImpl
    this.timezone = timezone || getSystemTimezone()
    this.requestTimeoutMs = Number.isFinite(Number(requestTimeoutMs))
      ? Number(requestTimeoutMs)
      : DEFAULT_REQUEST_TIMEOUT_MS
    this.accessToken = null
  }

  async login() {
    const data = await this.request('/api/v1/auth/login', {
      method: 'POST',
      auth: false,
      body: {
        email: this.email,
        password: this.password
      }
    })

    if (!data || typeof data.access_token !== 'string' || data.access_token.trim() === '') {
      throw new CliError('Login succeeded but no access token was returned')
    }

    this.accessToken = data.access_token
    return data
  }

  async request(pathname, options = {}) {
    const method = options.method || 'GET'
    const url = new URL(pathname, `${this.baseUrl}/`)
    const query = options.query || {}

    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue
      url.searchParams.set(key, String(value))
    }

    const headers = {
      Accept: 'application/json'
    }

    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }

    if (options.auth !== false) {
      if (!this.accessToken) {
        throw new CliError('Cannot send authenticated request before login')
      }
      headers.Authorization = `Bearer ${this.accessToken}`
    }

    const abortController = new AbortController()
    const timeoutHandle = setTimeout(() => abortController.abort(), this.requestTimeoutMs)

    try {
      const response = await this.fetchImpl(url, {
        method,
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: abortController.signal
      })

      return await parseResponse(response)
    } catch (error) {
      if (error instanceof CliError) {
        throw error
      }

      if (error && typeof error === 'object' && error.name === 'AbortError') {
        const timeoutError = new CliError(`Request timed out after ${this.requestTimeoutMs}ms`)
        timeoutError.status = 504
        throw timeoutError
      }

      throw new CliError(error instanceof Error ? error.message : String(error))
    } finally {
      clearTimeout(timeoutHandle)
    }
  }

  async fetchAllAccounts(pageSize = DEFAULT_PAGE_SIZE) {
    if (!this.accessToken) {
      await this.login()
    }

    const items = []
    let page = 1
    let totalPages = 1

    while (page <= totalPages) {
      const data = await this.request('/api/v1/admin/accounts', {
        query: {
          page,
          page_size: pageSize,
          timezone: this.timezone
        }
      })

      const pageItems = Array.isArray(data?.items) ? data.items : []
      const pageCount = Number.isFinite(Number(data?.pages)) ? Number(data.pages) : null
      const total = Number.isFinite(Number(data?.total)) ? Number(data.total) : null

      items.push(...pageItems)

      if (pageCount != null && pageCount > 0) {
        totalPages = pageCount
      } else if (total != null && pageSize > 0) {
        totalPages = Math.max(1, Math.ceil(total / pageSize))
      } else if (pageItems.length < pageSize) {
        totalPages = page
      } else {
        totalPages = page + 1
      }

      if (pageItems.length === 0) break
      page += 1
    }

    return items
  }

  async getAccount(id) {
    if (!this.accessToken) {
      await this.login()
    }

    return this.request(`/api/v1/admin/accounts/${id}`)
  }

  async deleteAccount(id) {
    if (!this.accessToken) {
      await this.login()
    }

    return this.request(`/api/v1/admin/accounts/${id}`, {
      method: 'DELETE'
    })
  }
}

function createTimestamp(date = new Date()) {
  const year = String(date.getFullYear())
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hour = String(date.getHours()).padStart(2, '0')
  const minute = String(date.getMinutes()).padStart(2, '0')
  const second = String(date.getSeconds()).padStart(2, '0')
  return `${year}${month}${day}${hour}${minute}${second}`
}

function getDefaultBackupDir(options = {}) {
  const homeDir = options.homeDir || os.homedir()
  return path.join(homeDir, '.sub2api-cleaner', 'backups')
}

function resolveBackupDir(options = {}) {
  if (!options.backupDir) {
    return getDefaultBackupDir(options)
  }

  if (path.isAbsolute(options.backupDir)) {
    return options.backupDir
  }

  const cwd = options.cwd || process.cwd()
  return path.resolve(cwd, options.backupDir)
}

function createBackupRecord(candidate, options = {}) {
  const account = candidate.account || {}

  return {
    id: account.id ?? candidate.id,
    name: account.name ?? candidate.name,
    platform: account.platform ?? null,
    type: account.type ?? null,
    status: account.status ?? candidate.status ?? null,
    schedulable: account.schedulable ?? candidate.schedulable ?? null,
    proxy_id: account.proxy_id ?? null,
    concurrency: account.concurrency ?? null,
    priority: account.priority ?? null,
    rate_multiplier: account.rate_multiplier ?? null,
    group_ids: Array.isArray(account.group_ids) ? [...account.group_ids] : [],
    last_used_at: account.last_used_at ?? null,
    expires_at: account.expires_at ?? null,
    created_at: account.created_at ?? null,
    updated_at: account.updated_at ?? null,
    candidate_reason: 'codex_7d_exhausted',
    candidate_scanned_at: options.scannedAt ?? null,
    codex_7d_used_percent: candidate.codex_7d_used_percent ?? null,
    codex_7d_reset_at: candidate.codex_7d_reset_at ?? null,
    codex_usage_updated_at: candidate.codex_usage_updated_at ?? null
  }
}

async function writeBackupFile(candidates, options = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new CliError('Cannot create a backup for an empty candidate set')
  }

  const now = typeof options.now === 'function' ? options.now : () => new Date()
  const backupDir = resolveBackupDir(options)
  const backupPath = path.join(backupDir, `sub2api-accounts-${createTimestamp(now())}.json`)

  await fs.mkdir(backupDir, { recursive: true })
  await fs.writeFile(
    backupPath,
    JSON.stringify(
      candidates.map((candidate) => createBackupRecord(candidate, { scannedAt: options.scannedAt })),
      null,
      2
    ) + '\n',
    'utf8'
  )

  return backupPath
}

async function collectScanState(options) {
  const now = typeof options.now === 'function' ? options.now() : new Date()
  const accounts = await options.client.fetchAllAccounts(options.pageSize)
  const rawCandidates = pickCandidates(accounts, {
    now,
    freshnessMs: options.freshnessMs
  })

  return {
    now,
    accounts,
    rawCandidates
  }
}

function createScanResult(scanState) {
  return {
    mode: 'scan',
    scanned_at: scanState.now.toISOString(),
    total_accounts: scanState.accounts.length,
    candidates_count: scanState.rawCandidates.length,
    candidates: scanState.rawCandidates.map(serializeCandidate)
  }
}

async function scanAccounts(options) {
  return createScanResult(await collectScanState(options))
}

async function deleteCandidates(options) {
  const scanState = await collectScanState(options)
  const scanResult = createScanResult(scanState)

  if (scanResult.candidates_count === 0) {
    return {
      ...scanResult,
      mode: 'delete',
      backup_path: null,
      deleted: [],
      failed: [],
      skipped: []
    }
  }

  const backupPath = await writeBackupFile(scanState.rawCandidates, {
    cwd: options.cwd,
    backupDir: options.backupDir,
    homeDir: options.homeDir,
    now: options.now,
    scannedAt: scanState.now.toISOString()
  })

  const deleted = []
  const failed = []
  const skipped = []

  for (const candidate of scanState.rawCandidates) {
    try {
      const recheckNow = typeof options.now === 'function' ? options.now() : new Date()
      const freshAccount = await options.client.getAccount(candidate.id)
      const revalidated = buildCandidate(freshAccount, {
        now: recheckNow,
        freshnessMs: options.freshnessMs
      })

      if (!revalidated) {
        skipped.push({
          id: candidate.id,
          name: candidate.name,
          reason: 'no_longer_eligible'
        })
        continue
      }

      await options.client.deleteAccount(candidate.id)
      deleted.push({
        id: candidate.id,
        name: candidate.name,
        message: 'deleted'
      })
    } catch (error) {
      failed.push({
        id: candidate.id,
        name: candidate.name,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  return {
    ...scanResult,
    mode: 'delete',
    backup_path: backupPath,
    deleted,
    failed,
    skipped
  }
}

function renderTable(rows, columns) {
  if (!Array.isArray(rows) || rows.length === 0) return ''

  const widths = columns.map((column) => column.label.length)
  const renderedRows = rows.map((row) =>
    columns.map((column, index) => {
      const raw = row[column.key]
      const value = raw == null ? '-' : String(raw)
      widths[index] = Math.max(widths[index], value.length)
      return value
    })
  )

  const header = columns.map((column, index) => column.label.padEnd(widths[index])).join('  ')
  const divider = widths.map((width) => '-'.repeat(width)).join('  ')
  const body = renderedRows.map((row) => row.map((value, index) => value.padEnd(widths[index])).join('  '))

  return [header, divider, ...body].join('\n')
}

function formatScanText(result) {
  const lines = [
    `Scanned ${result.total_accounts} accounts.`,
    `Found ${result.candidates_count} deletion candidate(s).`
  ]

  if (result.candidates_count > 0) {
    lines.push('')
    lines.push(
      renderTable(result.candidates, [
        { key: 'id', label: 'ID' },
        { key: 'name', label: 'Name' },
        { key: 'status', label: 'Status' },
        { key: 'schedulable', label: 'Sched' },
        { key: 'codex_7d_used_percent', label: '7d%' },
        { key: 'codex_7d_reset_at', label: '7d Reset At' },
        { key: 'result', label: 'Result' }
      ])
    )
  }

  return `${lines.join('\n')}\n`
}

function formatDeleteText(result) {
  const lines = [
    `Scanned ${result.total_accounts} accounts.`,
    `Found ${result.candidates_count} deletion candidate(s).`
  ]

  if (result.candidates_count === 0) {
    lines.push('No backup was created because no candidates matched.')
    return `${lines.join('\n')}\n`
  }

  lines.push(`Backup written to: ${result.backup_path}`)
  lines.push(`Deleted ${result.deleted.length} account(s).`)
  lines.push(`Failed ${result.failed.length} account(s).`)
  lines.push(`Skipped ${result.skipped.length} account(s).`)

  if (result.deleted.length > 0) {
    lines.push('')
    lines.push('Deleted:')
    for (const entry of result.deleted) {
      lines.push(`- [${entry.id}] ${entry.name}`)
    }
  }

  if (result.failed.length > 0) {
    lines.push('')
    lines.push('Failed:')
    for (const entry of result.failed) {
      lines.push(`- [${entry.id}] ${entry.name}: ${entry.error}`)
    }
  }

  if (result.skipped.length > 0) {
    lines.push('')
    lines.push('Skipped:')
    for (const entry of result.skipped) {
      lines.push(`- [${entry.id}] ${entry.name}: ${entry.reason}`)
    }
  }

  return `${lines.join('\n')}\n`
}

function writeText(stream, text) {
  if (stream && typeof stream.write === 'function') {
    stream.write(text)
  }
}

async function runCli(argv, options = {}) {
  const stdout = options.stdout || process.stdout
  const stderr = options.stderr || process.stderr
  const env = options.env || process.env
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const cwd = options.cwd || process.cwd()

  let parsedArgs = null

  try {
    parsedArgs = parseArgs(argv)
    const config = resolveConfig(parsedArgs, env)
    const client = new Sub2APIClient({
      baseUrl: config.baseUrl,
      email: config.email,
      password: config.password,
      fetchImpl,
      timezone: options.timezone || getSystemTimezone(),
      requestTimeoutMs: options.requestTimeoutMs
    })

    let result
    if (parsedArgs.command === 'delete') {
      if (!parsedArgs.confirm) {
        throw new CliError('Deletion requires --confirm')
      }

      result = await deleteCandidates({
        client,
        pageSize: config.pageSize,
        cwd,
        backupDir: config.backupDir || options.backupDir,
        homeDir: options.homeDir,
        now: options.now,
        freshnessMs: options.freshnessMs
      })
    } else {
      result = await scanAccounts({
        client,
        pageSize: config.pageSize,
        now: options.now,
        freshnessMs: options.freshnessMs
      })
    }

    if (parsedArgs.json) {
      writeText(stdout, `${JSON.stringify(result, null, 2)}\n`)
    } else if (parsedArgs.command === 'delete') {
      writeText(stdout, formatDeleteText(result))
    } else {
      writeText(stdout, formatScanText(result))
    }

    return result.failed && result.failed.length > 0 ? 1 : 0
  } catch (error) {
    if (parsedArgs && parsedArgs.json) {
      writeText(
        stderr,
        `${JSON.stringify({ error: error instanceof Error ? error.message : String(error) }, null, 2)}\n`
      )
    } else {
      writeText(stderr, `${error instanceof Error ? error.message : String(error)}\n`)
    }
    return error instanceof CliError ? error.exitCode : 1
  }
}

module.exports = {
  CliError,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_USAGE_SNAPSHOT_FRESHNESS_MS,
  Sub2APIClient,
  buildCandidate,
  createBackupRecord,
  createTimestamp,
  deleteCandidates,
  formatDeleteText,
  formatScanText,
  getDefaultBackupDir,
  getSystemTimezone,
  hasFreshUsageSnapshot,
  parseArgs,
  pickCandidates,
  resolveBackupDir,
  resolveCodexUsageWindow,
  runCli,
  scanAccounts,
  serializeCandidate,
  writeBackupFile
}
