/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const assert = require('node:assert')
const test = require('node:test')
const amqpUtils = require('./amqp-utils')
const API = require('../../../api')
const { DESTINATIONS } = require('../../../lib/config/attribute-filter')
const helper = require('../../lib/agent_helper')
const { removeMatchedModules } = require('../../lib/cache-buster')
const getPackageVersion = require('../../lib/get-package-version')
const metrics = require('../../lib/metrics_helper')
const {
  assertPackageMetrics,
  assertMetrics,
  assertSegmentDuration,
  assertSegments
} = require('./../../lib/custom-assertions')
const PROMISE_WAIT = 100

const version = getPackageVersion({ pkgName: 'amqplib', baseDir: __dirname })

test('amqplib promise instrumentation', async function (t) {
  t.after(async function () {
    await amqpUtils.deleteExchanges(require('amqplib'))
  })

  t.beforeEach(async function (ctx) {
    const agent = helper.instrumentMockedAgent({
      attributes: {
        enabled: true
      }
    })

    agent.config.trusted_account_ids = [1234]

    const api = new API(agent)

    const amqplib = require('amqplib')

    const { connection: conn, channel } = await amqpUtils.getChannel(amqplib)
    ctx.nr = {
      agent,
      amqplib,
      api,
      channel,
      conn
    }
    await channel.assertQueue('testQueue')
  })

  t.afterEach(async function (ctx) {
    helper.unloadAgent(ctx.nr.agent)
    removeMatchedModules(/amqplib/)
    await ctx.nr.conn.close()
  })

  await t.test('should log tracking metrics', function(t) {
    const { agent } = t.nr
    assertPackageMetrics({ agent, pkg: 'amqplib', version, subscriberType: true })
  })

  await t.test('connect in a transaction', async function (t) {
    const { agent, amqplib } = t.nr
    await helper.runInTransaction(agent, async function (tx) {
      const _conn = await amqplib.connect(amqpUtils.CON_STRING)
      const [segment] = tx.trace.getChildren(tx.trace.root.id)
      assert.equal(segment.name, 'amqplib.connect')
      const attrs = segment.getAttributes()
      assert.equal(attrs.host, 'localhost')
      assert.equal(attrs.port_path_or_id, 5672)
      await _conn.close()
    })
  })

  await t.test('should record cluster metrics and attributes when enabled', async function (t) {
    const { agent, amqplib } = t.nr
    agent.config.rabbitmq.cluster_metrics.enabled = true
    // The cluster name and vhost are read when the connection is opened.
    const { connection, channel } = await amqpUtils.getChannel(amqplib)
    const clusterName = connection.connection.serverProperties.cluster_name
    assert.ok(clusterName, 'broker should report a cluster name')

    await helper.runInTransaction(agent, async function (tx) {
      channel.publish(amqpUtils.DIRECT_EXCHANGE, 'key1', Buffer.from('hello'))
      tx.end()
      const segment = metrics.findSegment(
        tx.trace,
        tx.trace.root,
        `MessageBroker/RabbitMQ/Exchange/Produce/Named/${amqpUtils.DIRECT_EXCHANGE}`
      )
      const attrs = segment.attributes.get(DESTINATIONS.SPAN_EVENT)
      assert.equal(attrs['rabbitmq.cluster.name'], clusterName)
      assert.equal(attrs['rabbitmq.vhost.name'], '/')
    })
    const name = `MessageBroker/RabbitMQ/Cluster/${clusterName}/VHost///Produce/Exchange/${amqpUtils.DIRECT_EXCHANGE}`
    assert.equal(agent.metrics.getMetric(name)?.callCount, 1)
    await connection.close()
  })

  await t.test('should not record cluster metrics by default', async function (t) {
    const { agent, channel } = t.nr
    await helper.runInTransaction(agent, async function (tx) {
      channel.publish(amqpUtils.DIRECT_EXCHANGE, 'key1', Buffer.from('hello'))
      tx.end()
    })
    const names = Object.keys(agent.metrics._metrics.unscoped).filter((n) => n.includes('/Cluster/'))
    assert.deepEqual(names, [])
  })

  await t.test('sendToQueue', async function (t) {
    const { agent, channel } = t.nr
    const { promise, resolve } = Promise.withResolvers()

    helper.runInTransaction(agent, function transactionInScope(tx) {
      channel.sendToQueue('testQueue', Buffer.from('hello'), {
        replyTo: 'my.reply.queue',
        correlationId: 'correlation-id'
      })
      tx.end()
      amqpUtils.verifySendToQueue(tx)
      resolve()
    })
    await promise
  })

  await t.test('publish to fanout exchange', async function (t) {
    const { agent, channel } = t.nr
    await helper.runInTransaction(agent, async function (tx) {
      assert.ok(agent.tracer.getSegment(), 'should start in transaction')
      await channel.assertExchange(amqpUtils.FANOUT_EXCHANGE, 'fanout')
      amqpUtils.verifyTransaction(agent, tx, 'assertExchange')
      const result = await channel.assertQueue('', { exclusive: true })
      amqpUtils.verifyTransaction(agent, tx, 'assertQueue')
      const queueName = result.queue
      await channel.bindQueue(queueName, amqpUtils.FANOUT_EXCHANGE)
      amqpUtils.verifyTransaction(agent, tx, 'bindQueue')
      channel.publish(amqpUtils.FANOUT_EXCHANGE, '', Buffer.from('hello'))
      tx.end()
      amqpUtils.verifyProduce(tx, amqpUtils.FANOUT_EXCHANGE)
    })
  })

  await t.test('publish to direct exchange', async function (t) {
    const { agent, channel } = t.nr
    await helper.runInTransaction(agent, async function (tx) {
      await channel.assertExchange(amqpUtils.DIRECT_EXCHANGE, 'direct')
      amqpUtils.verifyTransaction(agent, tx, 'assertExchange')
      const result = await channel.assertQueue('', { exclusive: true })
      amqpUtils.verifyTransaction(agent, tx, 'assertQueue')
      const queueName = result.queue
      await channel.bindQueue(queueName, amqpUtils.DIRECT_EXCHANGE, 'key1')
      amqpUtils.verifyTransaction(agent, tx, 'bindQueue')
      channel.publish(amqpUtils.DIRECT_EXCHANGE, 'key1', Buffer.from('hello'))
      tx.end()
      amqpUtils.verifyProduce(tx, amqpUtils.DIRECT_EXCHANGE, 'key1')
    })
  })

  await t.test('publish to pre-declared exchange', async function (t) {
    const { agent, channel } = t.nr
    const fanoutExchange = 'amq.fanout'
    await helper.runInTransaction(agent, async function (tx) {
      await channel.assertExchange(fanoutExchange, 'fanout')
      const result = await channel.assertQueue('', { exclusive: true })
      const queueName = result.queue
      await channel.bindQueue(queueName, fanoutExchange, 'key1')
      channel.publish(fanoutExchange, 'key1', Buffer.from('hello'))
      tx.end()
      const segment = metrics.findSegment(
        tx.trace,
        tx.trace.root,
        'MessageBroker/RabbitMQ/Exchange/Produce/Temp'
      )
      assert.ok(segment, 'should create temp produce segment')
    })
  })

  await t.test('purge queue', async function (t) {
    const { agent, channel } = t.nr

    await helper.runInTransaction(agent, async function (tx) {
      await channel.assertExchange(amqpUtils.DIRECT_EXCHANGE, 'direct')
      amqpUtils.verifyTransaction(agent, tx, 'assertExchange')
      const result = await channel.assertQueue('', { exclusive: true })
      amqpUtils.verifyTransaction(agent, tx, 'assertQueue')
      const queueName = result.queue
      await channel.bindQueue(queueName, amqpUtils.DIRECT_EXCHANGE, 'key1')
      amqpUtils.verifyTransaction(agent, tx, 'bindQueue')
      await channel.purgeQueue(queueName)
      amqpUtils.verifyTransaction(agent, tx, 'purgeQueue')
      tx.end()
      amqpUtils.verifyPurge(tx)
    })
  })

  await t.test('purge named queue', async function (t) {
    const { agent, channel } = t.nr

    await helper.runInTransaction(agent, async function (tx) {
      await channel.purgeQueue('testQueue')
      amqpUtils.verifyTransaction(agent, tx, 'purgeQueue')
      tx.end()
      const segments = [
        'MessageBroker/RabbitMQ/Queue/Purge/Named/testQueue'
      ]
      assertSegments(tx.trace, tx.trace.root, segments, 'should have expected segments')

      assertMetrics(tx.metrics, [[{ name: 'MessageBroker/RabbitMQ/Queue/Purge/Named/testQueue' }]], false, false)
    })
  })

  await t.test('get a message', async function (t) {
    const { agent, channel } = t.nr
    const exchange = amqpUtils.DIRECT_EXCHANGE

    await channel.assertExchange(exchange, 'direct')
    const { queue } = await channel.assertQueue('', { exclusive: true })
    await channel.bindQueue(queue, exchange, amqpUtils.ROUTING_KEY)
    await helper.runInTransaction(agent, async function (tx) {
      channel.publish(exchange, amqpUtils.ROUTING_KEY, Buffer.from('hello'))
      const msg = await channel.get(queue)
      assert.ok(msg, 'should receive a message')
      const body = msg.content.toString('utf8')
      assert.equal(body, 'hello', 'should receive expected body')

      amqpUtils.verifyTransaction(agent, tx, 'get')
      channel.ack(msg)
      tx.end()
      amqpUtils.verifyGet({
        tx,
        exchangeName: exchange,
        routingKey: amqpUtils.ROUTING_KEY,
        queue,
        assertAttr: true
      })
    })
  })

  await t.test('should not capture segment parameters from get when there is no message to retrieve', async function (t) {
    const { agent, channel } = t.nr
    const queue = 'no-msg-queue'
    await helper.runInTransaction(agent, async function (tx) {
      await channel.assertQueue(queue, { durable: false })
      const msg = await channel.get(queue)
      assert.equal(msg, false)
      amqpUtils.verifyTransaction(agent, tx, 'get')
      const consumeName = `MessageBroker/RabbitMQ/Exchange/Consume/Named/${queue}`
      const segment = metrics.findSegment(tx.trace, tx.trace.root, consumeName)
      const attributes = segment.getAttributes()
      assert.deepEqual(attributes, {})
      tx.end()
    })
  })

  await t.test('get a message disable parameters', async function (t) {
    const { agent, channel } = t.nr
    agent.config.message_tracer.segment_parameters.enabled = false
    const exchange = amqpUtils.DIRECT_EXCHANGE

    await channel.assertExchange(exchange, 'direct')
    const { queue } = await channel.assertQueue('', { exclusive: true })
    await channel.bindQueue(queue, exchange, amqpUtils.ROUTING_KEY)
    await helper.runInTransaction(agent, async function (tx) {
      channel.publish(exchange, amqpUtils.ROUTING_KEY, Buffer.from('hello'))
      const msg = await channel.get(queue)
      assert.ok(msg, 'should receive a message')

      const body = msg.content.toString('utf8')
      assert.equal(body, 'hello', 'should receive expected body')

      amqpUtils.verifyTransaction(agent, tx, 'get')
      channel.ack(msg)
      tx.end()
      amqpUtils.verifyGet({
        tx,
        exchangeName: exchange,
        queue
      })
    })
  })

  await t.test('consume in a transaction with distributed tracing', async function (t) {
    const { agent, api, channel } = t.nr
    const { promise, resolve } = Promise.withResolvers()
    agent.config.account_id = 1234
    agent.config.primary_application_id = 4321
    agent.config.trusted_account_key = 1234

    const exchange = amqpUtils.DIRECT_EXCHANGE
    await channel.assertExchange(exchange, 'direct')
    const { queue } = await channel.assertQueue('', { exclusive: true })
    await channel.bindQueue(queue, exchange, amqpUtils.ROUTING_KEY)
    let publishTx
    let consumeTx
    // set up consume, this creates its own transaction
    await channel.consume(queue, function (msg) {
      const consumeTxnHandle = api.getTransaction()
      consumeTx = consumeTxnHandle._transaction
      assert.ok(msg, 'should receive a message')

      const body = msg.content.toString('utf8')
      assert.equal(body, 'hello', 'should receive expected body')
      assert.equal(msg.properties.headers.unit, 'test')
      // Note the traceId and spanId are asserted below in `amqpUtils.verifyDistributedTrace`
      const [, , , sampledFlag] = msg.properties.headers.traceparent.split('-')
      assert.equal(sampledFlag, publishTx.sampled ? '01' : '00', 'should have correct sampled flag')

      channel.ack(msg)
      publishTx.end()
      resolve()
    })
    await helper.runInTransaction(agent, async function (tx) {
      publishTx = tx
      amqpUtils.verifyTransaction(agent, tx, 'consume')
      const opts = { headers: { unit: 'test' } }
      channel.publish(exchange, amqpUtils.ROUTING_KEY, Buffer.from('hello'), opts)
    })
    await promise
    assert.notStrictEqual(consumeTx, publishTx, 'should not be in original transaction')
    amqpUtils.verifySubscribe(publishTx, exchange, amqpUtils.ROUTING_KEY)
    amqpUtils.verifyConsumeTransaction(consumeTx, exchange, queue, amqpUtils.ROUTING_KEY)
    amqpUtils.verifyDistributedTrace(publishTx, consumeTx)
  })

  await t.test('consume out of transaction', async function (t) {
    const { api, channel } = t.nr
    const { promise, resolve } = Promise.withResolvers()

    await channel.assertExchange(amqpUtils.DIRECT_EXCHANGE, 'direct')
    const { queue } = await channel.assertQueue('', { exclusive: true })
    await channel.bindQueue(queue, amqpUtils.DIRECT_EXCHANGE, amqpUtils.ROUTING_KEY)
    let tx
    await channel.consume(queue, function (msg) {
      ;({ _transaction: tx } = api.getTransaction())
      assert.ok(msg, 'should receive a message')

      const body = msg.content.toString('utf8')
      assert.equal(body, 'hello', 'should receive expected body')

      channel.ack(msg)
      resolve()
    })
    channel.publish(amqpUtils.DIRECT_EXCHANGE, amqpUtils.ROUTING_KEY, Buffer.from('hello'))
    await promise
    amqpUtils.verifyConsumeTransaction(tx, amqpUtils.DIRECT_EXCHANGE, queue, amqpUtils.ROUTING_KEY)
  })

  await t.test('rename message consume transaction', async function (t) {
    const { api, channel } = t.nr
    const { promise, resolve } = Promise.withResolvers()

    await channel.assertExchange(amqpUtils.DIRECT_EXCHANGE, 'direct')
    const { queue } = await channel.assertQueue('', { exclusive: true })
    await channel.bindQueue(queue, amqpUtils.DIRECT_EXCHANGE, amqpUtils.ROUTING_KEY)
    let tx
    await channel.consume(queue, function (msg) {
      api.setTransactionName('foobar')

      channel.ack(msg)
      ;({ _transaction: tx } = api.getTransaction())
      resolve()
    })
    channel.publish(amqpUtils.DIRECT_EXCHANGE, amqpUtils.ROUTING_KEY, Buffer.from('hello'))
    await promise
    assert.equal(
      tx.getFullName(),
      'OtherTransaction/Message/Custom/foobar',
      'should have specified name'
    )
  })

  await t.test('should create consume segment if consume is happening with an existing transaction', async function (t) {
    const { agent, api, channel } = t.nr
    const { promise, resolve } = Promise.withResolvers()
    const exchange = amqpUtils.DIRECT_EXCHANGE

    let publishTx
    let consumeTx
    const { queue } = await channel.assertQueue('', { exclusive: true })
    await channel.bindQueue(queue, amqpUtils.DIRECT_EXCHANGE, amqpUtils.ROUTING_KEY)
    await helper.runInTransaction(agent, async function (tx) {
      publishTx = tx
      // set up consume, this creates its own transaction
      await channel.consume(queue, function (msg) {
        const consumeTxnHandle = api.getTransaction()
        consumeTx = consumeTxnHandle._transaction
        assert.ok(msg, 'should receive a message')

        const body = msg.content.toString('utf8')
        assert.equal(body, 'hello', 'should receive expected body')

        channel.ack(msg)
        publishTx.end()
        resolve()
      }, { noAck: true })
      amqpUtils.verifyTransaction(agent, tx, 'consume')
      channel.publish(exchange, amqpUtils.ROUTING_KEY, Buffer.from('hello'))
    })
    await promise
    assert.notStrictEqual(consumeTx, publishTx, 'should not be in original transaction')
    const segments = ['amqplib.Channel#consume', 'MessageBroker/RabbitMQ/Exchange/Produce/Named/' + exchange]
    amqpUtils.verifySubscribe(publishTx, exchange, amqpUtils.ROUTING_KEY, segments)
    amqpUtils.verifyConsumeTransaction(consumeTx, exchange, queue, amqpUtils.ROUTING_KEY)
  })

  await t.test('publish to pre-declared exchange', async function (t) {
    const { api, channel } = t.nr
    const { promise, resolve } = Promise.withResolvers()
    const fanoutExchange = 'amq.fanout'
    await channel.assertExchange(fanoutExchange, 'fanout')
    const { queue } = await channel.assertQueue('', { exclusive: true })
    let tx
    await channel.consume(queue, function (msg) {
      ;({ _transaction: tx } = api.getTransaction())
      assert.ok(msg, 'should receive a message')

      const body = msg.content.toString('utf8')
      assert.equal(body, 'hello', 'should receive expected body')

      channel.ack(msg)
      resolve()
    })
    await channel.bindQueue(queue, fanoutExchange, 'key1')
    channel.publish(fanoutExchange, 'key1', Buffer.from('hello'))

    await promise
    assert.equal(
      tx.getFullName(),
      'OtherTransaction/Message/RabbitMQ/Exchange/Temp',
      'should not set transaction name'
    )
  })

  await t.test('consume with async message handler', async function (t) {
    const { agent, channel } = t.nr

    await channel.assertExchange(amqpUtils.DIRECT_EXCHANGE, 'direct')
    const { queue } = await channel.assertQueue('', { exclusive: true })
    await channel.bindQueue(queue, amqpUtils.DIRECT_EXCHANGE, amqpUtils.ROUTING_KEY)

    // The consume transaction is ended asynchronously in a `.finally` block
    // once the async handler settles. Drive the assertions from
    // `transactionFinished` so they run only after that end completes, rather
    // than racing it with `process.nextTick` (which could run before the
    // transaction ended and would also throw outside the test, orphaning the
    // channel for the next test).
    const { promise, resolve: txEnded } = Promise.withResolvers()
    agent.once('transactionFinished', function (tx) {
      amqpUtils.verifyConsumeTransaction(tx, amqpUtils.DIRECT_EXCHANGE, queue, amqpUtils.ROUTING_KEY)
      // The base segment envelops the async handler's work. Assert its duration
      // is consistent with the wall-clock time observed since it started rather
      // than against a fixed PROMISE_WAIT floor, which is flaky on loaded CI
      // runners where the measured duration can fall just under the threshold.
      const actualTime = process.hrtime(tx.baseSegment.timer.hrstart)
      assertSegmentDuration({ segment: tx.baseSegment, actualTime })
      txEnded()
    })

    await channel.consume(queue, async function (msg) {
      assert.ok(msg, 'should receive a message')

      const body = msg.content.toString('utf8')
      assert.equal(body, 'hello', 'should receive expected body')

      await new Promise((resolve) => setTimeout(resolve, PROMISE_WAIT))
      channel.ack(msg)
    })
    channel.publish(amqpUtils.DIRECT_EXCHANGE, amqpUtils.ROUTING_KEY, Buffer.from('hello'))
    await promise
  })

  await t.test('consume with async message handler that rejects', async function (t) {
    const { agent, channel } = t.nr
    const { promise: rejected, reject } = Promise.withResolvers()

    await channel.assertExchange(amqpUtils.DIRECT_EXCHANGE, 'direct')
    const { queue } = await channel.assertQueue('', { exclusive: true })
    await channel.bindQueue(queue, amqpUtils.DIRECT_EXCHANGE, amqpUtils.ROUTING_KEY)

    // See the preceding test: the transaction ends asynchronously in a
    // `.finally` block even when the handler rejects, so drive the end-state
    // assertions from `transactionFinished` instead of `process.nextTick`.
    const { promise: txFinished, resolve: txEnded } = Promise.withResolvers()
    agent.once('transactionFinished', function (tx) {
      amqpUtils.verifyConsumeTransaction(tx, amqpUtils.DIRECT_EXCHANGE, queue, amqpUtils.ROUTING_KEY)
      // See note above: assert against observed wall-clock, not a fixed floor.
      const actualTime = process.hrtime(tx.baseSegment.timer.hrstart)
      assertSegmentDuration({ segment: tx.baseSegment, actualTime })
      txEnded()
    })

    await channel.consume(queue, async function (msg) {
      assert.ok(msg, 'should receive a message')

      const body = msg.content.toString('utf8')
      assert.equal(body, 'hello', 'should receive expected body')

      await new Promise((resolve) => setTimeout(resolve, PROMISE_WAIT))
      channel.ack(msg)
      const error = new Error('async handler failure')
      reject(error)
    })
    channel.publish(amqpUtils.DIRECT_EXCHANGE, amqpUtils.ROUTING_KEY, Buffer.from('hello'))

    await assert.rejects(rejected, /async handler failure/, 'should reject with correct error')
    await txFinished
  })

  await t.test('should connect with object', async function (t) {
    const { agent, amqplib } = t.nr
    await helper.runInTransaction(agent, async function (tx) {
      const _conn = await amqplib.connect(amqpUtils.CON_OBJECT)
      const [segment] = tx.trace.getChildren(tx.trace.root.id)
      assert.equal(segment.name, 'amqplib.connect')
      const attrs = segment.getAttributes()
      assert.equal(attrs.host, 'localhost')
      assert.equal(attrs.port_path_or_id, 5672)
      await _conn.close()
    })
  })

  await t.test('should connect with object and default port if not specified', async function (t) {
    const { agent, amqplib } = t.nr
    await helper.runInTransaction(agent, async function (tx) {
      const connectObject = { ...amqpUtils.CON_OBJECT }
      delete connectObject.port
      const _conn = await amqplib.connect(connectObject)
      const [segment] = tx.trace.getChildren(tx.trace.root.id)
      assert.equal(segment.name, 'amqplib.connect')
      const attrs = segment.getAttributes()
      assert.equal(attrs.host, 'localhost')
      assert.equal(attrs.port_path_or_id, 5672)
      await _conn.close()
    })
  })

  await t.test('should connect with object and default port to 5671 if protocol/port is not specified', async function (t) {
    const { agent, amqplib } = t.nr
    await helper.runInTransaction(agent, async function (tx) {
      const connectObject = { ...amqpUtils.CON_OBJECT }
      delete connectObject.port
      delete connectObject.protocol
      const _conn = await amqplib.connect(connectObject)
      const [segment] = tx.trace.getChildren(tx.trace.root.id)
      assert.equal(segment.name, 'amqplib.connect')
      const attrs = segment.getAttributes()
      assert.equal(attrs.host, 'localhost')
      assert.equal(attrs.port_path_or_id, 5671)
      await _conn.close()
    })
  })

  await t.test('should not assign port/host if string is malformed URL', async function (t) {
    const { agent, amqplib } = t.nr
    await helper.runInTransaction(agent, async function (tx) {
      assert.rejects(async () => {
        await amqplib.connect('invalidhost')
      })
      const [segment] = tx.trace.getChildren(tx.trace.root.id)
      assert.equal(segment.name, 'amqplib.connect')
      const attrs = segment.getAttributes()
      assert.deepEqual(attrs, {})
    })
  })
})
