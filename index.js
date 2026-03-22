#!/usr/bin/env node
'use strict'

const { runCli } = require('./lib/sub2api-cleaner')

runCli(process.argv.slice(2)).then((exitCode) => {
  process.exitCode = exitCode
})
