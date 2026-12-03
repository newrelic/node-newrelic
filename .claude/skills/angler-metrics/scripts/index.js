/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { parseArgs } = require('node:util')

const { selectTags } = require('./lib/agent')
const { prTitle, renderNotes, renderPrBody } = require('./lib/report')
const subscribers = require('./lib/subscribers')

const METRIC_FILE = 'src/main/resources/metric_names.txt'
const BODY_FILE = path.join(os.tmpdir(), 'angler-metrics-pr-body.md')

const USAGE = `Usage: node .claude/skills/angler-metrics/scripts <angler-dir> [--since <version>]

Adds the SubscriberUsed entries the Node.js agent can emit to
<angler-dir>/${METRIC_FILE}, in place, and prints the PR title, description,
and notes. The PR description is also written to ${BODY_FILE}.

--since <version>: read every release tag from <version> (13.10.0 or later)
  through the newest. By default only the newest release tag is read.
`

/**
 * Entry point.
 *
 * @param {string[]} argv Command-line arguments, without the node and script paths.
 */
async function main(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      since: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false }
    }
  })
  if (values.help || positionals.length !== 1) {
    process.stdout.write(USAGE)
    process.exitCode = values.help ? 0 : 1
    return
  }
  const file = path.join(path.resolve(positionals[0]), METRIC_FILE)
  const text = fs.readFileSync(file, 'utf8')
  const tags = selectTags(values.since)
  const version = tags.at(-1).slice(1)
  const label = tags.length === 1 ? tags[0] : `${tags[0]}–${tags.at(-1)} (${tags.length} tags)`
  process.stderr.write(`reading ${label}\n`)

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'angler-metrics-'))
  let updated
  try {
    updated = await subscribers.run(text, { tags, workDir })
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }

  const notes = renderNotes(updated.result, version)
  const notesSection = notes ? ['', '# Notes outside of PR', '', notes] : []
  if (updated.text === text) {
    process.stdout.write([`No changes: Angler is already current as of Node.js agent v${version}.`, ...notesSection].join('\n') + '\n')
    return
  }

  fs.writeFileSync(file, updated.text)
  const body = renderPrBody(updated.result, version)
  fs.writeFileSync(BODY_FILE, body + '\n')
  // Everything under "# PR to create" is what the PR gets, verbatim.
  const out = [
    '# PR to create',
    '',
    '## Title',
    '',
    prTitle(version),
    '',
    '## Description',
    '',
    body,
    ...notesSection,
    '',
    `Updated ${file}`,
    `PR description file: ${BODY_FILE}`
  ]
  process.stdout.write(out.join('\n') + '\n')
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`angler-metrics: ${error.message}\n`)
    process.exitCode = 1
  })
}
