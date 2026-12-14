/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

module.exports = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'transaction-segments.js',
  type: 'object',
  description: 'Settings for transaction trace segments, the individual operations (such as function calls, external requests, and datastore queries) that make up a transaction trace.',
  properties: {
    attributes: {
      type: 'object',
      description: 'Settings for filtering which attributes are included on transaction trace segments. These rules apply in addition to the global `attributes` settings.',
      properties: {
        enabled: {
          type: 'boolean',
          default: true,
          description: 'If set to `true`, the agent will include attributes on transaction trace segments.'
        },
        exclude: {
          type: 'array',
          items: {
            type: 'string'
          },
          default: [],
          description: 'A list containing prefixes of attributes to exclude from transaction trace segments. You may supply * as a wildcard at the end of a prefix.'
        },
        include: {
          type: 'array',
          items: {
            type: 'string'
          },
          default: [],
          description: 'A list containing prefixes of attributes to include in transaction trace segments. You may supply * as a wildcard at the end of a prefix.'
        }
      },
      additionalProperties: true
    }
  },
  additionalProperties: true
}
