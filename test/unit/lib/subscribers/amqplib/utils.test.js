/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { amqpConnection } = require('#agentlib/symbols.js')
const {
  getClusterAttributes,
  getConsumeDestinationName,
  getProduceDestinationName,
  isClusterMetricsEnabled,
  parseVhost,
  recordClusterMetric
} = require('#agentlib/subscribers/amqplib/utils.js')

function makeAgent() {
  const recorded = []
  return {
    recorded,
    metrics: {
      getOrCreateMetric(name) {
        return { incrementCallCount: () => recorded.push(name) }
      }
    }
  }
}

function makeChannel(info = { cluster: 'c1', vhost: '/' }) {
  return { connection: { [amqpConnection]: info } }
}

test('isClusterMetricsEnabled', () => {
  assert.equal(isClusterMetricsEnabled({ rabbitmq: { cluster_metrics: { enabled: true } } }), true)
  assert.equal(isClusterMetricsEnabled({ rabbitmq: { cluster_metrics: { enabled: false } } }), false)
})

test('parseVhost', async (t) => {
  const cases = [
    ['amqp://localhost:5672', '/'],
    ['amqp://localhost:5672/', '/'],
    ['amqp://localhost:5672/orders', 'orders'],
    ['amqp://localhost:5672/%2Fprod', '/prod'],
    ['not a url', '/']
  ]
  for (const [url, expected] of cases) {
    await t.test(`string ${url}`, () => assert.equal(parseVhost([url]), expected))
  }
  await t.test('object with vhost', () => assert.equal(parseVhost([{ vhost: 'v' }]), 'v'))
  await t.test('object without vhost', () => assert.equal(parseVhost([{ hostname: 'h' }]), '/'))
  await t.test('no args', () => assert.equal(parseVhost(), '/'))
})

test('getClusterAttributes', () => {
  assert.deepEqual(getClusterAttributes(makeChannel()), {
    'rabbitmq.cluster.name': 'c1',
    'rabbitmq.vhost.name': '/'
  })
  assert.deepEqual(getClusterAttributes(makeChannel({ cluster: undefined, vhost: '/' })), {})
  assert.deepEqual(getClusterAttributes(makeChannel({ cluster: 'c', vhost: '' })), {})
  assert.deepEqual(getClusterAttributes({}), {})
})

test('recordClusterMetric', async (t) => {
  const prefix = 'MessageBroker/RabbitMQ/Cluster/c1/VHost'

  await t.test('records produce to an exchange with raw name', () => {
    const agent = makeAgent()
    recordClusterMetric({ agent, channel: makeChannel(), kind: 'Produce/Exchange', name: 'orders' })
    assert.deepEqual(agent.recorded, [`${prefix}///Produce/Exchange/orders`])
  })

  await t.test('keeps amq. exchanges', () => {
    const agent = makeAgent()
    recordClusterMetric({ agent, channel: makeChannel(), kind: 'Produce/Exchange', name: 'amq.fanout' })
    assert.deepEqual(agent.recorded, [`${prefix}///Produce/Exchange/amq.fanout`])
  })

  await t.test('records with a custom vhost', () => {
    const agent = makeAgent()
    const channel = makeChannel({ cluster: 'c1', vhost: 'prod' })
    recordClusterMetric({ agent, channel, kind: 'Consume/Queue', name: 'q' })
    assert.deepEqual(agent.recorded, [`${prefix}/prod/Consume/Queue/q`])
  })

  const skipped = [
    ['amq. queue', makeChannel(), 'Consume/Queue', 'amq.gen-123'],
    ['amq. routing key', makeChannel(), 'Produce/Queue', 'amq.rk'],
    ['empty name', makeChannel(), 'Consume/Queue', ''],
    ['undefined name', makeChannel(), 'Produce/Queue', undefined],
    ['slash in name', makeChannel(), 'Produce/Exchange', 'a/b'],
    ['slash in cluster', makeChannel({ cluster: 'a/b', vhost: '/' }), 'Consume/Queue', 'q'],
    ['missing cluster', makeChannel({ vhost: '/' }), 'Consume/Queue', 'q'],
    ['empty cluster', makeChannel({ cluster: '', vhost: '/' }), 'Consume/Queue', 'q'],
    ['empty vhost', makeChannel({ cluster: 'c1', vhost: '' }), 'Consume/Queue', 'q'],
    ['no connection info', {}, 'Consume/Queue', 'q']
  ]
  for (const [label, channel, kind, name] of skipped) {
    await t.test(`skips ${label}`, () => {
      const agent = makeAgent()
      recordClusterMetric({ agent, channel, kind, name })
      assert.deepEqual(agent.recorded, [])
    })
  }
})

test('getProduceDestinationName', () => {
  assert.equal(getProduceDestinationName({ exchange: 'e', routingKey: 'k' }), 'e:k')
  assert.equal(getProduceDestinationName({ exchange: '', routingKey: 'k' }), 'k')
  assert.equal(getProduceDestinationName({ exchange: 'e', routingKey: '' }), 'e')
  assert.equal(getProduceDestinationName({ exchange: '', routingKey: '' }), 'amq.default')
  assert.equal(getProduceDestinationName({}), 'amq.default')
})

test('getConsumeDestinationName', () => {
  assert.equal(getConsumeDestinationName({ exchange: '', routingKey: 'orders', queue: 'orders' }), 'orders')
  assert.equal(getConsumeDestinationName({ exchange: 'logs', routingKey: '', queue: 'q1' }), 'logs:q1')
  assert.equal(getConsumeDestinationName({ exchange: 'e', routingKey: 'k', queue: 'q' }), 'e:k:q')
  assert.equal(getConsumeDestinationName({ exchange: 'e', routingKey: 'q', queue: 'q' }), 'e:q')
  assert.equal(getConsumeDestinationName({ exchange: 'orders', routingKey: 'new', queue: 'new' }), 'orders:new')
  assert.equal(getConsumeDestinationName({ exchange: '', routingKey: '', queue: 'q' }), 'q')
})
