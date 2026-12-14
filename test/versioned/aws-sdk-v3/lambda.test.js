/*
 * Copyright 2021 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')

const helper = require('../../lib/agent_helper')
const afterEach = require('./test-utils/after-each.js')
const checkAWSAttributes = require('./test-utils/check-aws-attributes.js')
const checkExternals = require('./test-utils/check-externals.js')
const {
  EXTERN_PATTERN,
  SEGMENT_DESTINATION
} = require('./test-utils/constants.js')
const { createEmptyResponseServer, FAKE_CREDENTIALS } = require('../../lib/aws-server-stubs')
const { match } = require('../../lib/custom-assertions')

function checkEntityLinkingSegments({ operations, tx, end, region = 'us-east-1', resourceId }) {
  const root = tx.trace.root

  const segments = checkAWSAttributes({ trace: tx.trace, segment: root, pattern: EXTERN_PATTERN })
  const accountId = tx.agent.config.cloud.aws.account_id
  const testFunctionName = 'funcName'

  assert(segments.length > 0, 'should have segments')
  assert.ok(accountId, 'account id should be set on agent config')

  segments.forEach((segment) => {
    const attrs = segment.attributes.get(SEGMENT_DESTINATION)

    match(attrs, {
      'aws.operation': operations[0],
      'aws.requestId': String,
      'aws.region': region,
      'aws.service': String,
      'cloud.resource_id': resourceId ?? `arn:aws:lambda:${region}:${accountId}:function:${testFunctionName}`,
      'cloud.platform': 'aws_lambda'
    })
  })
  end()
}

function checkNonLinkableSegments({ operations, tx, end }) {
  // When no account ID or ARN is available, make sure not to set cloud resource id or platform
  const root = tx.trace.root

  const segments = checkAWSAttributes({ trace: tx.trace, segment: root, pattern: EXTERN_PATTERN })
  const accountId = tx.agent.config?.cloud?.aws?.account_id

  assert(segments.length > 0, 'should have segments')
  assert.equal(accountId, undefined, 'account id should not have been set for this test')

  segments.forEach((segment) => {
    const attrs = segment.attributes.get(SEGMENT_DESTINATION)

    assert.equal(
      attrs['cloud.resource_id'],
      undefined,
      'if account Id has not been set, cloud.resource_id should not be set'
    )
    assert.equal(
      attrs['cloud.platform'],
      undefined,
      'if account Id has not been set, cloud.platform should not be set'
    )

    // other attributes should be as expected
    match(attrs, {
      'aws.operation': operations[0],
      'aws.requestId': String,
      'aws.service': String,
      'aws.region': 'us-east-1'
    })
  })
  end()
}

test('LambdaClient', async (t) => {
  t.beforeEach(async (ctx) => {
    ctx.nr = {}
    const server = createEmptyResponseServer()
    await new Promise((resolve) => {
      server.listen(0, resolve)
    })
    ctx.nr.server = server
    ctx.nr.agent = helper.instrumentMockedAgent()
    const { LambdaClient, ...lib } = require('@aws-sdk/client-lambda')
    ctx.nr.AddLayerVersionPermissionCommand = lib.AddLayerVersionPermissionCommand
    ctx.nr.InvokeCommand = lib.InvokeCommand
    const endpoint = `http://localhost:${server.address().port}`
    ctx.nr.service = new LambdaClient({
      credentials: FAKE_CREDENTIALS,
      endpoint,
      region: 'us-east-1'
    })
  })

  t.afterEach(afterEach)

  await t.test('AddLayerVersionPermissionCommand', (t, end) => {
    const { service, agent, AddLayerVersionPermissionCommand } = t.nr
    helper.runInTransaction(agent, async (tx) => {
      const cmd = new AddLayerVersionPermissionCommand({
        Action: 'lambda:GetLayerVersion' /* required */,
        LayerName: 'STRING_VALUE' /* required */,
        Principal: '*' /* required */,
        StatementId: 'STRING_VALUE' /* required */,
        VersionNumber: 2 /* required */,
        OrganizationId: 'o-0123456789',
        RevisionId: 'STRING_VALUE'
      })
      await service.send(cmd)
      tx.end()
      setImmediate(checkExternals, {
        service: 'Lambda',
        operations: ['AddLayerVersionPermissionCommand'],
        tx,
        end
      })
    })
  })

  await t.test('InvokeCommand', (t, end) => {
    const { service, agent, InvokeCommand } = t.nr
    agent.config.cloud.aws.account_id = 123456789123
    helper.runInTransaction(agent, async (tx) => {
      const cmd = new InvokeCommand({
        FunctionName: 'funcName',
        Payload: JSON.stringify({ prop1: 'test', prop2: 'test 2' })
      })
      await service.send(cmd)
      tx.end()
      setImmediate(checkEntityLinkingSegments, {
        operations: ['InvokeCommand'],
        tx,
        end
      })
    })
  })

  await t.test('InvokeCommand in GovCloud uses the aws-us-gov partition', (t, end) => {
    const { server, agent, InvokeCommand } = t.nr
    agent.config.cloud.aws.account_id = 123456789123
    const { LambdaClient } = require('@aws-sdk/client-lambda')
    const service = new LambdaClient({
      credentials: FAKE_CREDENTIALS,
      endpoint: `http://localhost:${server.address().port}`,
      region: 'us-gov-west-1'
    })
    helper.runInTransaction(agent, async (tx) => {
      const cmd = new InvokeCommand({
        FunctionName: 'funcName',
        Payload: JSON.stringify({ prop1: 'test', prop2: 'test 2' })
      })
      await service.send(cmd)
      tx.end()
      setImmediate(checkEntityLinkingSegments, {
        operations: ['InvokeCommand'],
        tx,
        end,
        region: 'us-gov-west-1',
        resourceId: 'arn:aws-us-gov:lambda:us-gov-west-1:123456789123:function:funcName'
      })
    })
  })

  await t.test('InvokeCommand with a full ARN as FunctionName uses it unchanged', (t, end) => {
    const { service, agent, InvokeCommand } = t.nr
    agent.config.cloud.aws.account_id = 123456789123
    const functionArn = 'arn:aws:lambda:us-east-1:123456789123:function:funcName'
    helper.runInTransaction(agent, async (tx) => {
      const cmd = new InvokeCommand({
        FunctionName: functionArn,
        Payload: JSON.stringify({ prop1: 'test', prop2: 'test 2' })
      })
      await service.send(cmd)
      tx.end()
      setImmediate(checkEntityLinkingSegments, {
        operations: ['InvokeCommand'],
        tx,
        end,
        resourceId: functionArn
      })
    })
  })

  await t.test('InvokeCommand with a full ARN as FunctionName does not need an account ID', (t, end) => {
    const { service, agent, InvokeCommand } = t.nr
    agent.config.cloud.aws.account_id = null
    const functionArn = 'arn:aws:lambda:us-east-1:123456789123:function:funcName'
    helper.runInTransaction(agent, async (tx) => {
      const cmd = new InvokeCommand({
        FunctionName: functionArn,
        Payload: JSON.stringify({ prop1: 'test', prop2: 'test 2' })
      })
      await service.send(cmd)
      tx.end()
      const segments = checkAWSAttributes({ trace: tx.trace, segment: tx.trace.root, pattern: EXTERN_PATTERN })
      assert(segments.length > 0, 'should have segments')
      segments.forEach((segment) => {
        const attrs = segment.attributes.get(SEGMENT_DESTINATION)
        assert.equal(attrs['cloud.resource_id'], functionArn)
        assert.equal(attrs['cloud.platform'], 'aws_lambda')
      })
      end()
    })
  })

  await t.test('InvokeCommand without account ID defined', (t, end) => {
    const { service, agent, InvokeCommand } = t.nr
    agent.config.cloud.aws.account_id = null
    helper.runInTransaction(agent, async (tx) => {
      const cmd = new InvokeCommand({
        FunctionName: 'funcName',
        Payload: JSON.stringify({ prop1: 'test', prop2: 'test 2' })
      })
      await service.send(cmd)
      tx.end()
      setImmediate(checkNonLinkableSegments, {
        operations: ['InvokeCommand'],
        tx,
        end
      })
    })
  })

  await t.test('InvokeCommand propagates request errors so the SDK can retry', async (t) => {
    const { server, agent, InvokeCommand } = t.nr
    agent.config.cloud.aws.account_id = 123456789123
    server.removeAllListeners('request')
    server.on('request', (req) => req.socket.destroy())

    const { LambdaClient } = require('@aws-sdk/client-lambda')
    const service = new LambdaClient({
      credentials: FAKE_CREDENTIALS,
      endpoint: `http://localhost:${server.address().port}`,
      region: 'us-east-1',
      maxAttempts: 2
    })

    await helper.runInTransaction(agent, async () => {
      const cmd = new InvokeCommand({ FunctionName: 'funcName' })
      await assert.rejects(service.send(cmd), (err) => {
        assert.equal(err.code, 'ECONNRESET')
        assert.equal(err.$metadata.attempts, 2)
        return true
      })
    })
  })

  await t.test('InvokeCommand outside of a transaction succeeds on a previously instrumented client', async (t) => {
    const { service, agent, InvokeCommand } = t.nr
    agent.config.cloud.aws.account_id = 123456789123

    await helper.runInTransaction(agent, async (tx) => {
      await service.send(new InvokeCommand({ FunctionName: 'funcName' }))
      tx.end()
    })

    await assert.doesNotReject(service.send(new InvokeCommand({ FunctionName: 'funcName' })))
  })
})
