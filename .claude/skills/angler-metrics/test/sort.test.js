/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const { comparePkgMajor, splitPkgMajor } = require('../scripts/lib/sort')

test('splitPkgMajor separates a trailing numeric major', () => {
  assert.deepStrictEqual(splitPkgMajor('@nestjs/core/12'), { pkg: '@nestjs/core', major: 12 })
  assert.deepStrictEqual(splitPkgMajor('@nestjs/core'), { pkg: '@nestjs/core', major: null })
  assert.deepStrictEqual(splitPkgMajor('amqplib/0'), { pkg: 'amqplib', major: 0 })
  assert.deepStrictEqual(splitPkgMajor('aws-sdk/Version/2', { infix: 'Version' }), { pkg: 'aws-sdk', major: 2 })
  assert.deepStrictEqual(splitPkgMajor('aws-sdk/2', { infix: 'Version' }), { pkg: 'aws-sdk/2', major: null })
})

test('comparePkgMajor matches the ordering of Angler PR 881', () => {
  // Excerpt of the merged PR 881 section, in its final order.
  const expected = [
    '@anthropic-ai/sdk',
    '@anthropic-ai/sdk/0',
    '@aws-sdk/smithy-client/3',
    '@azure/functions',
    '@google/adk/2',
    '@google/genai',
    '@grpc/grpc-js',
    '@nestjs/core',
    '@nestjs/core/8',
    '@nestjs/core/9',
    '@nestjs/core/10',
    '@nestjs/core/12',
    '@node-redis/client',
    '@opensearch-project/opensearch',
    '@redis/client/6',
    '@smithy/core',
    '@smithy/smithy-client',
    'amqplib',
    'amqplib/0',
    'mysql',
    'mysql/2',
    'mysql2',
    'mysql2/2',
    'router',
    'undici/8',
    'when'
  ]
  const shuffled = [...expected].reverse()
  const sorted = shuffled.map((s) => splitPkgMajor(s)).sort(comparePkgMajor)
  assert.deepStrictEqual(
    sorted.map((e) => (e.major === null ? e.pkg : `${e.pkg}/${e.major}`)),
    expected
  )
})
