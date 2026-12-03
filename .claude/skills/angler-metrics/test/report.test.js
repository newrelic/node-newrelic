/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { renderNotes, renderPrBody } = require('../scripts/lib/report')

const P = 'Supportability/Features/Instrumentation/SubscriberUsed/'
const result = {
  prefix: P,
  added: [{ name: `${P}redis/2`, why: 'supported by v14.13.0' }],
  keptOlder: [{ name: `${P}fastify/3` }],
  heldBack: [{ name: `${P}q/2`, why: 'nothing to patch' }],
  warnings: []
}

test('PR body only lists what changes in the file', () => {
  const body = renderPrBody(result, '14.13.0')
  assert.match(body, /^- `redis\/2` — supported by v14\.13\.0$/m)
  assert.doesNotMatch(body, /fastify\/3|older agents/i)
  assert.doesNotMatch(body, /q\/2|undici/)
})

test('notes carry kept-for-older and held-back entries', () => {
  const notes = renderNotes(result, '14.13.0')
  assert.match(notes, /^No longer supported by v14\.13\.0, but kept because older agents emit them: `fastify\/3`\.$/m)
  assert.match(notes, /^- `q\/2` — nothing to patch$/m)
})
