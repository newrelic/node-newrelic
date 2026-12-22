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
const helper = require('../../lib/agent_helper')
const params = require('../../lib/params')
const metrics = require('../../lib/metrics_helper')
const { removeMatchedModules } = require('../../lib/cache-buster')
const { assertMetrics, assertSegments } = require('../../lib/custom-assertions')

const [PORT_1, PORT_2] = params.rabbitmq_cluster_ports.map(Number)
const HOST = params.rabbitmq_cluster_host
const CLUSTER_NAME = 'nr-test-cluster'
const EXCHANGE = `cluster-exchange-${randomUUID()}`
const ROUTING_KEY = `cluster-key-${randomUUID()}`
const url = (port) => `amqp://${HOST}:${port}`

/**
 * Waits until both nodes are up and report the same cluster name.
 *
 * @param {object} amqplib The amqplib module.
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

test('amqplib against a RabbitMQ cluster', async (t) => {
  t.after(async () => {
    const amqplib = require('amqplib')
    const conn = await amqplib.connect(url(PORT_1))
    const channel = await conn.createChannel()
    await channel.deleteExchange(EXCHANGE)
    await conn.close()
  })

  t.beforeEach(async (ctx) => {
    const agent = helper.instrumentMockedAgent({ attributes: { enabled: true } })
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
    ctx.nr = { agent, amqplib, api, conn1, conn2, ch1, ch2 }
  })

  t.afterEach(async (ctx) => {
    helper.unloadAgent(ctx.nr.agent)
    removeMatchedModules(/amqplib/)
    await ctx.nr.conn1.close()
    await ctx.nr.conn2.close()
  })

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
        assert.equal(attrs.host, HOST)
        assert.equal(attrs.port_path_or_id, port)
        await conn.close()
      })
    })
  }

  await t.test('sendToQueue on node 2 records node 2 host and port', async (t) => {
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
      const segment = metrics.findSegment(tx.trace, tx.trace.root, name)
      assertHostPort(segment, PORT_2)
      const attrs = segment.getAttributes()
      assert.equal(attrs.routing_key, queue)
      assert.equal(attrs.reply_to, 'my.reply.queue')
      assert.equal(attrs.correlation_id, 'correlation-id')
    })
    await ch2.deleteQueue(queue)
  })

  await t.test('publish on node 1 records node 1 host and port', async (t) => {
    const { agent, ch1 } = t.nr
    const { queue } = await ch1.assertQueue('', { exclusive: true })
    await ch1.bindQueue(queue, EXCHANGE, ROUTING_KEY)

    await helper.runInTransaction(agent, async (tx) => {
      ch1.publish(EXCHANGE, ROUTING_KEY, Buffer.from('hello'))
      tx.end()

      const name = `MessageBroker/RabbitMQ/Exchange/Produce/Named/${EXCHANGE}`
      assertSegments(tx.trace, tx.trace.root, [name])
      assertMetrics(tx.metrics, [[{ name }]], false, false)
      const segment = metrics.findSegment(tx.trace, tx.trace.root, name)
      assertHostPort(segment, PORT_1)
      assert.equal(segment.getAttributes().routing_key, ROUTING_KEY)
    })
  })

  await t.test('get on node 2 a message published on node 1', async (t) => {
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

      assertHostPort(metrics.findSegment(tx.trace, tx.trace.root, produceName), PORT_1)
      // Empty polls produce consume segments without attributes; the last one holds the message.
      const consumes = tx.trace.getChildren(tx.trace.root.id).filter((s) => s.name === consumeName)
      const consume = consumes.at(-1)
      assertHostPort(consume, PORT_2)
      assert.equal(consume.getAttributes().routing_key, ROUTING_KEY)
    })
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
    const produce = metrics.findSegment(
      publishTx.trace,
      publishTx.trace.root,
      `MessageBroker/RabbitMQ/Exchange/Produce/Named/${EXCHANGE}`
    )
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
    const consume = metrics.findSegment(consumeTx.trace, consumeTx.trace.root, consumeName)
    assert.equal(consume, consumeTx.baseSegment)
    assertHostPort(consume, PORT_2)

    const attributes = consumeTx.trace.attributes.get(
      require('../../../lib/config/attribute-filter').DESTINATIONS.TRANS_TRACE
    )
    assert.equal(attributes['message.routingKey'], ROUTING_KEY)
    assert.equal(attributes['message.queueName'], queue)

    amqpUtils.verifyDistributedTrace(publishTx, consumeTx)
    await ch2.deleteQueue(queue)
  })
})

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
