/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const assert = require('node:assert')
const params = require('../../lib/params')

const [PORT_1, PORT_2] = params.rabbitmq_cluster_ports.map(Number)
const HOST = params.rabbitmq_cluster_host
const CLUSTER_NAME = 'nr-test-cluster'
const MANAGEMENT_PORT = Number(process.env.NR_NODE_TEST_RABBIT_CLUSTER_MANAGEMENT_PORT_1 || 15673)

/**
 * Builds the connection string for a cluster node.
 *
 * @param {number} port The AMQP port of the node.
 * @param {string} [vhost] The vhost to open. Defaults to `/`.
 * @returns {string} The connection string.
 */
function url(port, vhost) {
  return `amqp://${HOST}:${port}${vhost ? '/' + encodeURIComponent(vhost) : ''}`
}

/**
 * Waits until both nodes are up and report the same cluster name.
 *
 * @param {object} amqplib The amqplib module (promise API).
 * @returns {Promise<void>} Resolves once both nodes report the shared cluster.
 */
async function waitForCluster(amqplib) {
  const deadline = Date.now() + 60_000
  let lastErr
  while (Date.now() < deadline) {
    try {
      const names = []
      for (const port of [PORT_1, PORT_2]) {
        const conn = await amqplib.connect(url(port))
        names.push(conn.connection.serverProperties.cluster_name)
        await conn.close()
      }
      if (names[0] === CLUSTER_NAME && names[1] === CLUSTER_NAME) {
        return
      }
    } catch (err) {
      lastErr = err
    }
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
  throw lastErr ?? new Error('cluster did not form')
}

/**
 * Creates a vhost, and grants the default user access to it, through the
 * management API.
 *
 * @param {string} vhost The vhost to create.
 * @returns {Promise<void>} Resolves once the vhost exists.
 */
async function ensureVhost(vhost) {
  const headers = {
    authorization: `Basic ${Buffer.from('guest:guest').toString('base64')}`,
    'content-type': 'application/json'
  }
  const base = `http://${HOST}:${MANAGEMENT_PORT}/api`
  const name = encodeURIComponent(vhost)
  let res = await fetch(`${base}/vhosts/${name}`, { method: 'PUT', headers })
  assert.ok(res.ok, `should create vhost: ${res.status}`)
  res = await fetch(`${base}/permissions/${name}/guest`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ configure: '.*', write: '.*', read: '.*' })
  })
  assert.ok(res.ok, `should grant permissions: ${res.status}`)
}

/**
 * Asserts the host and port attributes captured on a segment.
 *
 * @param {object} segment The segment to inspect.
 * @param {number} port The broker port the segment should reference.
 */
function assertHostPort(segment, port) {
  const attrs = segment.getAttributes()
  assert.equal(attrs.host, HOST, 'should have host on segment')
  assert.equal(attrs.port, port, 'should have the port of the node the connection used')
}

/**
 * Builds a cluster relationship metric name.
 *
 * @param {string} vhost The vhost.
 * @param {string} kind One of `Produce/Exchange`, `Produce/Queue` or `Consume/Queue`.
 * @param {string} name The exchange, routing key, or queue.
 * @returns {string} The metric name.
 */
function clusterMetricName(vhost, kind, name) {
  return `MessageBroker/RabbitMQ/Cluster/${CLUSTER_NAME}/VHost/${vhost}/${kind}/${name}`
}

/**
 * Asserts a cluster relationship metric was recorded the expected number of times.
 *
 * @param {object} agent The agent.
 * @param {string} name The metric name.
 * @param {number} [count] Expected call count.
 */
function assertClusterMetric(agent, name, count = 1) {
  const metric = agent.metrics.getMetric(name)
  assert.ok(metric, `should have metric ${name}`)
  assert.equal(metric.callCount, count, `should have recorded ${name} ${count} time(s)`)
}

/**
 * Lists the names of the agent's unscoped metrics.
 *
 * @param {object} agent The agent.
 * @returns {string[]} The metric names.
 */
function unscopedMetricNames(agent) {
  return Object.keys(agent.metrics._metrics.unscoped)
}

/**
 * Asserts no cluster relationship metrics were recorded.
 *
 * @param {object} agent The agent.
 */
function assertNoClusterMetrics(agent) {
  const names = unscopedMetricNames(agent).filter((n) => n.includes('/Cluster/'))
  assert.deepEqual(names, [], 'should not record cluster metrics')
}

/**
 * Asserts a segment has none of the cluster relationship attributes.
 *
 * @param {object} segment The segment to inspect.
 */
function assertNoClusterAttributes(segment) {
  const attrs = segment.getAttributes()
  for (const key of Object.keys(attrs)) {
    assert.ok(!key.startsWith('rabbitmq.'), `should not have ${key}`)
  }
  assert.ok(!('messaging.destination.name' in attrs), 'should not have messaging.destination.name')
}

module.exports = {
  CLUSTER_NAME,
  HOST,
  PORT_1,
  PORT_2,
  assertClusterMetric,
  assertHostPort,
  assertNoClusterAttributes,
  assertNoClusterMetrics,
  clusterMetricName,
  ensureVhost,
  unscopedMetricNames,
  url,
  waitForCluster
}
