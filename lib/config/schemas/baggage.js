/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const description = require('../description.js')

const baggageDesc = description`
  Governs how the agent processes the W3C baggage header.
`
const propagateDesc = description`
  Settings that dictate how the agent propagates the W3C baggage header.
`
const propEnabledDesc = description`
  When set to "true" incoming requests that have any attached baggage headers
  will see the value of those headers forwarded along to any outgoing requests.
  Baggage headers are propagated without inspection or alteration.
  When set to "false" the agent will ignore any baggage headers. This setting
  is not affected by High Security Mode, and is not available for server-side
  configuration.
`

module.exports = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'baggage.js',
  type: 'object',
  description: baggageDesc,
  properties: {
    propagation: {
      type: 'object',
      description: propagateDesc,
      properties: {
        enabled: {
          type: 'boolean',
          default: true,
          description: propEnabledDesc
        },
      }
    }
  },
  additionalProperties: true,
}
