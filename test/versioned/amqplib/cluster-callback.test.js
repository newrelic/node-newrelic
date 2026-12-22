/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const assert = require('node:assert')
const test = require('node:test')
const { promisify } = require('node:util')
const { randomUUID } = require('node:crypto')
const API = require('../../../api')
const { DESTINATIONS } = require('../../../lib/config/attribute-filter')
const helper = require('../../lib/agent_helper')
const metrics = require('../../lib/metrics_helper')
const { removeMatchedModules } = require('../../lib/cache-buster')
const {
  CLUSTER_NAME,
  PORT_1,
  PORT_2,
  assertClusterMetric,
  assertHostPort,
  assertNoClusterAttributes,
  assertNoClusterMetrics,
  clusterMetricName,
  url,
  waitForCluster
} = require('./cluster-utils')

const EXCHANGE = `cluster-cb-exchange-${randomUUID()}`
const ROUTING_KEY = `cluster-cb-key-${randomUUID()}`

function spanAttrs(segment) {
  return segment.attributes.get(DESTINATIONS.SPAN_EVENT)
}

function findSegment(tx, name) {
  return metrics.findSegment(tx.trace, tx.trace.root, name)
}

/**
 * Connects to a node and opens a channel using the callback API.
 *
 * @param {object} amqplib The `amqplib/callback_api` module.
 * @param {number} port The AMQP port of the node.
 * @returns {Promise<object>} The connection and channel.
 */
async function connect(amqplib, port) {
  const conn = await promisify(amqplib.connect.bind(amqplib))(url(port), null)
  const channel = await promisify(conn.createChannel.bind(conn))()
  return { conn, channel }
}

/**
 * Polls `get` until a message is available.
 *
 * @param {object} channel The channel to poll.
 * @param {string} queue The queue to poll.
 * @returns {Promise<object>} The message.
 */
async function waitForMessage(channel, queue) {
  const get = promisify(channel.get.bind(channel))
  for (let i = 0; i < 50; i++) {
    const msg = await get(queue, {})
    if (msg) {
      return msg
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('timed out waiting for message')
}

async function setup(ctx, enabled) {
  const agent = helper.instrumentMockedAgent({
    attributes: { enabled: true },
    rabbitmq: { cluster_metrics: { enabled } }
  })
  const api = new API(agent)
  await waitForCluster(require('amqplib'))
  const amqplib = require('amqplib/callback_api')
  const node1 = await connect(amqplib, PORT_1)
  const node2 = await connect(amqplib, PORT_2)
  await promisify(node1.channel.assertExchange.bind(node1.channel))(EXCHANGE, 'direct', null)
  ctx.nr = { agent, api, node1, node2 }
}

async function teardown(ctx) {
  const { agent, node1, node2 } = ctx.nr
  helper.unloadAgent(agent)
  removeMatchedModules(/amqplib/)
  await promisify(node1.channel.deleteExchange.bind(node1.channel))(EXCHANGE, null)
  node1.conn.close()
  node2.conn.close()
}

test('amqplib callback API against a RabbitMQ cluster', async (t) => {
  t.beforeEach((ctx) => setup(ctx, true))
  t.afterEach(teardown)

  await t.test('publish on node 1 records the named exchange metric', async (t) => {
    const { agent, node1 } = t.nr
    await helper.runInTransaction(agent, async (tx) => {
      node1.channel.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
      tx.end()
      const segment = findSegment(tx, `MessageBroker/RabbitMQ/Exchange/Produce/Named/${EXCHANGE}`)
      assertHostPort(segment, PORT_1)
      const attrs = spanAttrs(segment)
      assert.equal(attrs['rabbitmq.cluster.name'], CLUSTER_NAME)
      assert.equal(attrs['rabbitmq.vhost.name'], '/')
      assert.equal(attrs['rabbitmq.exchange.name'], EXCHANGE)
      assert.equal(attrs['rabbitmq.destination.routing_key'], ROUTING_KEY)
      assert.equal(attrs['messaging.destination.name'], `${EXCHANGE}:${ROUTING_KEY}`)
    })
    assertClusterMetric(agent, clusterMetricName('/', 'Produce/Exchange', EXCHANGE))
  })

  await t.test('sendToQueue on node 2 records the default exchange queue metric', async (t) => {
    const { agent, node2 } = t.nr
    const queue = `cluster-cb-queue-${randomUUID()}`
    await promisify(node2.channel.assertQueue.bind(node2.channel))(queue, { autoDelete: true })
    await helper.runInTransaction(agent, async (tx) => {
      node2.channel.sendToQueue(queue, Buffer.from('hello'))
      tx.end()
      const segment = findSegment(tx, 'MessageBroker/RabbitMQ/Exchange/Produce/Named/Default')
      assertHostPort(segment, PORT_2)
      const attrs = spanAttrs(segment)
      assert.equal(attrs['messaging.destination.name'], queue)
      assert.ok(!('rabbitmq.exchange.name' in attrs))
    })
    assertClusterMetric(agent, clusterMetricName('/', 'Produce/Queue', queue))
  })

  await t.test('publish with an amq. routing key sends no metric', async (t) => {
    const { agent, node1 } = t.nr
    await helper.runInTransaction(agent, async (tx) => {
      node1.channel.publish('', 'amq.rk', Buffer.from('hello'))
      tx.end()
    })
    assertNoClusterMetrics(agent)
  })

  await t.test('get on node 2 of a message published on node 1', async (t) => {
    const { agent, node1, node2 } = t.nr
    const queue = `cluster-cb-queue-${randomUUID()}`
    await promisify(node2.channel.assertQueue.bind(node2.channel))(queue, { autoDelete: true })
    await promisify(node2.channel.bindQueue.bind(node2.channel))(queue, EXCHANGE, ROUTING_KEY, null)

    await helper.runInTransaction(agent, async (tx) => {
      node1.channel.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
      const msg = await waitForMessage(node2.channel, queue)
      node2.channel.ack(msg)
      tx.end()
      const consumeName = `MessageBroker/RabbitMQ/Exchange/Consume/Named/${queue}`
      const consume = tx.trace.getChildren(tx.trace.root.id).filter((s) => s.name === consumeName).at(-1)
      assertHostPort(consume, PORT_2)
      const attrs = spanAttrs(consume)
      assert.equal(attrs['message.queueName'], queue)
      assert.equal(attrs['rabbitmq.cluster.name'], CLUSTER_NAME)
      assert.equal(attrs['rabbitmq.vhost.name'], '/')
      assert.equal(attrs['messaging.destination.name'], `${EXCHANGE}:${ROUTING_KEY}:${queue}`)
    })
    assertClusterMetric(agent, clusterMetricName('/', 'Consume/Queue', queue))
  })

  await t.test('get that fails sends no metric or destination name', async (t) => {
    const { agent } = t.nr
    const amqplib = require('amqplib/callback_api')
    const { conn, channel } = await connect(amqplib, PORT_2)
    const channelError = new Promise((resolve) => channel.once('error', resolve))
    const queue = `missing-cb-queue-${randomUUID()}`
    await helper.runInTransaction(agent, async (tx) => {
      // Depending on the amqplib version, the failure surfaces to the callback, the channel, or both.
      const failed = await Promise.race([
        promisify(channel.get.bind(channel))(queue, {}).then(() => null, (err) => err),
        channelError
      ])
      assert.ok(failed, 'get should fail')
      tx.end()
      assertNoClusterAttributes(findSegment(tx, `MessageBroker/RabbitMQ/Exchange/Consume/Named/${queue}`))
    })
    assertNoClusterMetrics(agent)
    try {
      conn.close()
    } catch {}
  })

  await t.test('consume on node 2 records the metric and entry span attributes', async (t) => {
    const { agent, api, node1, node2 } = t.nr
    const { promise, resolve } = Promise.withResolvers()
    const queue = `cluster-cb-queue-${randomUUID()}`
    await promisify(node2.channel.assertQueue.bind(node2.channel))(queue, { autoDelete: true })
    await promisify(node2.channel.bindQueue.bind(node2.channel))(queue, EXCHANGE, ROUTING_KEY, null)

    let consumeTx
    node2.channel.consume(queue, (msg) => {
      if (!msg) {
        return
      }
      consumeTx = api.getTransaction()._transaction
      node2.channel.ack(msg)
      resolve()
    }, {}, () => {})
    node1.channel.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
    await promise

    const attrs = spanAttrs(consumeTx.baseSegment)
    assert.equal(attrs['message.queueName'], queue)
    assert.equal(attrs['rabbitmq.cluster.name'], CLUSTER_NAME)
    assert.equal(attrs['rabbitmq.vhost.name'], '/')
    assertClusterMetric(agent, clusterMetricName('/', 'Consume/Queue', queue))
  })
})

test('amqplib callback API with rabbitmq.cluster_metrics.enabled false', async (t) => {
  t.beforeEach((ctx) => setup(ctx, false))
  t.afterEach(teardown)

  await t.test('publish adds no cluster data', async (t) => {
    const { agent, node1 } = t.nr
    await helper.runInTransaction(agent, async (tx) => {
      node1.channel.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
      tx.end()
      const segment = findSegment(tx, `MessageBroker/RabbitMQ/Exchange/Produce/Named/${EXCHANGE}`)
      assertNoClusterAttributes(segment)
    })
    assertNoClusterMetrics(agent)
  })

  await t.test('get only adds message.queueName', async (t) => {
    const { agent, node2 } = t.nr
    const queue = `cluster-cb-queue-${randomUUID()}`
    await promisify(node2.channel.assertQueue.bind(node2.channel))(queue, { autoDelete: true })
    await helper.runInTransaction(agent, async (tx) => {
      node2.channel.sendToQueue(queue, Buffer.from('hello'))
      const msg = await waitForMessage(node2.channel, queue)
      node2.channel.ack(msg)
      tx.end()
      const consumeName = `MessageBroker/RabbitMQ/Exchange/Consume/Named/${queue}`
      const consume = tx.trace.getChildren(tx.trace.root.id).filter((s) => s.name === consumeName).at(-1)
      const attrs = spanAttrs(consume)
      assert.equal(attrs['message.queueName'], queue)
      assertNoClusterAttributes(consume)
    })
    assertNoClusterMetrics(agent)
  })
})
