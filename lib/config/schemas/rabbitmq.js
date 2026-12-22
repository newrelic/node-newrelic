/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

module.exports = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'rabbitmq.js',
  type: 'object',
  properties: {
    cluster_metrics: {
      type: 'object',
      properties: {
        enabled: {
          type: 'boolean',
          default: false,
          description: 'Enables capture of the `MessageBroker/RabbitMQ/Cluster/{cluster}/VHost/{vhost}/{Produce|Consume}/{Exchange|Queue}/{name}` metrics and the `rabbitmq.*` span attributes used to link services to RabbitMQ exchanges and queues. Disabled by default.'
        }
      },
      additionalProperties: true
    }
  },
  additionalProperties: true,
  description: 'Stanza for customizing behavior for RabbitMQ instrumentation'
}
