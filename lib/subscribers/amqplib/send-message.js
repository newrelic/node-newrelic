/*
 * Copyright 2025 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

const MessageProducerSubscriber = require('#agentlib/subscribers/message-producer.js')
const {
  DESTINATION_TYPE_EXCHANGE,
  LIB_RABBITMQ
} = require('#agentlib/message-broker-description.js')
const {
  getClusterAttributes,
  getParameters,
  getProduceDestinationName,
  isClusterMetricsEnabled,
  recordClusterMetric,
  TEMP_RE
} = require('./utils')

class ChannelSubscriber extends MessageProducerSubscriber {
  constructor({ agent, logger }) {
    super({
      agent,
      logger,
      packageName: 'amqplib',
      channelName: 'nr_sendMessage',
      system: LIB_RABBITMQ,
      type: DESTINATION_TYPE_EXCHANGE
    })
    this.events = ['end']
  }

  handler(data, ctx) {
    const [fields] = data.arguments

    if (!fields) {
      return ctx
    }

    this.destination = this.getExchange(fields)
    this.parameters = this.getParameters({ fields, channel: data.self })
    this.headers = fields?.headers
    this.recordClusterData({ fields, channel: data.self })
    return super.handler(data, ctx)
  }

  /**
   * Adds, when `rabbitmq.cluster_metrics.enabled`, the cluster relationship
   * attributes and metric for this publish.
   *
   * @param {object} params Function parameters.
   * @param {object} params.fields The publish fields.
   * @param {object} params.channel The amqplib channel.
   */
  recordClusterData({ fields, channel }) {
    if (!isClusterMetricsEnabled(this.config)) {
      return
    }

    const { exchange, routingKey } = fields
    const isDefault = !exchange
    Object.assign(this.parameters, getClusterAttributes(channel))
    if (!isDefault) {
      this.parameters['rabbitmq.exchange.name'] = exchange
    }
    if (routingKey) {
      this.parameters['rabbitmq.destination.routing_key'] = routingKey
    }
    this.parameters['messaging.destination.name'] = getProduceDestinationName({ exchange, routingKey })

    recordClusterMetric({
      agent: this.agent,
      channel,
      kind: isDefault ? 'Produce/Queue' : 'Produce/Exchange',
      name: isDefault ? routingKey : exchange
    })
  }

  getParameters({ fields = {}, channel = {} }) {
    const params = {}
    getParameters.call(this, { fields, channel, params })
    return params
  }

  getExchange(fields = {}) {
    const isDefault = fields.exchange === ''
    let exchange = 'Default'
    if (!isDefault) {
      exchange = TEMP_RE.test(fields.exchange) ? null : fields.exchange
    }
    return exchange
  }
}

module.exports = ChannelSubscriber
