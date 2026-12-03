/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { majorsSatisfying } = require('../scripts/lib/npm')

const versions = ['0.9.0', '0.10.4', '1.0.0', '1.41.9', '1.42.0', '2.0.0', '2.3.0', '3.0.0-rc.1', '5.0.0']

test('majorsSatisfying', async (t) => {
  await t.test('treats 0 as a major', () => {
    assert.deepStrictEqual(majorsSatisfying(versions, ['>=0.10.4 <1']), [0])
  })
  await t.test('unions ranges and ignores prereleases', () => {
    assert.deepStrictEqual(majorsSatisfying(versions, ['>=2', '>=1 <1.5.10 || >=5']), [1, 2, 5])
  })
  await t.test('handles a space after the operator', () => {
    assert.deepStrictEqual(majorsSatisfying(versions, ['>=1.1.0 < 1.42.0']), [1])
  })
  await t.test('matches non-standard ranges loosely, like Orchestrion', () => {
    assert.deepStrictEqual(majorsSatisfying(versions, ['>=2.02']), [2, 5])
  })
})
