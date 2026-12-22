/*
 * Copyright 2024 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')

const {
  LambdaProxyWebRequest,
  isGatewayV1ProxyEvent,
  isGatewayV2ProxyEvent
} = require('../../../lib/serverless/api-gateway')

const {
  restApiGatewayV1Event,
  httpApiGatewayV1Event,
  httpApiGatewayV2Event,
  httpApiGatewayV2EventAlt,
  lambdaV1InvocationEvent,
  albEvent,
  lambdaEvent,
  lambdaAuthorizerEvent
} = require('./fixtures')

test('isGatewayV1ProxyEvent', () => {
  assert.equal(isGatewayV1ProxyEvent(restApiGatewayV1Event), true)
  assert.equal(isGatewayV1ProxyEvent(httpApiGatewayV1Event), true)
  assert.equal(isGatewayV1ProxyEvent(httpApiGatewayV2Event), false)
  assert.equal(isGatewayV1ProxyEvent(httpApiGatewayV2EventAlt), false)
  assert.equal(isGatewayV1ProxyEvent(lambdaV1InvocationEvent), false)
  assert.equal(isGatewayV1ProxyEvent(albEvent), true)
  assert.equal(isGatewayV1ProxyEvent(lambdaEvent), false)
  assert.equal(isGatewayV1ProxyEvent(lambdaAuthorizerEvent), false)
})

test('isGatewayV2ProxyEvent', () => {
  assert.equal(isGatewayV2ProxyEvent(restApiGatewayV1Event), false)
  assert.equal(isGatewayV2ProxyEvent(httpApiGatewayV1Event), false)
  assert.equal(isGatewayV2ProxyEvent(httpApiGatewayV2Event), true)
  assert.equal(isGatewayV2ProxyEvent(httpApiGatewayV2EventAlt), true)
  assert.equal(isGatewayV2ProxyEvent(lambdaV1InvocationEvent), false)
  assert.equal(isGatewayV2ProxyEvent(albEvent), false)
  assert.equal(isGatewayV2ProxyEvent(lambdaEvent), false)
  assert.equal(isGatewayV2ProxyEvent(lambdaAuthorizerEvent), false)
})

test('LambdaProxyWebRequest headersDistinct', async (t) => {
  await t.test('uses multi value headers when present', () => {
    const request = new LambdaProxyWebRequest(restApiGatewayV1Event)
    assert.deepEqual(request.headersDistinct, {
      header1: ['value1'],
      header2: ['value1', 'value2']
    })
  })

  await t.test('wraps single value headers in arrays', () => {
    const request = new LambdaProxyWebRequest(httpApiGatewayV2Event)
    assert.deepEqual(request.headersDistinct, {
      header1: ['value1'],
      header2: ['value1,value2'],
      accept: ['application/json']
    })
  })

  await t.test('lowercases header names and merges case variants', () => {
    const event = {
      ...restApiGatewayV1Event,
      multiValueHeaders: {
        Baggage: ['userId=alice'],
        baggage: ['serverNode=DF%2028'],
        'X-Forwarded-Port': ['443']
      }
    }
    const request = new LambdaProxyWebRequest(event)
    assert.deepEqual(request.headersDistinct, {
      baggage: ['userId=alice', 'serverNode=DF%2028'],
      'x-forwarded-port': ['443']
    })
  })

  await t.test('falls back to headers when multi value headers is null', () => {
    const event = {
      ...restApiGatewayV1Event,
      headers: { baggage: 'userId=alice' },
      multiValueHeaders: null
    }
    const request = new LambdaProxyWebRequest(event)
    assert.deepEqual(request.headersDistinct, { baggage: ['userId=alice'] })
  })

  await t.test('skips headers with null or undefined values', () => {
    const event = {
      ...restApiGatewayV1Event,
      multiValueHeaders: {
        baggage: ['userId=alice'],
        empty: null,
        missing: undefined
      }
    }
    const request = new LambdaProxyWebRequest(event)
    assert.deepEqual(request.headersDistinct, { baggage: ['userId=alice'] })
  })

  await t.test('is empty when the event has no headers', () => {
    const event = {
      ...httpApiGatewayV2Event,
      headers: undefined
    }
    const request = new LambdaProxyWebRequest(event)
    assert.deepEqual(request.headersDistinct, {})
  })
})
