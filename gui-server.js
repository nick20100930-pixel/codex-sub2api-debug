#!/usr/bin/env node
'use strict'

const { createGuiServer } = require('./lib/gui-server')

const port = Number.parseInt(process.env.PORT || '43123', 10)
const host = process.env.HOST || '127.0.0.1'

const server = createGuiServer({
  cwd: __dirname
})

server.listen(port, host, () => {
  process.stdout.write(`Sub2API GUI running at http://${host}:${port}\n`)
})
