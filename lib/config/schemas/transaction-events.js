/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

module.exports = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'transaction-events.js',
  type: 'object',
  description: 'Settings for transaction events. The agent records one `Transaction` event for each completed transaction, which can be queried with NRQL and used in dashboards and alerts. Each event includes the transaction name, timing, and error status, along with agent and custom attributes.',
  properties: {
    attributes: {
      type: 'object',
      description: 'Settings for filtering which attributes are included on transaction events. These rules apply in addition to the global `attributes` settings.',
      properties: {
        enabled: {
          type: 'boolean',
          default: true,
          description: 'If set to `true`, the agent will include attributes in transaction events.'
        },
        exclude: {
          'x-newrelic-env-var': 'NEW_RELIC_TRANSACTION_EVENTS_ATTRIBUTES_EXCLUDE',
          type: 'array',
          items: {
            type: 'string'
          },
          default: [],
          description: 'A list containing prefixes of attributes to exclude from transaction events. You may supply * as a wildcard at the end of a prefix.'
        },
        include: {
          'x-newrelic-env-var': 'NEW_RELIC_TRANSACTION_EVENTS_ATTRIBUTES_INCLUDE',
          type: 'array',
          items: {
            type: 'string'
          },
          default: [],
          description: 'A list containing prefixes of attributes to include in transaction events. You may supply * as a wildcard at the end of a prefix.'
        }
      },
      additionalProperties: true
    },
    enabled: {
      type: 'boolean',
      default: true,
      description: 'If set to `true`, the agent will collect transaction events and send them to New Relic.'
    },
    max_samples_stored: {
      type: 'integer',
      default: 10000,
      description: 'The agent will collect all events up to this number per minute. If there are more than that, a statistical sampling will be collected.'
    }
  },
  additionalProperties: true
}
