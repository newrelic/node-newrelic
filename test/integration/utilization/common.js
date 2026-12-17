/*
 * Copyright 2024 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'
const assert = require('node:assert')
const fs = require('fs/promises')
const { glob } = fs
const path = require('path')

function checkMetrics(agent, expectedMetrics) {
  const metrics = agent.metrics
  if (!expectedMetrics) {
    // 3 FullGranularity supportability metrics will always exist
    assert.equal(metrics._metrics.toJSON().length, 3, 'should not have any additional metrics')
    return
  }

  Object.keys(expectedMetrics).forEach(function (expectedMetric) {
    const metric = metrics.getOrCreateMetric(expectedMetric)
    assert.equal(
      metric.callCount,
      expectedMetrics[expectedMetric].call_count,
      'should have correct metric call count (' + expectedMetric + ')'
    )
  })
}

async function getTestCases(vendor) {
  const testFile = path.resolve(
    __dirname,
    '../../lib/cross_agent_tests/utilization_vendor_specific',
    vendor + '.json'
  )
  const data = await fs.readFile(testFile)
  // Preserve integers that are too large for a number as raw JSON so they
  // serialize back out with their exact digits.
  return JSON.parse(data, (key, value, { source }) => (typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(source)
    ? JSON.rawJSON(source)
    : value))
}

async function getProcTests(type) {
  const testDir = path.resolve(__dirname, '../../lib/cross_agent_tests', type)
  return Array.fromAsync(glob(path.join(testDir, '*.txt')))
}

module.exports = {
  checkMetrics,
  getTestCases,
  getProcTests
}
