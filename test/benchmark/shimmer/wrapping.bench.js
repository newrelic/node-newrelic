/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const benchmark = require('#testlib/benchmark.js')
const shimmer = require('#agentlib/shimmer.js')

const suite = benchmark.createBenchmark({ name: 'shimmer wrapping', delay: 0.01 })

suite.add({
  name: 'shimmer.unwrapAll()',
  fn: function () {
    return shimmer.unwrapAll()
  }
})

suite.run()
