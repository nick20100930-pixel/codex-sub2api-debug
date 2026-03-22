'use strict'

const http = require('node:http')
const fs = require('node:fs/promises')
const path = require('node:path')

const {
  CliError,
  Sub2APIClient,
  deleteCandidates,
  scanAccounts
} = require('./sub2api-cleaner')

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8'
}

function normalizeConfigFromBody(body) {
  const baseUrl = typeof body?.baseUrl === 'string' ? body.baseUrl.trim() : ''
  const email = typeof body?.email === 'string' ? body.email.trim() : ''
  const password = typeof body?.password === 'string' ? body.password : ''
  const pageSizeValue = body?.pageSize
  const pageSize = Number.isFinite(Number(pageSizeValue)) && Number(pageSizeValue) > 0
    ? Number(pageSizeValue)
    : 100

  if (!baseUrl) {
    throw new CliError('Missing baseUrl')
  }
  if (!email) {
    throw new CliError('Missing email')
  }
  if (!password) {
    throw new CliError('Missing password')
  }

  return {
    baseUrl,
    email,
    password,
    pageSize
  }
}

async function readJsonBody(request) {
  const chunks = []

  for await (const chunk of request) {
    chunks.push(chunk)
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}

  try {
    return JSON.parse(raw)
  } catch {
    throw new CliError('Request body must be valid JSON')
  }
}

function sendJson(response, statusCode, payload) {
  const body = `${JSON.stringify(payload, null, 2)}\n`
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  })
  response.end(body)
}

function sendError(response, error) {
  const statusCode = Number.isFinite(Number(error?.status))
    ? Number(error.status)
    : error instanceof CliError
      ? 400
      : 500
  sendJson(response, statusCode, {
    error: error instanceof Error ? error.message : String(error)
  })
}

async function serveStatic(rootDir, requestPath, response) {
  const pathname = requestPath === '/' ? '/index.html' : requestPath
  const normalizedPath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '')
  const filePath = path.join(rootDir, normalizedPath)

  if (!filePath.startsWith(rootDir)) {
    response.writeHead(403)
    response.end('Forbidden')
    return
  }

  try {
    const content = await fs.readFile(filePath)
    const extension = path.extname(filePath)
    response.writeHead(200, {
      'Content-Type': MIME_TYPES[extension] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    })
    response.end(content)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      response.writeHead(404)
      response.end('Not Found')
      return
    }
    throw error
  }
}

function createRunner(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const cwd = options.cwd || process.cwd()
  const timezone = options.timezone
  const now = options.now
  const requestTimeoutMs = options.requestTimeoutMs
  const freshnessMs = options.freshnessMs
  const homeDir = options.homeDir

  return async function runAction(action, body) {
    const config = normalizeConfigFromBody(body)
    const client = new Sub2APIClient({
      baseUrl: config.baseUrl,
      email: config.email,
      password: config.password,
      fetchImpl,
      timezone,
      requestTimeoutMs
    })

    if (action === 'scan') {
      return scanAccounts({
        client,
        pageSize: config.pageSize,
        now,
        freshnessMs
      })
    }

    if (action === 'delete') {
      if (body?.confirm !== true) {
        throw new CliError('Delete action requires confirm=true')
      }

      return deleteCandidates({
        client,
        pageSize: config.pageSize,
        cwd,
        now,
        freshnessMs,
        homeDir
      })
    }

    throw new CliError(`Unsupported action: ${action}`)
  }
}

function createGuiServer(options = {}) {
  const rootDir = options.rootDir || path.join(__dirname, '..', 'gui')
  const runner = options.runner || createRunner(options)

  const server = http.createServer(async (request, response) => {
    const method = request.method || 'GET'
    const url = new URL(request.url || '/', 'http://127.0.0.1')

    try {
      if (method === 'GET' && url.pathname === '/health') {
        sendJson(response, 200, { ok: true })
        return
      }

      if (method === 'POST' && (url.pathname === '/api/scan' || url.pathname === '/api/delete')) {
        const body = await readJsonBody(request)
        if (url.pathname === '/api/delete' && body?.confirm !== true) {
          throw new CliError('Delete action requires confirm=true')
        }
        const result = await runner(url.pathname === '/api/scan' ? 'scan' : 'delete', body)
        sendJson(response, 200, result)
        return
      }

      if (method === 'GET') {
        await serveStatic(rootDir, url.pathname, response)
        return
      }

      response.writeHead(405)
      response.end('Method Not Allowed')
    } catch (error) {
      sendError(response, error)
    }
  })

  return server
}

module.exports = {
  createGuiServer,
  createRunner,
  normalizeConfigFromBody,
  readJsonBody
}
