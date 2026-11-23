/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { findSection, parseSection, readSection, replaceSection } = require('../scripts/lib/sections')

const HEADER = '// Node.js instrumented module metrics (i.e. through `node:diagnostics_channel`)'
const PREFIX = 'Supportability/Features/Instrumentation/SubscriberUsed/'
const fixture = fs.readFileSync(path.join(__dirname, 'fixtures', 'metric_names.txt'), 'utf8')

test('findSection runs from the header to the next blank line', () => {
  const lines = fixture.split('\n')
  const { start, end } = findSection(lines, HEADER)
  assert.strictEqual(lines[start], HEADER)
  assert.strictEqual(lines[end], '')
  assert.strictEqual(lines[end - 1], `${PREFIX}notasubscriber/1`)
})

test('findSection errors when the header is missing', () => {
  assert.throws(() => findSection(['a', 'b'], HEADER), /header not found/)
})

test('replaceSection leaves every byte outside the section untouched', () => {
  const updated = replaceSection(fixture, HEADER, [`${PREFIX}x`])
  const [before] = fixture.split(HEADER)
  assert.ok(updated.startsWith(before + HEADER + '\n' + `${PREFIX}x` + '\n\n'))
  assert.ok(updated.endsWith(fixture.slice(fixture.indexOf('\n\n// Node.js module required'))))
  assert.strictEqual(replaceSection(fixture, HEADER, readSection(fixture, HEADER)), fixture)
})

test('replaceSection rejects whitespace Angler would not match', () => {
  assert.throws(() => replaceSection(fixture, HEADER, [`${PREFIX}x `]), /whitespace/)
  assert.throws(() => replaceSection(fixture, HEADER, ['']), /blank line/)
})

test('parseSection attaches comments and converts non-comment text', () => {
  const parsed = parseSection(['// note', `${PREFIX}a`, '# deprecated', `${PREFIX}b`], PREFIX)
  assert.deepStrictEqual(parsed.entries, [
    { name: `${PREFIX}a`, comments: ['// note'] },
    { name: `${PREFIX}b`, comments: ['// deprecated'] }
  ])
  assert.deepStrictEqual(parsed.invalid, ['# deprecated'])
})
