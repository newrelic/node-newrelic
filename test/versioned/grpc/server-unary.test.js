/*
 * Copyright 2024 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { once } = require('node:events')

const { removeModules } = require('../../lib/cache-buster')
const { notHas } = require('../../lib/custom-assertions')
const helper = require('../../lib/agent_helper')

const DESTINATIONS = require('../../../lib/config/attribute-filter').DESTINATIONS
const DESTINATION = DESTINATIONS.TRANS_EVENT | DESTINATIONS.ERROR_EVENT

const { ERR_CODE, ERR_SERVER_MSG } = require('./constants.cjs')
const {
  assertContext,
  assertError,
  assertDistributedTracing,
  assertServerMetrics,
  assertServerTransaction,
  makeUnaryRequest,
  createServer,
  getClient,
  getServerTransactionName
} = require('./util.cjs')
const createServerMethods = require('./grpc-server.cjs')

test.beforeEach(async (ctx) => {
  ctx.nr = {}
  ctx.nr.agent = helper.instrumentMockedAgent()
  ctx.nr.grpc = require('@grpc/grpc-js')

  const { port, proto, server } = await createServer(ctx.nr.grpc, ctx.nr.agent)
  ctx.nr.port = port
  ctx.nr.proto = proto
  ctx.nr.server = server
  ctx.nr.client = getClient(ctx.nr.grpc, proto, port)
})

test.afterEach((ctx) => {
  helper.unloadAgent(ctx.nr.agent)
  ctx.nr.server.forceShutdown()
  ctx.nr.client.close()
  removeModules(['@grpc/grpc-js'])
})

test('should track unary server requests', async (t) => {
  const { agent, client } = t.nr
  const [request, trace] = await Promise.allSettled([
    makeUnaryRequest({
      client,
      fnName: 'sayHello',
      payload: { name: 'New Relic' }
    }),
    once(agent, 'transactionFinished')
  ])
  assert.ok(request.value, 'got a response')
  const response = request.value
  assert.ok(trace.value, 'transaction exists')
  const [transaction] = trace.value

  assertServerTransaction({ transaction, fnName: 'SayHello' })
  assertServerMetrics({ agentMetrics: agent.metrics._metrics, fnName: 'SayHello' })

  assert.ok(response, 'response exists')
  assert.equal(response.message, 'Hello New Relic', 'response message is correct')
  assertContext({ response, key: 'cb', txId: transaction.id, segmentName: '/helloworld.Greeter/SayHello' })
})

test('should add DT headers when `distributed_tracing` is enabled', async (t) => {
  const { agent, client } = t.nr
  let serverTransaction
  let clientTransaction
  agent.on('transactionFinished', (tx) => {
    if (tx.name === getServerTransactionName('SayHello')) {
      serverTransaction = tx
    }
  })

  await helper.runInTransaction(agent, 'web', async (tx) => {
    clientTransaction = tx
    clientTransaction.name = 'clientTransaction'
    const response = await makeUnaryRequest({
      client,
      fnName: 'sayHello',
      payload: { name: 'New Relic' }
    })
    assert.ok(response, 'response exists')
    tx.end()
  })

  assertDistributedTracing({ clientTransaction, serverTransaction })
})

test('should accept inbound baggage metadata', async (t) => {
  const { agent, client, grpc } = t.nr
  const baggage = [
    'userId=alice,isProduction=false',
    'serverNode=DF%2028'
  ]
  const outboundHeaders = {}
  agent.on('transactionFinished', (tx) => {
    if (tx.name === getServerTransactionName('SayHello')) {
      // Read back the baggage the server transaction would propagate.
      tx.addOutboundHeaders({ headers: outboundHeaders })
    }
  })

  const metadata = new grpc.Metadata()
  for (const value of baggage) {
    metadata.add('baggage', value)
  }
  const response = await new Promise((resolve, reject) => {
    client.sayHello({ name: 'baggage' }, metadata, (err, res) => {
      if (err) return reject(err)
      resolve(res)
    })
  })
  assert.ok(response, 'response exists')

  // Node's HTTP/2 server combines repeated fields into a single comma
  // separated value before `@grpc/grpc-js` builds the server side metadata.
  assert.deepEqual(outboundHeaders.baggage, [baggage.join(', ')])
})

test('should not include distributed trace headers when there is no client transaction', async (t) => {
  const { agent, client } = t.nr
  let serverTransaction
  agent.on('transactionFinished', (tx) => {
    serverTransaction = tx
  })
  const payload = { name: 'dt not in transaction' }
  const response = await makeUnaryRequest({ client, fnName: 'sayHello', payload })
  assert.ok(response, 'response exists')
  const attributes = serverTransaction.trace.attributes.get(DESTINATION)
  notHas({
    found: attributes,
    doNotWant: 'request.header.traceparent',
    msg: 'should not have traceparent in headers'
  })
})

test('should not add DT headers when `distributed_tracing` is disabled', async (t) => {
  const { agent, client } = t.nr
  let serverTransaction
  let clientTransaction
  agent.on('transactionFinished', (tx) => {
    if (tx.name === getServerTransactionName('SayHello')) {
      serverTransaction = tx
    }
  })

  agent.config.distributed_tracing.enabled = false
  await helper.runInTransaction(agent, 'web', async (tx) => {
    clientTransaction = tx
    clientTransaction.name = 'clientTransaction'
    const response = await makeUnaryRequest({
      client,
      fnName: 'sayHello',
      payload: { name: 'New Relic' }
    })
    assert.ok(response, 'response exists')
    tx.end()
  })

  const attributes = serverTransaction.trace.attributes.get(DESTINATION)
  notHas({
    found: attributes,
    doNotWant: 'request.header.traceparent',
    msg: 'should not have traceparent in headers'
  })
})

test('should not re-instrument already registered handlers', async (t) => {
  const { agent, proto, server } = t.nr
  const serverMethods = createServerMethods(server, agent)

  try {
    server.addService(proto.Greeter.service, serverMethods)
  } catch (error) {
    assert.equal(error.message, 'Method handler for /helloworld.Greeter/SayHello already provided.')
  }
})

test('should handle concurrent requests without double-wrapping onCallEnd', async (t) => {
  const { agent, client } = t.nr
  const transactions = []
  agent.on('transactionFinished', (tx) => {
    transactions.push(tx)
  })

  // Make multiple concurrent requests to verify onCallEnd doesn't get wrapped
  // multiple times.
  const requests = []
  for (let i = 0; i < 5; i++) {
    requests.push(
      makeUnaryRequest({
        client,
        fnName: 'sayHello',
        payload: { name: `Concurrent-${i}` }
      })
    )
  }

  const responses = await Promise.all(requests)
  assert.equal(responses.length, 5, 'should have 5 responses')
  responses.forEach((response, i) => {
    assert.ok(response, `response ${i} exists`)
    assert.equal(response.message, `Hello Concurrent-${i}`, `response ${i} message is correct`)
  })
  assert.equal(transactions.length, 5, 'should have 5 transactions')
  transactions.forEach((transaction) => {
    assertServerTransaction({ transaction, fnName: 'SayHello' })
  })
})

const grpcConfigs = [
  { record_errors: true, ignore_status_codes: [], should: true },
  { record_errors: false, ignore_status_codes: [], should: false },
  { record_errors: true, ignore_status_codes: [9], should: false }
]
for (const config of grpcConfigs) {
  const should = config.should ? 'should' : 'should not'
  const testName = `${should} record errors in a transaction when ignoring ${config.ignore_status_codes}`

  test(testName, async (t) => {
    const { agent, client } = t.nr
    agent.config.grpc.record_errors = config.record_errors
    agent.config.grpc.ignore_status_codes = config.ignore_status_codes
    const expectedStatusCode = ERR_CODE
    const expectedStatusText = ERR_SERVER_MSG
    let transaction
    agent.on('transactionFinished', (tx) => {
      if (tx.name === getServerTransactionName('SayError')) {
        transaction = tx
      }
    })

    try {
      await makeUnaryRequest({
        client,
        fnName: 'sayError',
        payload: { oh: 'noes' }
      })
    } catch {
      // err tested in client tests
    }

    assertError({
      transaction,
      errors: agent.errors,
      agentMetrics: agent.metrics._metrics,
      expectErrors: config.should,
      expectedStatusCode,
      expectedStatusText,
      fnName: 'SayError'
    })
  })
}
