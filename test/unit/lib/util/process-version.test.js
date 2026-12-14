/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')

const semver = require('semver')
const sinon = require('sinon')

const agentLogger = require('#agentlib/logger.js')
const ProcessVersion = require('#agentlib/util/process-version.js')
const createLoggerMock = require('../../mocks/logger')

test('ProcessVersion', async (t) => {
  t.beforeEach((ctx) => {
    const sandbox = sinon.createSandbox()
    const loggerMock = createLoggerMock(sandbox)
    const version = process.version

    ctx.nr = {
      sandbox,
      loggerMock,
      version,
      setVersion(value) {
        Object.defineProperty(process, 'version', { value, writable: true })
      },
      processVersion: new ProcessVersion({ logger: loggerMock })
    }
  })

  t.afterEach((ctx) => {
    ctx.nr.setVersion(ctx.nr.version)
    ctx.nr.sandbox.restore()
  })

  await t.test('should log with a child of the provided logger', (t) => {
    assert.equal(t.nr.loggerMock.child.callCount, 1)
    assert.deepEqual(t.nr.loggerMock.child.args[0], [{ component: 'util-process-version' }])
  })

  await t.test('should log with a child of the agent logger when no logger is provided', (t) => {
    const childLogger = createLoggerMock(t.nr.sandbox)
    const child = t.nr.sandbox.stub(agentLogger, 'child').returns(childLogger)
    const error = Error('boom')
    t.nr.sandbox.stub(semver, 'satisfies').throws(error)

    const processVersion = new ProcessVersion()
    processVersion.satisfies('>=22.16.0')

    assert.equal(child.callCount, 1)
    assert.deepEqual(child.args[0], [{ component: 'util-process-version' }])
    assert.deepEqual(childLogger.warn.args, [[error, 'Bad process version for satisfies check.']])
  })

  await t.test('satisfies', async (t) => {
    await t.test('should return true when the version satisfies the range', (t) => {
      t.nr.setVersion('v22.16.0')
      assert.strictEqual(t.nr.processVersion.satisfies('>=22.16.0'), true)
    })

    await t.test('should return false when the version does not satisfy the range', (t) => {
      t.nr.setVersion('v22.16.0')
      assert.strictEqual(t.nr.processVersion.satisfies('>=27.0.0'), false)
    })

    await t.test('should return false for a malformed version', (t) => {
      t.nr.setVersion('garbage')
      assert.strictEqual(t.nr.processVersion.satisfies('>=22.16.0'), false)
    })

    await t.test('should log a warning and return false when the check throws', (t) => {
      const error = Error('boom')
      t.nr.sandbox.stub(semver, 'satisfies').throws(error)
      assert.strictEqual(t.nr.processVersion.satisfies('>=22.16.0'), false)
      assert.deepEqual(t.nr.loggerMock.warn.args, [[error, 'Bad process version for satisfies check.']])
    })
  })

  await t.test('prerelease', async (t) => {
    await t.test('should return true for a pre-release version', (t) => {
      t.nr.setVersion('v27.0.0-pre')
      assert.strictEqual(t.nr.processVersion.prerelease(), true)
    })

    await t.test('should return false for a release version', (t) => {
      t.nr.setVersion('v22.16.0')
      assert.strictEqual(t.nr.processVersion.prerelease(), false)
    })

    await t.test('should return false for a malformed version', (t) => {
      t.nr.setVersion('garbage')
      assert.strictEqual(t.nr.processVersion.prerelease(), false)
    })

    await t.test('should log a warning and return false when the check throws', (t) => {
      const error = Error('boom')
      t.nr.sandbox.stub(semver, 'prerelease').throws(error)
      assert.strictEqual(t.nr.processVersion.prerelease(), false)
      assert.deepEqual(t.nr.loggerMock.warn.args, [[error, 'Bad process version for pre-release check.']])
    })
  })
})
