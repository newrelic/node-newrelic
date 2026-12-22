/*
 * Copyright 2025 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'
const { amqpConnection } = require('#agentlib/symbols.js')

const TEMP_RE = /^amq\./
const RMQ_PREFIX = 'MessageBroker/RabbitMQ'
const EXCHANGE_PREFIX = `${RMQ_PREFIX}/Exchange`
const QUEUE_PREFIX = `${RMQ_PREFIX}/Queue`

function getParametersFromMessage({ message, channel }) {
  const params = {}
  getParameters.call(this, { channel, fields: message.fields, params })
  getParameters.call(this, { channel, fields: message.properties, params })
  return params
}

function getParameters({ fields = {}, channel = {}, params }) {
  if (this.config.message_tracer.segment_parameters.enabled === false) {
    this.logger.trace('Not capturing segment parameters, `message_tracer.segments_parameters.enabled` is false')
    return
  }

  const { host, port } = channel?.connection?.[amqpConnection]

  if (fields.routingKey) {
    params.routing_key = fields.routingKey
  }
  if (fields.correlationId) {
    params.correlation_id = fields.correlationId
  }
  if (fields.replyTo) {
    params.reply_to = fields.replyTo
  }
  if (host) {
    params.host = host
  }

  if (port) {
    params.port = port
  }
}

const AMQ_PREFIX_RE = /^amq\./
const DEFAULT_DESTINATION = 'amq.default'

/**
 * Determines if the RabbitMQ cluster relationship metrics and attributes are enabled.
 *
 * @param {object} config The agent configuration.
 * @returns {boolean} True when `rabbitmq.cluster_metrics.enabled` is true.
 */
function isClusterMetricsEnabled(config) {
  return config.rabbitmq.cluster_metrics.enabled === true
}

/**
 * Parses the vhost from the arguments passed to `amqplib.connect` the same way
 * amqplib's `openFrames` does. The vhost defaults to `/`.
 *
 * @param {Array} args The arguments passed to `amqplib.connect`.
 * @returns {string} The vhost the connection will open.
 */
function parseVhost(args = []) {
  const [connArgs] = args
  let vhost = null
  if (typeof connArgs === 'string') {
    try {
      const { pathname } = new URL(connArgs)
      vhost = pathname ? pathname.slice(1) : null
    } catch {
      vhost = null
    }
  } else if (connArgs?.vhost) {
    return connArgs.vhost
  }

  if (!vhost) {
    return '/'
  }

  try {
    return decodeURIComponent(vhost)
  } catch {
    return vhost
  }
}

/**
 * Retrieves the cluster name and vhost stored on a channel's connection.
 *
 * @param {object} channel An amqplib channel.
 * @returns {object|null} `{ cluster, vhost }` or `null` when either is missing or empty.
 */
function getClusterInfo(channel) {
  const { cluster, vhost } = channel?.connection?.[amqpConnection] ?? {}
  if (!isNonEmptyString(cluster) || !isNonEmptyString(vhost)) {
    return null
  }
  return { cluster, vhost }
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

/**
 * A metric path segment is valid when it is a non-empty string without a `/`.
 *
 * @param {*} value The segment to check.
 * @returns {boolean} True when valid.
 */
function isValidSegment(value) {
  return isNonEmptyString(value) && !value.includes('/')
}

/**
 * Records one of the cluster relationship count metrics. Raw values are used, and
 * nothing is recorded when the connection has no cluster name or vhost, a
 * segment is empty or contains `/`, or a queue name starts with `amq.`.
 *
 * @param {object} params Function parameters.
 * @param {object} params.agent The agent instance.
 * @param {object} params.channel The amqplib channel the operation ran on.
 * @param {string} params.kind One of `Produce/Exchange`, `Produce/Queue` or `Consume/Queue`.
 * @param {string} params.name The raw exchange, routing key, or queue name.
 */
function recordClusterMetric({ agent, channel, kind, name }) {
  const info = getClusterInfo(channel)
  if (!info || !isValidSegment(info.cluster) || !isValidSegment(name)) {
    return
  }
  if (!kind.endsWith('Exchange') && AMQ_PREFIX_RE.test(name)) {
    return
  }
  agent.metrics
    .getOrCreateMetric(
      `${RMQ_PREFIX}/Cluster/${info.cluster}/VHost/${info.vhost}/${kind}/${name}`
    )
    .incrementCallCount()
}

/**
 * Builds the cluster and vhost span attributes for a channel.
 *
 * @param {object} channel An amqplib channel.
 * @returns {object} The attributes, empty when the connection has no cluster info.
 */
function getClusterAttributes(channel) {
  const info = getClusterInfo(channel)
  if (!info) {
    return {}
  }
  return { 'rabbitmq.cluster.name': info.cluster, 'rabbitmq.vhost.name': info.vhost }
}

/**
 * Builds `messaging.destination.name` for a produce span.
 *
 * @param {object} params Function parameters.
 * @param {string} [params.exchange] The exchange name.
 * @param {string} [params.routingKey] The routing key.
 * @returns {string} `{exchange}:{routing_key}`, the single non-empty value, or `amq.default`.
 */
function getProduceDestinationName({ exchange, routingKey }) {
  const parts = [exchange, routingKey].filter(isNonEmptyString)
  return parts.length ? parts.join(':') : DEFAULT_DESTINATION
}

/**
 * Builds `messaging.destination.name` for a consume (`get`) span.
 *
 * @param {object} params Function parameters.
 * @param {string} [params.exchange] The exchange name.
 * @param {string} [params.routingKey] The routing key.
 * @param {string} [params.queue] The queue name.
 * @returns {string} `{exchange}:{routing_key}:{queue}` without empty values and
 * without the routing key when it equals the queue.
 */
function getConsumeDestinationName({ exchange, routingKey, queue }) {
  const rk = routingKey === queue ? undefined : routingKey
  return [exchange, rk, queue].filter(isNonEmptyString).join(':')
}

module.exports = {
  getClusterAttributes,
  getConsumeDestinationName,
  getParameters,
  getProduceDestinationName,
  isClusterMetricsEnabled,
  parseVhost,
  recordClusterMetric,
  getParametersFromMessage,
  EXCHANGE_PREFIX,
  QUEUE_PREFIX,
  TEMP_RE
}
