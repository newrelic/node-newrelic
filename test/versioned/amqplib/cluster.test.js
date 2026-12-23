/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const assert = require('node:assert')
const test = require('node:test')
const { randomUUID } = require('node:crypto')
const amqpUtils = require('./amqp-utils')
const API = require('../../../api')
const { DESTINATIONS } = require('../../../lib/config/attribute-filter')
const helper = require('../../lib/agent_helper')
const metrics = require('../../lib/metrics_helper')
const { removeMatchedModules } = require('../../lib/cache-buster')
const { assertMetrics, assertSegments } = require('../../lib/custom-assertions')
const {
  CLUSTER_NAME,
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
} = require('./cluster-utils')

const EXCHANGE = `cluster-exchange-${randomUUID()}`
const ROUTING_KEY = `cluster-key-${randomUUID()}`
const SLASH_EXCHANGE = `cluster/exchange-${randomUUID()}`

/**
 * Reads the span event attributes of a segment.
 *
 * @param {object} segment The segment.
 * @returns {object} The attributes destined for span events.
 */
function spanAttrs(segment) {
  return segment.attributes.get(DESTINATIONS.SPAN_EVENT)
}

/**
 * Finds a top level segment by name.
 *
 * @param {object} tx The transaction.
 * @param {string} name The segment name.
 * @returns {object} The segment.
 */
function findSegment(tx, name) {
  return metrics.findSegment(tx.trace, tx.trace.root, name)
}

/**
 * Creates the agent, connections and channels for a test.
 *
 * @param {object} ctx The test context.
 * @param {boolean} enabled The value of `rabbitmq.cluster_metrics.enabled`.
 * @param {object} [extraConfig] Additional agent configuration, such as `high_security`.
 */
async function setup(ctx, enabled, extraConfig = {}) {
  const agent = helper.instrumentMockedAgent({
    attributes: { enabled: true },
    rabbitmq: { cluster_metrics: { enabled } },
    ...extraConfig
  })
  agent.config.trusted_account_ids = [1234]
  const api = new API(agent)
  const amqplib = require('amqplib')
  await waitForCluster(amqplib)

  const conn1 = await amqplib.connect(url(PORT_1))
  const conn2 = await amqplib.connect(url(PORT_2))
  const ch1 = await conn1.createChannel()
  const ch2 = await conn2.createChannel()
  // Exchanges are cluster-wide, so declaring on node 1 makes it usable from node 2.
  await ch1.assertExchange(EXCHANGE, 'direct')
  await ch1.assertExchange(SLASH_EXCHANGE, 'direct')
  ctx.nr = { agent, amqplib, api, conn1, conn2, ch1, ch2 }
}

async function teardown(ctx) {
  helper.unloadAgent(ctx.nr.agent)
  removeMatchedModules(/amqplib/)
  await ctx.nr.conn1.close()
  await ctx.nr.conn2.close()
}

/**
 * Polls a `get` call until a message is available, since a message published
 * on one node may take a moment to reach a queue hosted on another.
 *
 * @param {function(): Promise<object>} get Function returning a promise for a message or `false`.
 * @returns {Promise<object>} The retrieved message.
 */
async function waitForMessage(get) {
  for (let i = 0; i < 50; i++) {
    const msg = await get()
    if (msg) {
      return msg
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('timed out waiting for message')
}

/**
 * Returns the consume segment that holds the retrieved message. Empty polls
 * produce consume segments without attributes, so the last one is used.
 *
 * @param {object} tx The transaction.
 * @param {string} name The consume segment name.
 * @returns {object} The segment.
 */
function lastConsumeSegment(tx, name) {
  return tx.trace.getChildren(tx.trace.root.id).filter((s) => s.name === name).at(-1)
}

test.after(async () => {
  const amqplib = require('amqplib')
  const conn = await amqplib.connect(url(PORT_1))
  const channel = await conn.createChannel()
  await channel.deleteExchange(EXCHANGE)
  await channel.deleteExchange(SLASH_EXCHANGE)
  await conn.close()
})

test('amqplib against a RabbitMQ cluster', async (t) => {
  t.beforeEach((ctx) => setup(ctx, true))
  t.afterEach(teardown)

  await t.test('both nodes report membership in the same cluster', (t) => {
    for (const conn of [t.nr.conn1, t.nr.conn2]) {
      assert.equal(conn.connection.serverProperties.cluster_name, CLUSTER_NAME)
    }
  })

  for (const [name, port] of [['node 1', PORT_1], ['node 2', PORT_2]]) {
    await t.test(`connect in a transaction to ${name}`, async (t) => {
      const { agent, amqplib } = t.nr
      await helper.runInTransaction(agent, async (tx) => {
        const conn = await amqplib.connect(url(port))
        const [segment] = tx.trace.getChildren(tx.trace.root.id)
        assert.equal(segment.name, 'amqplib.connect')
        const attrs = segment.getAttributes()
        assert.equal(attrs.host, amqpUtils.CON_OBJECT.hostname)
        assert.equal(attrs.port_path_or_id, port)
        await conn.close()
      })
    })
  }

  await t.test('sendToQueue on node 2 records the default exchange queue metric', async (t) => {
    const { agent, ch2 } = t.nr
    const queue = `cluster-queue-${randomUUID()}`
    await ch2.assertQueue(queue, { autoDelete: true })

    await helper.runInTransaction(agent, async (tx) => {
      ch2.sendToQueue(queue, Buffer.from('hello'), {
        replyTo: 'my.reply.queue',
        correlationId: 'correlation-id'
      })
      tx.end()

      const name = 'MessageBroker/RabbitMQ/Exchange/Produce/Named/Default'
      assertSegments(tx.trace, tx.trace.root, [name])
      assertMetrics(tx.metrics, [[{ name }]], false, false)
      const segment = findSegment(tx, name)
      assertHostPort(segment, PORT_2)
      const attrs = segment.getAttributes()
      assert.equal(attrs.routing_key, queue)
      assert.equal(attrs.reply_to, 'my.reply.queue')
      assert.equal(attrs.correlation_id, 'correlation-id')

      const spanAttributes = spanAttrs(segment)
      assert.equal(spanAttributes['rabbitmq.cluster.name'], CLUSTER_NAME)
      assert.equal(spanAttributes['rabbitmq.vhost.name'], '/')
      assert.equal(spanAttributes['rabbitmq.destination.routing_key'], queue)
      assert.ok(!('rabbitmq.exchange.name' in spanAttributes), 'default exchange has no exchange name')
      assert.equal(spanAttributes['messaging.destination.name'], queue)
    })
    assertClusterMetric(agent, clusterMetricName('/', 'Produce/Queue', queue))
    await ch2.deleteQueue(queue)
  })

  await t.test('publish on node 1 records the named exchange metric', async (t) => {
    const { agent, ch1 } = t.nr
    const { queue } = await ch1.assertQueue('', { exclusive: true })
    await ch1.bindQueue(queue, EXCHANGE, ROUTING_KEY)

    await helper.runInTransaction(agent, async (tx) => {
      ch1.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
      tx.end()

      const name = `MessageBroker/RabbitMQ/Exchange/Produce/Named/${EXCHANGE}`
      assertSegments(tx.trace, tx.trace.root, [name])
      assertMetrics(tx.metrics, [[{ name }]], false, false)
      const segment = findSegment(tx, name)
      assertHostPort(segment, PORT_1)
      assert.equal(segment.getAttributes().routing_key, ROUTING_KEY)

      const spanAttributes = spanAttrs(segment)
      assert.equal(spanAttributes['rabbitmq.cluster.name'], CLUSTER_NAME)
      assert.equal(spanAttributes['rabbitmq.vhost.name'], '/')
      assert.equal(spanAttributes['rabbitmq.exchange.name'], EXCHANGE)
      assert.equal(spanAttributes['rabbitmq.destination.routing_key'], ROUTING_KEY)
      assert.equal(spanAttributes['messaging.destination.name'], `${EXCHANGE}:${ROUTING_KEY}`)
    })
    assertClusterMetric(agent, clusterMetricName('/', 'Produce/Exchange', EXCHANGE))
  })

  await t.test('publish to an amq. exchange keeps the raw exchange name', async (t) => {
    const { agent, ch1 } = t.nr
    await helper.runInTransaction(agent, async (tx) => {
      ch1.publish('amq.fanout', '', Buffer.from('hello'))
      tx.end()
      const segment = findSegment(tx, 'MessageBroker/RabbitMQ/Exchange/Produce/Temp')
      assert.equal(spanAttrs(segment)['rabbitmq.exchange.name'], 'amq.fanout')
      assert.equal(spanAttrs(segment)['messaging.destination.name'], 'amq.fanout')
      assert.ok(!('rabbitmq.destination.routing_key' in spanAttrs(segment)))
    })
    assertClusterMetric(agent, clusterMetricName('/', 'Produce/Exchange', 'amq.fanout'))
  })

  await t.test('publish with an empty routing key to the default exchange sends no metric', async (t) => {
    const { agent, ch1 } = t.nr
    await helper.runInTransaction(agent, async (tx) => {
      ch1.publish('', '', Buffer.from('hello'))
      tx.end()
      const segment = findSegment(tx, 'MessageBroker/RabbitMQ/Exchange/Produce/Named/Default')
      assert.equal(spanAttrs(segment)['messaging.destination.name'], 'amq.default')
    })
    assertNoClusterMetrics(agent)
  })

  const excluded = [
    ['an amq. routing key', '', 'amq.rk'],
    ['a routing key with a slash', '', 'a/b'],
    ['an exchange with a slash', SLASH_EXCHANGE, 'key']
  ]
  for (const [label, exchange, routingKey] of excluded) {
    await t.test(`publish with ${label} sends no metric`, async (t) => {
      const { agent, ch1 } = t.nr
      await helper.runInTransaction(agent, async (tx) => {
        ch1.publish(exchange, routingKey, Buffer.from('hello'))
        tx.end()
      })
      assertNoClusterMetrics(agent)
    })
  }

  await t.test('publish outside a transaction sends no metric', async (t) => {
    const { agent, ch1 } = t.nr
    ch1.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
    assertNoClusterMetrics(agent)
  })

  await t.test('publish on a custom vhost reports that vhost', async (t) => {
    const { agent, amqplib } = t.nr
    const vhost = `nr-vhost-${randomUUID()}`
    await ensureVhost(vhost)
    const conn = await amqplib.connect(url(PORT_1, vhost))
    const channel = await conn.createChannel()
    await channel.assertExchange(EXCHANGE, 'direct')

    await helper.runInTransaction(agent, async (tx) => {
      channel.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
      tx.end()
      const segment = findSegment(tx, `MessageBroker/RabbitMQ/Exchange/Produce/Named/${EXCHANGE}`)
      assert.equal(spanAttrs(segment)['rabbitmq.vhost.name'], vhost)
    })
    assertClusterMetric(agent, clusterMetricName(vhost, 'Produce/Exchange', EXCHANGE))
    await conn.close()
  })

  await t.test('get on node 2 of a message published on node 1', async (t) => {
    const { agent, ch1, ch2 } = t.nr
    const queue = `cluster-queue-${randomUUID()}`
    await ch2.assertQueue(queue, { autoDelete: true })
    await ch2.bindQueue(queue, EXCHANGE, ROUTING_KEY)

    await helper.runInTransaction(agent, async (tx) => {
      ch1.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
      const msg = await waitForMessage(() => ch2.get(queue))
      assert.equal(msg.content.toString('utf8'), 'hello')
      ch2.ack(msg)
      tx.end()

      const produceName = `MessageBroker/RabbitMQ/Exchange/Produce/Named/${EXCHANGE}`
      const consumeName = `MessageBroker/RabbitMQ/Exchange/Consume/Named/${queue}`
      // Empty polls before the message arrives add extra consume segments, so
      // only assert on the segments of interest rather than the exact list.
      assertMetrics(tx.metrics, [[{ name: produceName }], [{ name: consumeName }]], false, false)

      assertHostPort(findSegment(tx, produceName), PORT_1)
      const consume = lastConsumeSegment(tx, consumeName)
      assertHostPort(consume, PORT_2)
      assert.equal(consume.getAttributes().routing_key, ROUTING_KEY)

      const spanAttributes = spanAttrs(consume)
      assert.equal(spanAttributes['message.queueName'], queue)
      assert.equal(spanAttributes['rabbitmq.cluster.name'], CLUSTER_NAME)
      assert.equal(spanAttributes['rabbitmq.vhost.name'], '/')
      assert.equal(
        spanAttributes['messaging.destination.name'],
        `${EXCHANGE}:${ROUTING_KEY}:${queue}`
      )
    })
    // Counted once for the message, not for the empty polls.
    assertClusterMetric(agent, clusterMetricName('/', 'Consume/Queue', queue))
    await ch2.deleteQueue(queue)
  })

  await t.test('get from the default exchange collapses the routing key and queue', async (t) => {
    const { agent, ch2 } = t.nr
    const queue = `cluster-queue-${randomUUID()}`
    await ch2.assertQueue(queue, { autoDelete: true })

    await helper.runInTransaction(agent, async (tx) => {
      ch2.sendToQueue(queue, Buffer.from('hello'))
      const msg = await waitForMessage(() => ch2.get(queue))
      ch2.ack(msg)
      tx.end()
      const consume = lastConsumeSegment(tx, `MessageBroker/RabbitMQ/Exchange/Consume/Named/${queue}`)
      assert.equal(spanAttrs(consume)['messaging.destination.name'], queue)
    })
    assertClusterMetric(agent, clusterMetricName('/', 'Consume/Queue', queue))
    await ch2.deleteQueue(queue)
  })

  await t.test('get from an amq. queue sends no consume metric', async (t) => {
    const { agent, ch2 } = t.nr
    const { queue } = await ch2.assertQueue('', { exclusive: true })
    assert.ok(queue.startsWith('amq.'))

    await helper.runInTransaction(agent, async (tx) => {
      ch2.sendToQueue(queue, Buffer.from('hello'))
      const msg = await waitForMessage(() => ch2.get(queue))
      ch2.ack(msg)
      tx.end()
    })
    const names = unscopedMetricNames(agent).filter((n) => n.includes('/Consume/Queue/'))
    assert.deepEqual(names, [])
  })

  await t.test('get with no message does not send a count or cluster attributes', async (t) => {
    const { agent, ch2 } = t.nr
    const queue = `cluster-queue-${randomUUID()}`
    await ch2.assertQueue(queue, { autoDelete: true })

    await helper.runInTransaction(agent, async (tx) => {
      const msg = await ch2.get(queue)
      assert.equal(msg, false)
      tx.end()
      const segment = findSegment(tx, `MessageBroker/RabbitMQ/Exchange/Consume/Named/${queue}`)
      assertNoClusterAttributes(segment)
      assert.ok(!('message.queueName' in spanAttrs(segment)), 'should not have message.queueName')
    })
    assertNoClusterMetrics(agent)
    await ch2.deleteQueue(queue)
  })

  await t.test('get that fails sends no metric or destination name', async (t) => {
    const { agent, amqplib } = t.nr
    const conn = await amqplib.connect(url(PORT_2))
    const channel = await conn.createChannel()
    channel.on('error', () => {})
    const queue = `missing-queue-${randomUUID()}`

    await helper.runInTransaction(agent, async (tx) => {
      await assert.rejects(channel.get(queue))
      tx.end()
      const segment = findSegment(tx, `MessageBroker/RabbitMQ/Exchange/Consume/Named/${queue}`)
      assertNoClusterAttributes(segment)
    })
    assertNoClusterMetrics(agent)
    await conn.close().catch(() => {})
  })

  await t.test('get outside a transaction sends no metric', async (t) => {
    const { agent, ch2 } = t.nr
    const queue = `cluster-queue-${randomUUID()}`
    await ch2.assertQueue(queue, { autoDelete: true })
    ch2.sendToQueue(queue, Buffer.from('hello'))
    const msg = await waitForMessage(() => ch2.get(queue))
    ch2.ack(msg)
    assertNoClusterMetrics(agent)
    await ch2.deleteQueue(queue)
  })

  await t.test('consume on node 2 with distributed tracing a message published on node 1', async (t) => {
    const { agent, api, ch1, ch2 } = t.nr
    const { promise, resolve } = Promise.withResolvers()
    agent.config.account_id = 1234
    agent.config.primary_application_id = 4321
    agent.config.trusted_account_key = 1234

    const queue = `cluster-queue-${randomUUID()}`
    await ch2.assertQueue(queue, { autoDelete: true })
    await ch2.bindQueue(queue, EXCHANGE, ROUTING_KEY)

    let publishTx
    let consumeTx
    await ch2.consume(queue, (msg) => {
      if (!msg) {
        return // consumer cancelled when the queue is deleted
      }
      consumeTx = api.getTransaction()._transaction
      assert.equal(msg.content.toString('utf8'), 'hello')
      ch2.ack(msg)
      publishTx.end()
      resolve()
    })

    await helper.runInTransaction(agent, async (tx) => {
      publishTx = tx
      ch1.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
    })
    await promise

    assert.notStrictEqual(consumeTx, publishTx, 'should not be in original transaction')

    // Producer side: segment points at node 1.
    amqpUtils.verifySubscribe(publishTx, EXCHANGE, ROUTING_KEY)
    const produce = findSegment(publishTx, `MessageBroker/RabbitMQ/Exchange/Produce/Named/${EXCHANGE}`)
    assertHostPort(produce, PORT_1)

    // Consumer side: transaction segment points at node 2.
    const consumeName = `OtherTransaction/Message/RabbitMQ/Exchange/Named/${EXCHANGE}`
    assertMetrics(
      consumeTx.metrics,
      [
        [{ name: consumeName }],
        [{ name: `OtherTransactionTotalTime/Message/RabbitMQ/Exchange/Named/${EXCHANGE}` }],
        [{ name: 'OtherTransaction/Message/all' }],
        [{ name: 'OtherTransaction/all' }],
        [{ name: 'OtherTransactionTotalTime' }]
      ],
      false,
      false
    )
    assert.equal(consumeTx.getFullName(), consumeName)
    const consume = findSegment(consumeTx, consumeName)
    assert.equal(consume, consumeTx.baseSegment)
    assertHostPort(consume, PORT_2)

    const attributes = consumeTx.trace.attributes.get(DESTINATIONS.TRANS_TRACE)
    assert.equal(attributes['message.routingKey'], ROUTING_KEY)
    assert.equal(attributes['message.queueName'], queue)

    const spanAttributes = spanAttrs(consume)
    assert.equal(spanAttributes['message.queueName'], queue)
    assert.equal(spanAttributes['rabbitmq.cluster.name'], CLUSTER_NAME)
    assert.equal(spanAttributes['rabbitmq.vhost.name'], '/')

    // The consumer always runs in its own transaction, so it always records the metric.
    assertClusterMetric(agent, clusterMetricName('/', 'Consume/Queue', queue))
    amqpUtils.verifyDistributedTrace(publishTx, consumeTx)
    await ch2.deleteQueue(queue)
  })

  await t.test('consume outside a transaction records the metric', async (t) => {
    const { agent, ch1, ch2 } = t.nr
    const { promise, resolve } = Promise.withResolvers()
    const queue = `cluster-queue-${randomUUID()}`
    await ch2.assertQueue(queue, { autoDelete: true })
    await ch2.bindQueue(queue, EXCHANGE, ROUTING_KEY)
    await ch2.consume(queue, (msg) => {
      if (msg) {
        ch2.ack(msg)
        resolve()
      }
    })
    ch1.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
    await promise
    assertClusterMetric(agent, clusterMetricName('/', 'Consume/Queue', queue))
    // The publish was outside a transaction so only the consume is counted.
    const produce = unscopedMetricNames(agent).filter((n) => n.includes('/Cluster/') && n.includes('/Produce/'))
    assert.deepEqual(produce, [])
    await ch2.deleteQueue(queue)
  })
})

test('amqplib against a RabbitMQ cluster with rabbitmq.cluster_metrics.enabled false', async (t) => {
  t.beforeEach((ctx) => setup(ctx, false))
  t.afterEach(teardown)

  await t.test('publish adds no cluster data', async (t) => {
    const { agent, ch1 } = t.nr
    await helper.runInTransaction(agent, async (tx) => {
      ch1.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
      tx.end()
      const segment = findSegment(tx, `MessageBroker/RabbitMQ/Exchange/Produce/Named/${EXCHANGE}`)
      assertNoClusterAttributes(segment)
    })
    assertNoClusterMetrics(agent)
  })

  await t.test('get only adds message.queueName', async (t) => {
    const { agent, ch2 } = t.nr
    const queue = `cluster-queue-${randomUUID()}`
    await ch2.assertQueue(queue, { autoDelete: true })
    await ch2.bindQueue(queue, EXCHANGE, ROUTING_KEY)

    await helper.runInTransaction(agent, async (tx) => {
      ch2.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
      const msg = await waitForMessage(() => ch2.get(queue))
      ch2.ack(msg)
      tx.end()
      const consume = lastConsumeSegment(tx, `MessageBroker/RabbitMQ/Exchange/Consume/Named/${queue}`)
      const attrs = spanAttrs(consume)
      assert.equal(attrs['message.queueName'], queue)
      assertNoClusterAttributes(consume)
    })
    assertNoClusterMetrics(agent)
    await ch2.deleteQueue(queue)
  })

  await t.test('consume only adds message.queueName', async (t) => {
    const { agent, api, ch1, ch2 } = t.nr
    const { promise, resolve } = Promise.withResolvers()
    const queue = `cluster-queue-${randomUUID()}`
    await ch2.assertQueue(queue, { autoDelete: true })
    await ch2.bindQueue(queue, EXCHANGE, ROUTING_KEY)
    let consumeTx
    await ch2.consume(queue, (msg) => {
      if (msg) {
        consumeTx = api.getTransaction()._transaction
        ch2.ack(msg)
        resolve()
      }
    })
    ch1.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
    await promise

    const attrs = spanAttrs(consumeTx.baseSegment)
    assert.equal(attrs['message.queueName'], queue)
    assertNoClusterAttributes(consumeTx.baseSegment)
    assertNoClusterMetrics(agent)
    await ch2.deleteQueue(queue)
  })
})

test('amqplib against a RabbitMQ cluster with high security mode', async (t) => {
  t.beforeEach((ctx) => setup(ctx, true, { high_security: true }))
  t.afterEach(teardown)

  await t.test('get has no cluster attributes without message.queueName but still counts', async (t) => {
    const { agent, ch2 } = t.nr
    const queue = `cluster-queue-${randomUUID()}`
    await ch2.assertQueue(queue, { autoDelete: true })

    await helper.runInTransaction(agent, async (tx) => {
      ch2.sendToQueue(queue, Buffer.from('hello'))
      const msg = await waitForMessage(() => ch2.get(queue))
      ch2.ack(msg)
      tx.end()
      const consume = lastConsumeSegment(tx, `MessageBroker/RabbitMQ/Exchange/Consume/Named/${queue}`)
      const attrs = spanAttrs(consume)
      assert.ok(!('message.queueName' in attrs), 'should not have message.queueName')
      assert.ok(!('rabbitmq.cluster.name' in attrs), 'should not have rabbitmq.cluster.name')
      assert.ok(!('rabbitmq.vhost.name' in attrs), 'should not have rabbitmq.vhost.name')
    })
    assertClusterMetric(agent, clusterMetricName('/', 'Consume/Queue', queue))
    await ch2.deleteQueue(queue)
  })

  await t.test('consume entry span has no cluster attributes without message.queueName', async (t) => {
    const { agent, api, ch1, ch2 } = t.nr
    const { promise, resolve } = Promise.withResolvers()
    const queue = `cluster-queue-${randomUUID()}`
    await ch2.assertQueue(queue, { autoDelete: true })
    await ch2.bindQueue(queue, EXCHANGE, ROUTING_KEY)
    let consumeTx
    await ch2.consume(queue, (msg) => {
      if (msg) {
        consumeTx = api.getTransaction()._transaction
        ch2.ack(msg)
        resolve()
      }
    })
    ch1.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
    await promise

    const attrs = spanAttrs(consumeTx.baseSegment)
    assert.ok(!('message.queueName' in attrs), 'should not have message.queueName')
    assertNoClusterAttributes(consumeTx.baseSegment)
    assertClusterMetric(agent, clusterMetricName('/', 'Consume/Queue', queue))
    await ch2.deleteQueue(queue)
  })
})
