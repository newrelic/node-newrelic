/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// Export retries are not implemented by the agent. They are provided by the
// upstream `createOtlpHttpExportDelegate`, which wraps its HTTP transport with
// `createRetryingTransport`. These tests verify that behavior so that we are
// alerted if a future upstream release changes it.

const test = require('node:test')
const assert = require('node:assert')
const https = require('node:https')
const { once } = require('node:events')
const { setTimeout: sleep } = require('node:timers/promises')
const helper = require('#testlib/agent_helper.js')
const fakeCert = require('#testlib/fake-cert.js')

const SUCCESS_METRIC = 'Supportability/Metrics/Nodejs/OpenTelemetryBridge/export/success'
const FAILURE_METRIC = 'Supportability/Metrics/Nodejs/OpenTelemetryBridge/export/failure'

test.beforeEach(async (ctx) => {
  ctx.nr = {}
  ctx.nr.agent = helper.instrumentMockedAgent({
    opentelemetry: {
      enabled: true,
      metrics: {
        enabled: true,
        // Keep the periodic reader from issuing exports during the test so
        // that every request received is from the single export under test.
        export_interval: 60_000,
        export_timeout: 10_000
      }
    }
  })
  ctx.nr.agent.config.entity_guid = 'guid-123456'
  ctx.nr.agent.config.license_key = 'license-123456'

  // `statuses` lists the response code for each successive request. Requests
  // beyond the end of the list are answered with a 200.
  ctx.nr.statuses = []
  ctx.nr.requests = []
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  const cert = fakeCert()
  const server = https.createServer(
    { key: cert.privateKeyBuffer, cert: cert.certificateBuffer },
    (req, res) => {
      const chunks = []
      req.on('data', (d) => chunks.push(d))
      req.on('end', () => {
        const status = ctx.nr.statuses[ctx.nr.requests.length] ?? 200
        ctx.nr.requests.push({ path: req.url, body: Buffer.concat(chunks) })
        res.writeHead(status, { 'content-type': 'text/plain' })
        res.end()
        server.emit('requestComplete')
      })
    }
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  ctx.nr.server = server
  ctx.nr.agent.config.host = server.address().address
  ctx.nr.agent.config.port = server.address().port
})

test.afterEach((ctx) => {
  helper.unloadAgent(ctx.nr.agent)
  ctx.nr.server.close()
  ctx.nr.server.closeAllConnections()
  delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
})

test('retries retryable failures until the export succeeds', { timeout: 10_000 }, async (t) => {
  const { agent } = t.nr
  t.nr.statuses = [503, 503]

  await startAndRecordMetric(agent)
  await waitForMetric(agent, SUCCESS_METRIC, t.signal)

  const { requests } = t.nr
  assert.equal(requests.length, 3)
  for (const request of requests) {
    assert.equal(request.path, '/v1/metrics')
    assert.equal(request.body.length > 0, true)
    assert.deepEqual(request.body, requests[0].body, 'retries should resend the same payload')
  }

  const unscoped = agent.metrics._metrics.unscoped
  assert.equal(unscoped[SUCCESS_METRIC].callCount, 1)
  assert.equal(unscoped[FAILURE_METRIC], undefined)
})

test('does not retry non-retryable failures', { timeout: 10_000 }, async (t) => {
  const { agent } = t.nr
  t.nr.statuses = [400]

  await startAndRecordMetric(agent)
  // A retryable failure would not be reported until retries were exhausted,
  // which takes several seconds. A non-retryable failure is reported as soon
  // as the first response arrives.
  await waitForMetric(agent, FAILURE_METRIC, t.signal)

  assert.equal(t.nr.requests.length, 1)
  const unscoped = agent.metrics._metrics.unscoped
  assert.equal(unscoped[FAILURE_METRIC].callCount, 1)
  assert.equal(unscoped[SUCCESS_METRIC], undefined)
})

/**
 * Records a metric before the agent has started, then starts the agent. The
 * metrics bootstrap ships metrics recorded prior to start in a single export,
 * which is the export under test.
 *
 * @param {Agent} agent The mocked agent instance.
 * @returns {Promise<void>} Resolves when OTEL metrics have been bootstrapped.
 */
async function startAndRecordMetric(agent) {
  const { metrics } = require('@opentelemetry/api')
  const counter = metrics.getMeter('test-meter').createCounter('test-counter')
  counter.add(1)

  const bootstrapped = once(agent, 'otelMetricsBootstrapped')
  agent.emit('started')
  await bootstrapped
}

/**
 * Waits until the named unscoped metric has been recorded.
 *
 * @param {Agent} agent The mocked agent instance.
 * @param {string} name The metric name to wait for.
 * @param {AbortSignal} signal The calling test's signal. It stops the wait
 * when the test times out, so the loop does not keep the process alive.
 * @returns {Promise<void>} Resolves once the metric exists.
 */
async function waitForMetric(agent, name, signal) {
  while (agent.metrics._metrics.unscoped[name] === undefined) {
    await sleep(10, undefined, { signal })
  }
}
