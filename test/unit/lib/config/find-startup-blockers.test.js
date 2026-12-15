/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// These tests construct configuration objects that will default to
// writing a log file into the current working directory. This is not
// necessary for the tests, so we disable them.
process.env.NEW_RELIC_LOG_ENABLED = 'false'

const test = require('node:test')
const assert = require('node:assert')

const Config = require('#agentlib/config/index.js')
const HealthReporter = require('#agentlib/health-reporter.js')
const findStartupBlockers = require('#agentlib/config/find-startup-blockers.js')

/**
 * Builds a Config without touching the global singleton.
 *
 * @param {object} input The raw configuration object.
 *
 * @returns {object} The constructed Config instance.
 */
function buildConfig(input) {
  return new Config(input)
}

test('returns no blockers for a startable configuration', () => {
  const config = buildConfig({
    app_name: ['My Application'],
    license_key: 'license key here'
  })

  assert.deepEqual(findStartupBlockers(config), [])
})

test('flags a missing app_name', () => {
  const config = buildConfig({ license_key: 'license key here' })
  const blockers = findStartupBlockers(config)

  assert.equal(blockers.length, 1)
  assert.equal(blockers[0].key, 'app_name')
  assert.equal(blockers[0].healthStatus, HealthReporter.STATUS_MISSING_APP_NAME)
})

test('flags a missing license_key outside serverless mode', () => {
  const config = buildConfig({ app_name: ['My Application'] })
  const blockers = findStartupBlockers(config)

  assert.equal(blockers.length, 1)
  assert.equal(blockers[0].key, 'license_key')
  assert.equal(blockers[0].healthStatus, HealthReporter.STATUS_LICENSE_KEY_MISSING)
})

test('does not flag a missing license_key in serverless mode', () => {
  const config = buildConfig({
    app_name: ['My Application'],
    serverless_mode: { enabled: true }
  })

  assert.deepEqual(findStartupBlockers(config), [])
})

test('flags a disabled agent', () => {
  const config = buildConfig({
    app_name: ['My Application'],
    license_key: 'license key here',
    agent_enabled: false
  })
  const blockers = findStartupBlockers(config)

  assert.equal(blockers.length, 1)
  assert.equal(blockers[0].key, 'agent_enabled')
  assert.equal(blockers[0].healthStatus, HealthReporter.STATUS_AGENT_DISABLED)
})

test('returns multiple blockers in a stable order', () => {
  const config = buildConfig({ agent_enabled: false })
  const keys = findStartupBlockers(config).map((blocker) => blocker.key)

  assert.deepEqual(keys, [
    'agent_enabled',
    'app_name',
    'license_key'
  ])
})

test('evaluates only the requested field', () => {
  // A config that would trip every blocker, but only app_name is requested.
  const config = buildConfig({ agent_enabled: false })
  const blockers = findStartupBlockers(config, 'app_name')

  assert.equal(blockers.length, 1)
  assert.equal(blockers[0].key, 'app_name')
})

test('does not throw on a partial configuration', () => {
  // A bare object missing applications()/serverless_mode/license_key must yield
  // blockers rather than throwing.
  const keys = findStartupBlockers({ agent_enabled: true }).map((blocker) => blocker.key)

  assert.deepEqual(keys, [
    'app_name',
    'license_key'
  ])
})

test('flags the OpenTelemetry bridge when enabled and packages are missing', () => {
  const config = buildConfig({
    app_name: ['My Application'],
    license_key: 'license key here',
    opentelemetry: { enabled: true }
  })
  const blockers = findStartupBlockers(config, 'opentelemetry', { otelBridgeAvailable: false })

  assert.equal(blockers.length, 1)
  assert.equal(blockers[0].key, 'opentelemetry')
  // The agent reports no health status for this case, so the blocker omits it.
  assert.equal('healthStatus' in blockers[0], false)
})

test('does not flag OpenTelemetry when the bridge packages are available', () => {
  const config = buildConfig({ opentelemetry: { enabled: true } })
  const blockers = findStartupBlockers(config, 'opentelemetry', { otelBridgeAvailable: true })

  assert.deepEqual(blockers, [])
})

test('does not flag OpenTelemetry when it is disabled', () => {
  const config = buildConfig({ opentelemetry: { enabled: false } })
  const blockers = findStartupBlockers(config, 'opentelemetry', { otelBridgeAvailable: false })

  assert.deepEqual(blockers, [])
})

test('does not flag OpenTelemetry when availability is not supplied', () => {
  // Without an injected availability fact the check cannot fire, so callers
  // that can't determine availability are unaffected.
  const config = buildConfig({ opentelemetry: { enabled: true } })
  const blockers = findStartupBlockers(config, 'opentelemetry')

  assert.deepEqual(blockers, [])
})
