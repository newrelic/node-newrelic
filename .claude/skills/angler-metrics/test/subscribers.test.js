/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { readSection } = require('../scripts/lib/sections')
const subscribers = require('../scripts/lib/subscribers')

const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'metric_names.txt'), 'utf8')
const P = subscribers.PREFIX

// A fake registry: every package has 0.x through 9.x published.
const getPackage = async () => {
  return {
    versions: Array.from({ length: 10 }, (_, major) => [`${major}.0.0`, `${major}.99.0`]).flat(),
    tarball: () => null
  }
}

/**
 * Runs the subscribers update against the v13.10.0 tag only, without
 * checking tarballs.
 *
 * @param {string} [text] The Angler file to update.
 * @returns {Promise<{ text: string, result: object }>} The run output.
 */
async function runAtFloor(text = fixture) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'angler-metrics-test-'))
  try {
    return await subscribers.run(text, { tags: ['v13.10.0'], workDir, verify: false, getPackage })
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true })
  }
}

test('adds the entries a real tag can emit', async () => {
  const { text } = await runAtFloor()
  const section = readSection(text, subscribers.HEADER)
  assert.ok(section.includes(`${P}@elastic/elasticsearch`))
  assert.ok(section.includes(`${P}pg/8`))
  // Core modules and placeholder keys never emit.
  assert.ok(!section.some((l) => l.includes('/SubscriberUsed/http')))
  assert.ok(!section.includes(`${P}amqplib/callback_api`))
  // Comments stay attached to their package.
  assert.strictEqual(section[section.indexOf(`${P}router`) - 1], '// `router` packages are part of `express`')
  // Sorted: scoped packages first, base entry before majors.
  assert.ok(section.indexOf(`${P}@elastic/elasticsearch`) < section.indexOf(`${P}amqplib`))
  assert.ok(section.indexOf(`${P}pg`) < section.indexOf(`${P}pg/8`))
  // Nothing outside the section changes.
  assert.ok(text.startsWith('// Some other agent\nSupportability/Other/Thing\n\n'))
  assert.ok(text.endsWith('\n\n// Node.js module required metrics (e.g. `require(\'amqplib\')`)\nSupportability/Features/Instrumentation/OnRequire/amqplib\n'))
})

test('never removes an existing entry', async () => {
  const { text, result } = await runAtFloor()
  const section = readSection(text, subscribers.HEADER)
  for (const line of readSection(fixture, subscribers.HEADER)) {
    assert.ok(section.includes(line), line)
  }
  // Majors the release doesn't support are kept, and noted.
  const kept = result.keptOlder.map((k) => k.name)
  assert.ok(kept.includes(`${P}notasubscriber/1`))
  // diagnostics_channel (undici) entries can't be judged, so aren't noted.
  assert.ok(!kept.includes(`${P}undici/4`))
})

test('is idempotent', async () => {
  const first = (await runAtFloor()).text
  const second = await runAtFloor(first)
  assert.strictEqual(second.text, first)
  assert.deepStrictEqual(second.result.added, [])
})
