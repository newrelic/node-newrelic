/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'
const assert = require('node:assert')
const { randomUUID } = require('node:crypto')
const DESTINATIONS = require('../../../lib/config/attribute-filter').DESTINATIONS
const params = require('../../lib/params')
const metrics = require('../../lib/metrics_helper')
const { assertMetrics, assertSegments, assertSpanKind } = require('./../../lib/custom-assertions')

const CON_STRING = 'amqp://' + params.rabbitmq_host + ':' + params.rabbitmq_port
exports.CON_STRING = CON_STRING
exports.CON_OBJECT = { protocol: 'amqp', hostname: params.rabbitmq_host, port: params.rabbitmq_port }
// The versioned runner executes test files in parallel against a shared
// broker. Suffix the exchanges and routing key with a per-process id so one
// process's publishes are never routed to another process's queues.
const RUN_ID = randomUUID()
exports.DIRECT_EXCHANGE = `test-direct-exchange-${RUN_ID}`
exports.FANOUT_EXCHANGE = `test-fanout-exchange-${RUN_ID}`
exports.ROUTING_KEY = `consume-tx-key-${RUN_ID}`

exports.verifySubscribe = verifySubscribe
exports.verifyConsumeTransaction = verifyConsumeTransaction
exports.verifyProduce = verifyProduce
exports.verifyCAT = verifyCAT
exports.verifyDistributedTrace = verifyDistributedTrace
exports.verifyGet = verifyGet
exports.verifyPurge = verifyPurge
exports.verifySendToQueue = verifySendToQueue
exports.verifyTransaction = verifyTransaction
exports.getChannel = getChannel
exports.deleteExchanges = deleteExchanges

function verifySubscribe(tx, exchange, routingKey, segments) {
  segments = segments ?? [`MessageBroker/RabbitMQ/Exchange/Produce/Named/${exchange}`]

  assertSegments(tx.trace, tx.trace.root, segments)

  assertMetrics(
    tx.metrics,
    [[{ name: 'MessageBroker/RabbitMQ/Exchange/Produce/Named/' + exchange }]],
    false,
    false
  )

  assert.equal(tx.getFullName(), null, 'should not set transaction name')

  const consume = metrics.findSegment(
    tx.trace,
    tx.trace.root,
    'MessageBroker/RabbitMQ/Exchange/Produce/Named/' + exchange
  )
  assert.equal(consume.getAttributes().routing_key, routingKey, 'should store routing key')
}

function verifyCAT(produceTransaction, consumeTransaction) {
  assert.equal(
    consumeTransaction.incomingCatId,
    produceTransaction.agent.config.cross_process_id,
    'should have the proper incoming CAT id'
  )
  assert.equal(
    consumeTransaction.referringTransactionGuid,
    produceTransaction.id,
    'should have the the correct referring transaction guid'
  )
  assert.equal(
    consumeTransaction.tripId,
    produceTransaction.id,
    'should have the the correct trip id'
  )
  assert.ok(
    !consumeTransaction.invalidIncomingExternalTransaction,
    'invalid incoming external transaction should be false'
  )
}

function verifyDistributedTrace(produceTransaction, consumeTransaction) {
  assert.ok(produceTransaction.isDistributedTrace, 'should mark producer as distributed')
  assert.ok(consumeTransaction.isDistributedTrace, 'should mark consumer as distributed')
  assert.equal(produceTransaction.sampled, consumeTransaction.sampled, 'sampling should match')

  assert.equal(consumeTransaction.incomingCatId, null, 'should not set old CAT properties')

  assert.equal(produceTransaction.id, consumeTransaction.parentId, 'should have proper parent id')
  assert.equal(
    produceTransaction.traceId,
    consumeTransaction.traceId,
    'should have proper trace id'
  )
  const [produceSegment] = produceTransaction.trace.getChildren(produceTransaction.trace.root.id)
  assert.equal(
    produceSegment.id,
    consumeTransaction.parentSpanId,
    'should have proper parentSpanId'
  )
  assert.equal(consumeTransaction.parentTransportType, 'AMQP', 'should have correct transport type')
}

function verifyConsumeTransaction(tx, exchange, queue, routingKey) {
  assertMetrics(
    tx.metrics,
    [
      [{ name: 'OtherTransaction/Message/RabbitMQ/Exchange/Named/' + exchange }],
      [{ name: 'OtherTransactionTotalTime/Message/RabbitMQ/Exchange/Named/' + exchange }],
      [{ name: 'OtherTransaction/Message/all' }],
      [{ name: 'OtherTransaction/all' }],
      [{ name: 'OtherTransactionTotalTime' }]
    ],
    false,
    false
  )

  assert.equal(
    tx.getFullName(),
    'OtherTransaction/Message/RabbitMQ/Exchange/Named/' + exchange,
    'should not set transaction name'
  )

  const consume = metrics.findSegment(
    tx.trace,
    tx.trace.root,
    'OtherTransaction/Message/RabbitMQ/Exchange/Named/' + exchange
  )
  assert.equal(consume, tx.baseSegment)
  const segmentAttrs = consume.getAttributes()
  assert.equal(segmentAttrs.host, params.rabbitmq_host, 'should have host on segment')
  assert.equal(segmentAttrs.port, params.rabbitmq_port, 'should have port on segment')

  const attributes = tx.trace.attributes.get(DESTINATIONS.TRANS_TRACE)
  assert.equal(
    attributes['message.routingKey'],
    routingKey,
    'should have routing key transaction parameter'
  )
  assert.equal(
    attributes['message.queueName'],
    queue,
    'should have queue name transaction parameter'
  )
  if (tx.agent.config.distributed_tracing.enabled) {
    assertSpanKind({
      agent: tx.agent,
      segments: [
        { name: tx.name, kind: 'consumer' }
      ]
    })
  }
}

function verifySendToQueue(tx) {
  assertSegments(tx.trace, tx.trace.root, ['MessageBroker/RabbitMQ/Exchange/Produce/Named/Default'])

  assertMetrics(
    tx.metrics,
    [[{ name: 'MessageBroker/RabbitMQ/Exchange/Produce/Named/Default' }]],
    false,
    false
  )

  const segment = metrics.findSegment(
    tx.trace,
    tx.trace.root,
    'MessageBroker/RabbitMQ/Exchange/Produce/Named/Default'
  )
  const attributes = segment.getAttributes()
  assert.equal(attributes.host, params.rabbitmq_host, 'should have host on segment')
  assert.equal(attributes.port, params.rabbitmq_port, 'should have port on segment')
  assert.equal(attributes.routing_key, 'testQueue', 'should store routing key')
  assert.equal(attributes.reply_to, 'my.reply.queue', 'should store reply to')
  assert.equal(attributes.correlation_id, 'correlation-id', 'should store correlation id')
}

function verifyProduce(tx, exchangeName, routingKey, isCallback) {
  let segments = []

  if (isCallback) {
    segments = [
      'Channel#assertExchange',
      [
        'Channel#assertQueue',
        [
          'Channel#bindQueue',
          [
            'MessageBroker/RabbitMQ/Exchange/Produce/Named/' + exchangeName
          ]
        ]
      ]
    ]
  } else {
    segments = [
      'Channel#assertExchange',
      'Channel#assertQueue',
      'Channel#bindQueue',
      'MessageBroker/RabbitMQ/Exchange/Produce/Named/' + exchangeName
    ]
  }

  assertSegments(tx.trace, tx.trace.root, segments, 'should have expected segments')

  assertMetrics(
    tx.metrics,
    [[{ name: 'MessageBroker/RabbitMQ/Exchange/Produce/Named/' + exchangeName }]],
    false,
    false
  )

  const segment = metrics.findSegment(
    tx.trace,
    tx.trace.root,
    'MessageBroker/RabbitMQ/Exchange/Produce/Named/' + exchangeName
  )
  const attributes = segment.getAttributes()
  if (routingKey) {
    assert.equal(attributes.routing_key, routingKey, 'should have routing key')
  } else {
    assert.ok(!attributes.routing_key, 'should not have routing key')
  }

  assert.equal(attributes.host, params.rabbitmq_host, 'should have host on segment')
  assert.equal(attributes.port, params.rabbitmq_port, 'should have port on segment')
}

function verifyGet({ tx, exchangeName, routingKey, queue, assertAttr }) {
  const produceName = 'MessageBroker/RabbitMQ/Exchange/Produce/Named/' + exchangeName
  const consumeName = 'MessageBroker/RabbitMQ/Exchange/Consume/Named/' + queue
  assertSegments(tx.trace, tx.trace.root, [produceName, consumeName])
  assertMetrics(tx.metrics, [[{ name: produceName }], [{ name: consumeName }]], false, false)
  const segment = metrics.findSegment(tx.trace, tx.trace.root, consumeName)
  const attributes = segment.getAttributes()
  if (assertAttr) {
    assert.equal(attributes.host, params.rabbitmq_host, 'should have host on segment')
    assert.equal(attributes.port, params.rabbitmq_port, 'should have port on segment')
    assert.equal(attributes.routing_key, routingKey, 'should have routing key on get')
  } else {
    assert.ok(!attributes.host, 'should not have host on segment')
    assert.ok(!attributes.port, 'should not have port on segment')
    assert.ok(!attributes.routing_key, 'should not have routing key on get')
  }
  assertSpanKind({
    agent: tx.agent,
    segments: [
      { name: produceName, kind: 'producer' },
      { name: consumeName, kind: 'producer' },
    ]
  })
}

function verifyPurge(tx, isCallback) {
  let segments = []

  if (isCallback) {
    segments = [
      'Channel#assertExchange',
      [
        'Channel#assertQueue',
        [
          'Channel#bindQueue',
          [
            'MessageBroker/RabbitMQ/Queue/Purge/Temp',
          ]
        ]
      ]
    ]
  } else {
    segments = [
      'Channel#assertExchange',
      'Channel#assertQueue',
      'Channel#bindQueue',
      'MessageBroker/RabbitMQ/Queue/Purge/Temp'
    ]
  }
  assertSegments(tx.trace, tx.trace.root, segments, 'should have expected segments')

  assertMetrics(tx.metrics, [[{ name: 'MessageBroker/RabbitMQ/Queue/Purge/Temp' }]], false, false)
}

function verifyTransaction(agent, tx, msg) {
  const transaction = agent.getTransaction()
  assert.equal(transaction.id, tx.id, 'should have correct transaction in ' + msg)
}

function getChannel(amqplib, cb) {
  if (cb) {
    amqplib.connect(CON_STRING, null, function (err, conn) {
      if (err) {
        return cb(err)
      }

      conn.createChannel(function (err, channel) {
        cb(err, {
          connection: conn,
          channel
        })
      })
    })
  } else {
    return amqplib.connect(CON_STRING).then(function (conn) {
      return conn.createChannel().then(function (channel) {
        return { connection: conn, channel }
      })
    })
  }
}

/**
 * Deletes the per-process exchanges so they do not accumulate on the broker.
 *
 * @param {object} amqplib The promise based `amqplib` module.
 * @returns {Promise<void>} Resolves when the exchanges have been deleted.
 */
async function deleteExchanges(amqplib) {
  const { connection, channel } = await getChannel(amqplib)
  await channel.deleteExchange(exports.DIRECT_EXCHANGE)
  await channel.deleteExchange(exports.FANOUT_EXCHANGE)
  await connection.close()
}
