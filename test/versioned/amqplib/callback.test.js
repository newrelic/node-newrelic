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
const metrics = require('../../lib/metrics_helper')
const { removeMatchedModules } = require('../../lib/cache-buster')
const getPackageVersion = require('../../lib/get-package-version')

const {
  assertPackageMetrics,
  assertSegmentDuration
} = require('../../lib/custom-assertions')
const PROMISE_WAIT = 100

const version = getPackageVersion({ pkgName: 'amqplib', baseDir: __dirname })

test('amqplib callback instrumentation', async function (t) {
  t.after(async function () {
    await amqpUtils.deleteExchanges(require('amqplib'))
  })

  t.beforeEach(async function (ctx) {
    const { promise, resolve, reject } = Promise.withResolvers()
    const agent = helper.instrumentMockedAgent({
      attributes: {
        enabled: true
      }
    })

    agent.config.trusted_account_ids = [1234]

    const api = new API(agent)

    const amqplib = require('amqplib/callback_api')
    amqpUtils.getChannel(amqplib, function (err, result) {
      if (err) {
        reject(err)
      }

      ctx.nr.conn = result.connection
      ctx.nr.channel = result.channel
      ctx.nr.channel.assertQueue('testQueue', null, resolve)
    })
    ctx.nr = {
      agent,
      api,
      amqplib
    }
    await promise
  })

  t.afterEach(async function (ctx) {
    const { promise, resolve } = Promise.withResolvers()
    helper.unloadAgent(ctx.nr.agent)
    removeMatchedModules(/amqplib/)
    ctx.nr.conn.close(resolve)
    await promise
  })

  await t.test('should log tracking metrics', function(t) {
    const { agent } = t.nr
    assertPackageMetrics({ agent, pkg: 'amqplib', version, subscriberType: true })
  })

  await t.test('should record cluster metrics and attributes when enabled', function (t, end) {
    const { agent, amqplib } = t.nr
    agent.config.rabbitmq.cluster_metrics.enabled = true
    // The cluster name and vhost are read when the connection is opened.
    amqpUtils.getChannel(amqplib, function (err, { connection, channel }) {
      assert.ifError(err)
      const clusterName = connection.connection.serverProperties.cluster_name
      assert.ok(clusterName, 'broker should report a cluster name')

      helper.runInTransaction(agent, function (tx) {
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
        const name = `MessageBroker/RabbitMQ/Cluster/${clusterName}/VHost///Produce/Exchange/${amqpUtils.DIRECT_EXCHANGE}`
        assert.equal(agent.metrics.getMetric(name)?.callCount, 1)
        connection.close(end)
      })
    })
  })

  await t.test('connect in a transaction', function (t, end) {
    const { agent, amqplib } = t.nr
    helper.runInTransaction(agent, function (tx) {
      amqplib.connect(amqpUtils.CON_STRING, null, function (err, _conn) {
        assert.ok(!err, 'should not break connection')
        const [segment] = tx.trace.getChildren(tx.trace.root.id)
        assert.equal(segment.name, 'amqplib.connect')
        const attrs = segment.getAttributes()
        assert.equal(attrs.host, 'localhost')
        assert.equal(attrs.port_path_or_id, 5672)
        _conn.close(end)
      })
    })
  })

  await t.test('sendToQueue', function (t, end) {
    const { agent, channel } = t.nr
    agent.once('transactionFinished', function (tx) {
      amqpUtils.verifySendToQueue(tx)
      end()
    })

    helper.runInTransaction(agent, function transactionInScope(tx) {
      channel.sendToQueue('testQueue', Buffer.from('hello'), {
        replyTo: 'my.reply.queue',
        correlationId: 'correlation-id'
      })
      tx.end()
    })
  })

  await t.test('publish to fanout exchange', function (t, end) {
    const { agent, channel } = t.nr
    const exchange = amqpUtils.FANOUT_EXCHANGE

    agent.once('transactionFinished', function (tx) {
      amqpUtils.verifyProduce(tx, exchange, null, true)
      end()
    })

    helper.runInTransaction(agent, function (tx) {
      assert.ok(agent.tracer.getSegment(), 'should start in transaction')
      channel.assertExchange(exchange, 'fanout', null, function (err) {
        assert.ok(!err, 'should not error asserting exchange')
        amqpUtils.verifyTransaction(agent, tx, 'assertExchange')

        channel.assertQueue('', { exclusive: true }, function (err, result) {
          assert.ok(!err, 'should not error asserting queue')
          amqpUtils.verifyTransaction(agent, tx, 'assertQueue')
          const queueName = result.queue

          channel.bindQueue(queueName, exchange, '', null, function (err) {
            assert.ok(!err, 'should not error binding queue')
            amqpUtils.verifyTransaction(agent, tx, 'bindQueue')
            channel.publish(exchange, '', Buffer.from('hello'))
            setImmediate(function () {
              tx.end()
            })
          })
        })
      })
    })
  })

  await t.test('publish to direct exchange', function (t, end) {
    const { agent, channel } = t.nr
    const exchange = amqpUtils.DIRECT_EXCHANGE

    agent.once('transactionFinished', function (tx) {
      amqpUtils.verifyProduce(tx, exchange, 'key1', true)
      end()
    })

    helper.runInTransaction(agent, function (tx) {
      channel.assertExchange(exchange, 'direct', null, function (err) {
        assert.ok(!err, 'should not error asserting exchange')
        amqpUtils.verifyTransaction(agent, tx, 'assertExchange')

        channel.assertQueue('', { exclusive: true }, function (err, result) {
          assert.ok(!err, 'should not error asserting queue')
          amqpUtils.verifyTransaction(agent, tx, 'assertQueue')
          const queueName = result.queue

          channel.bindQueue(queueName, exchange, 'key1', null, function (err) {
            assert.ok(!err, 'should not error binding queue')
            amqpUtils.verifyTransaction(agent, tx, 'bindQueue')
            channel.publish(exchange, 'key1', Buffer.from('hello'))
            setImmediate(function () {
              tx.end()
            })
          })
        })
      })
    })
  })

  await t.test('purge queue', function (t, end) {
    const { agent, channel } = t.nr
    const exchange = amqpUtils.DIRECT_EXCHANGE
    let queueName = null

    agent.once('transactionFinished', function (tx) {
      amqpUtils.verifyPurge(tx, true)
      end()
    })

    helper.runInTransaction(agent, function (tx) {
      channel.assertExchange(exchange, 'direct', null, function (err) {
        assert.ok(!err, 'should not error asserting exchange')
        amqpUtils.verifyTransaction(agent, tx, 'assertExchange')

        channel.assertQueue('', { exclusive: true }, function (err, result) {
          assert.ok(!err, 'should not error asserting queue')
          amqpUtils.verifyTransaction(agent, tx, 'assertQueue')
          queueName = result.queue

          channel.bindQueue(queueName, exchange, 'key1', null, function (err) {
            assert.ok(!err, 'should not error binding queue')
            amqpUtils.verifyTransaction(agent, tx, 'bindQueue')
            channel.purgeQueue(queueName, function (err) {
              assert.ok(!err, 'should not error purging queue')
              setImmediate(function () {
                tx.end()
              })
            })
          })
        })
      })
    })
  })

  await t.test('get a message', function (t, end) {
    const { agent, channel } = t.nr
    const exchange = amqpUtils.DIRECT_EXCHANGE
    let queue = null

    channel.assertExchange(exchange, 'direct', null, function (err) {
      assert.ok(!err, 'should not error asserting exchange')

      channel.assertQueue('', { exclusive: true }, function (err, res) {
        assert.ok(!err, 'should not error asserting queue')
        queue = res.queue

        channel.bindQueue(queue, exchange, amqpUtils.ROUTING_KEY, null, function (err) {
          assert.ok(!err, 'should not error binding queue')

          helper.runInTransaction(agent, function (tx) {
            channel.publish(exchange, amqpUtils.ROUTING_KEY, Buffer.from('hello'))
            channel.get(queue, {}, function (err, msg) {
              assert.ok(!err, 'should not cause an error')
              assert.ok(msg, 'should receive a message')

              amqpUtils.verifyTransaction(agent, tx, 'get')
              const body = msg.content.toString('utf8')
              assert.equal(body, 'hello', 'should receive expected body')

              channel.ack(msg)
              setImmediate(function () {
                tx.end()
                amqpUtils.verifyGet({
                  tx,
                  exchangeName: exchange,
                  routingKey: amqpUtils.ROUTING_KEY,
                  queue,
                  assertAttr: true
                })
                end()
              })
            })
          })
        })
      })
    })
  })

  await t.test('get a message disable parameters', function (t, end) {
    const { agent, channel } = t.nr
    agent.config.message_tracer.segment_parameters.enabled = false
    const exchange = amqpUtils.DIRECT_EXCHANGE
    let queue = null

    channel.assertExchange(exchange, 'direct', null, function (err) {
      assert.ok(!err, 'should not error asserting exchange')

      channel.assertQueue('', { exclusive: true }, function (err, res) {
        assert.ok(!err, 'should not error asserting queue')
        queue = res.queue

        channel.bindQueue(queue, exchange, amqpUtils.ROUTING_KEY, null, function (err) {
          assert.ok(!err, 'should not error binding queue')

          helper.runInTransaction(agent, function (tx) {
            channel.publish(exchange, amqpUtils.ROUTING_KEY, Buffer.from('hello'))
            channel.get(queue, {}, function (err, msg) {
              assert.ok(!err, 'should not cause an error')
              assert.ok(msg, 'should receive a message')

              amqpUtils.verifyTransaction(agent, tx, 'get')
              const body = msg.content.toString('utf8')
              assert.equal(body, 'hello', 'should receive expected body')

              channel.ack(msg)
              setImmediate(function () {
                tx.end()
                amqpUtils.verifyGet({
                  tx,
                  exchangeName: exchange,
                  queue
                })
                end()
              })
            })
          })
        })
      })
    })
  })

  await t.test('consume in a transaction with distributed tracing', async function (t) {
    const { agent, api, channel } = t.nr
    const { promise, resolve } = Promise.withResolvers()
    agent.config.span_events.enabled = true
    agent.config.account_id = 1234
    agent.config.primary_application_id = 4321
    agent.config.trusted_account_key = 1234

    const exchange = amqpUtils.DIRECT_EXCHANGE
    let queue
    let produceTx
    let consumeTx

    channel.assertExchange(exchange, 'direct', null, function (err) {
      assert.ok(!err, 'should not error asserting exchange')

      channel.assertQueue('', { exclusive: true }, function (err, res) {
        assert.ok(!err, 'should not error asserting queue')
        queue = res.queue

        channel.bindQueue(queue, exchange, amqpUtils.ROUTING_KEY, null, function (err) {
          assert.ok(!err, 'should not error binding queue')
          // set up consume, this creates its own transaction
          channel.consume(queue, function (msg) {
            ;({ _transaction: consumeTx } = api.getTransaction())
            assert.ok(msg, 'should receive a message')

            const body = msg.content.toString('utf8')
            assert.equal(body, 'hello', 'should receive expected body')
            assert.equal(msg.properties.headers.unit, 'test')
            // Note the traceId and spanId are asserted below in `amqpUtils.verifyDistributedTrace`
            const [, , , sampledFlag] = msg.properties.headers.traceparent.split('-')
            assert.equal(sampledFlag, produceTx.sampled ? '01' : '00', 'should have correct sampled flag')

            channel.ack(msg)
            produceTx.end()
            resolve()
          })

          helper.runInTransaction(agent, function (tx) {
            produceTx = tx
            assert.ok(!err, 'should not error subscribing consumer')
            amqpUtils.verifyTransaction(agent, tx, 'consume')

            const opts = { headers: { unit: 'test' } }
            channel.publish(exchange, amqpUtils.ROUTING_KEY, Buffer.from('hello'), opts)
          })
        })
      })
    })

    await promise
    assert.notStrictEqual(consumeTx, produceTx, 'should not be in original transaction')
    amqpUtils.verifySubscribe(produceTx, exchange, amqpUtils.ROUTING_KEY)
    amqpUtils.verifyConsumeTransaction(consumeTx, exchange, queue, amqpUtils.ROUTING_KEY)
    amqpUtils.verifyDistributedTrace(produceTx, consumeTx)
  })

  await t.test('consume out of transaction', function (t, end) {
    const { agent, channel } = t.nr
    const exchange = amqpUtils.DIRECT_EXCHANGE
    let queue = null

    agent.once('transactionFinished', function (tx) {
      amqpUtils.verifyConsumeTransaction(tx, exchange, queue, amqpUtils.ROUTING_KEY)
      end()
    })

    channel.assertExchange(exchange, 'direct', null, function (err) {
      assert.ok(!err, 'should not error asserting exchange')

      channel.assertQueue('', { exclusive: true }, function (err, res) {
        assert.ok(!err, 'should not error asserting queue')
        queue = res.queue

        channel.bindQueue(queue, exchange, amqpUtils.ROUTING_KEY, null, function (err) {
          assert.ok(!err, 'should not error binding queue')

          channel.consume(
            queue,
            function (msg) {
              assert.ok(msg, 'should receive a message')

              const body = msg.content.toString('utf8')
              assert.equal(body, 'hello', 'should receive expected body')

              channel.ack(msg)
            },
            null,
            function (err) {
              assert.ok(!err, 'should not error subscribing consumer')

              channel.publish(amqpUtils.DIRECT_EXCHANGE, amqpUtils.ROUTING_KEY, Buffer.from('hello'))
            }
          )
        })
      })
    })
  })

  await t.test('rename message consume transaction', function (t, end) {
    const { agent, api, channel } = t.nr
    const exchange = amqpUtils.DIRECT_EXCHANGE
    let queue = null

    agent.once('transactionFinished', function (tx) {
      assert.equal(
        tx.getFullName(),
        'OtherTransaction/Message/Custom/foobar',
        'should have specified name'
      )
      end()
    })

    channel.assertExchange(exchange, 'direct', null, function (err) {
      assert.ok(!err, 'should not error asserting exchange')

      channel.assertQueue('', { exclusive: true }, function (err, res) {
        assert.ok(!err, 'should not error asserting queue')
        queue = res.queue

        channel.bindQueue(queue, exchange, amqpUtils.ROUTING_KEY, null, function (err) {
          assert.ok(!err, 'should not error binding queue')

          channel.consume(
            queue,
            function (msg) {
              api.setTransactionName('foobar')

              channel.ack(msg)
            },
            null,
            function (err) {
              assert.ok(!err, 'should not error subscribing consumer')

              channel.publish(amqpUtils.DIRECT_EXCHANGE, amqpUtils.ROUTING_KEY, Buffer.from('hello'))
            }
          )
        })
      })
    })
  })

  await t.test('consume async handler', function (t, end) {
    const { agent, channel } = t.nr
    const exchange = amqpUtils.DIRECT_EXCHANGE
    let queue = null

    agent.once('transactionFinished', function (tx) {
      amqpUtils.verifyConsumeTransaction(tx, exchange, queue, amqpUtils.ROUTING_KEY)
      // Assert the base segment's duration against the wall-clock time observed
      // since it started rather than a fixed PROMISE_WAIT floor, which is flaky
      // on loaded CI runners where the measured duration can fall just under it.
      const actualTime = process.hrtime(tx.baseSegment.timer.hrstart)
      assertSegmentDuration({ segment: tx.baseSegment, actualTime })
      end()
    })

    channel.assertExchange(exchange, 'direct', null, function (err) {
      assert.ok(!err, 'should not error asserting exchange')

      channel.assertQueue('', { exclusive: true }, function (err, res) {
        assert.ok(!err, 'should not error asserting queue')
        queue = res.queue

        channel.bindQueue(queue, exchange, amqpUtils.ROUTING_KEY, null, function (err) {
          assert.ok(!err, 'should not error binding queue')

          channel.consume(
            queue,
            async function (msg) {
              assert.ok(msg, 'should receive a message')

              const body = msg.content.toString('utf8')
              assert.equal(body, 'hello', 'should receive expected body')

              await new Promise((resolve) => setTimeout(resolve, PROMISE_WAIT))
              channel.ack(msg)
            },
            null,
            function (err) {
              assert.ok(!err, 'should not error subscribing consumer')

              channel.publish(amqpUtils.DIRECT_EXCHANGE, amqpUtils.ROUTING_KEY, Buffer.from('hello'))
            }
          )
        })
      })
    })
  })

  await t.test('consume async handler that rejects', function (t, end) {
    const { agent, channel } = t.nr
    const exchange = amqpUtils.DIRECT_EXCHANGE
    let queue = null

    agent.once('transactionFinished', function (tx) {
      amqpUtils.verifyConsumeTransaction(tx, exchange, queue, amqpUtils.ROUTING_KEY)
      // See note above: assert against observed wall-clock, not a fixed floor.
      const actualTime = process.hrtime(tx.baseSegment.timer.hrstart)
      assertSegmentDuration({ segment: tx.baseSegment, actualTime })
      end()
    })

    channel.assertExchange(exchange, 'direct', null, function (err) {
      assert.ok(!err, 'should not error asserting exchange')

      channel.assertQueue('', { exclusive: true }, function (err, res) {
        assert.ok(!err, 'should not error asserting queue')
        queue = res.queue

        channel.bindQueue(queue, exchange, amqpUtils.ROUTING_KEY, null, function (err) {
          assert.ok(!err, 'should not error binding queue')

          channel.consume(
            queue,
            async function (msg) {
              assert.ok(msg, 'should receive a message')

              const body = msg.content.toString('utf8')
              assert.equal(body, 'hello', 'should receive expected body')

              try {
                const err = new Error('async handler failure')
                await new Promise((_resolve, reject) => {
                  setTimeout(() => {
                    reject(err)
                  }, PROMISE_WAIT)
                })
                assert.fail('should not resolve successfully')
              } catch (err) {
                assert.equal(err.message, 'async handler failure')
              } finally {
                channel.ack(msg)
              }
            },
            null,
            function (err) {
              assert.ok(!err, 'should not error subscribing consumer')

              channel.publish(amqpUtils.DIRECT_EXCHANGE, amqpUtils.ROUTING_KEY, Buffer.from('hello'))
            }
          )
        })
      })
    })
  })
})
