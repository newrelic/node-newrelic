/*
 * Copyright 2025 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

const Subscriber = require('../base')
const genericRecorder = require('#agentlib/metrics/recorders/generic.js')
const {
  getClusterAttributes,
  getConsumeDestinationName,
  getParametersFromMessage,
  isClusterMetricsEnabled,
  recordClusterMetric,
  EXCHANGE_PREFIX
} = require('./utils')

class GetMessageSubscriber extends Subscriber {
  constructor({ agent, logger, channelName = 'nr_get' }) {
    super({ agent, logger, packageName: 'amqplib', channelName })
    this.events = ['asyncEnd']
  }

  handler(data, ctx) {
    const queue = this.extractQueue(data.arguments)
    const name = `${EXCHANGE_PREFIX}/Consume/${queue}`
    return this.createSegment({
      name,
      ctx,
      recorder: genericRecorder
    })
  }

  asyncEnd(data) {
    const ctx = this.agent.tracer.getContext()
    const segment = ctx?.segment
    const { result: message } = data
    if (!(message?.fields || message?.properties) || !segment) {
      this.logger.trace('No message from consume, not capturing segment parameters')
      super.asyncEnd(data)
      return
    }

    const params = getParametersFromMessage.call(this, { message, channel: data?.self })
    for (const [key, value] of Object.entries(params)) {
      segment.addAttribute(key, value)
    }
    this.addClusterData({ segment, message, queue: data.arguments?.[0], channel: data.self })

    super.asyncEnd(data)
  }

  /**
   * Adds `message.queueName` and, when
   * `rabbitmq.cluster_metrics.enabled`, the cluster relationship attributes
   * and metric for a retrieved message.
   *
   * @param {object} params Function parameters.
   * @param {object} params.segment The consume segment.
   * @param {object} params.message The retrieved message.
   * @param {string} params.queue The queue name passed to `get`.
   * @param {object} params.channel The amqplib channel.
   */
  addClusterData({ segment, message, queue, channel }) {
    const hasQueueName = this.config.high_security === false
    if (hasQueueName) {
      segment.addAttribute('message.queueName', queue)
    }

    if (!isClusterMetricsEnabled(this.config)) {
      return
    }

    // Cluster and vhost must not be on a consume span without `message.queueName`.
    if (hasQueueName) {
      for (const [key, value] of Object.entries(getClusterAttributes(channel))) {
        segment.addAttribute(key, value)
      }
    }
    segment.addAttribute(
      'messaging.destination.name',
      getConsumeDestinationName({
        exchange: message.fields?.exchange,
        routingKey: message.fields?.routingKey,
        queue
      })
    )
    recordClusterMetric({ agent: this.agent, channel, kind: 'Consume/Queue', name: queue })
  }

  extractQueue(args) {
    const [queue] = args
    return `Named/${queue}`
  }
}

module.exports = GetMessageSubscriber
