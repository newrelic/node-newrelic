/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const path = require('node:path')
const fs = require('node:fs/promises')
const DIRNAME = 'XXXNOCONFTEST'
const originalCwd = process.cwd()
const originalLog = process.env.NEW_RELIC_LOG

test.afterEach(async () => {
  process.chdir(originalCwd)
  await fs.rm(path.join(originalCwd, DIRNAME), { recursive: true })
  if (originalLog === undefined) {
    delete process.env.NEW_RELIC_LOG
  } else {
    process.env.NEW_RELIC_LOG = originalLog
  }
})

test('logger: configuration from environment', async () => {
  await fs.mkdir(DIRNAME)
  process.chdir(DIRNAME)

  process.env.NEW_RELIC_LOG = 'stdout'

  assert.doesNotThrow(function () {
    assert.ok(require('../../lib/logger'), 'requiring logger returned a logging object')
  })
})
