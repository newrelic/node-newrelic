/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const description = require('../description.js')

const enabledDescription = description`
When true, the agent starts in worker threads. By default the agent only
starts on the main thread, and logs a warning and does not start when loaded
in a worker thread. This default was introduced in v11.0.0 to reduce
unnecessary overhead: in testing, traces and spans from worker threads were
only useful when the work was entirely contained in the worker thread. Running
the agent in worker threads is not officially supported.
`

module.exports = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'worker-threads.js',
  type: 'object',
  description: 'Settings for how the agent behaves in worker threads.',
  properties: {
    enabled: {
      type: 'boolean',
      default: false,
      description: enabledDescription
    }
  },
  additionalProperties: true
}
