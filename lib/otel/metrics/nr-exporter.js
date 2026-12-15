/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const {
  OTLPMetricExporterBase
} = require('@opentelemetry/exporter-metrics-otlp-http')
const {
  convertLegacyHttpOptions,
  createOtlpHttpExportDelegate
} = require('@opentelemetry/otlp-exporter-base/node-http')
const {
  MetricsExporterMetricsHelper
} = require('@opentelemetry/otlp-transformer')
const defaultLogger = require('#agentlib/logger.js').child({
  component: 'nr-otlp-metric-exporter'
})
const NRProxyingDelegate = require('./nr-proxying-delegate.js')
const NRProxyingSerializer = require('./nr-proxying-serializer.js')

/**
 * Provides the functionality of upstream's `OTLPMetricExporter`, but wraps
 * the internal objects so that we can write audit logs.
 */
class NROTLPMetricExporter extends OTLPMetricExporterBase {
  /**
   * @param {object} config Standard OTEL exporter configuration object. You
   * have to dig through the OTEL source code to figure out what all it
   * supports.
   * @param {object} deps Local dependency injections.
   * @param {object} deps.agent Current agent instance.
   * @param {AgentLogger} deps.logger Agent logger instance.
   */
  constructor(config = {}, { agent, logger = defaultLogger } = {}) {
    const convertedOptions = convertLegacyHttpOptions(
      config,
      'METRICS',
      'v1/metrics',
      { 'Content-Type': 'application/x-protobuf' }
    )

    // Retries are supported, but they are configured by upstream rather than
    // by us. `createOtlpHttpExportDelegate` wraps the HTTP transport it
    // creates with `createRetryingTransport` (see `retrying-transport` in
    // `@opentelemetry/otlp-exporter-base`). Sends that fail with a retryable
    // result (HTTP 429/502/503/504, a request timeout, or certain network
    // errors such as `ECONNRESET`) are retried with exponential backoff,
    // honoring any `Retry-After` header. All attempts share one deadline:
    // the `timeoutMillis` option, which defaults to 10 seconds. Our proxying
    // delegate wraps the retrying delegate, so it only sees the final result
    // of an export, never the individual attempts.
    const delegate = createOtlpHttpExportDelegate(
      convertedOptions,
      new NRProxyingSerializer({ destinationUrl: config.url, logger }),
      'otlp_http_metric_exporter',
      MetricsExporterMetricsHelper
    )
    const proxyingDelegate = new NRProxyingDelegate(delegate, { agent, logger })

    super(proxyingDelegate, config)
  }
}

module.exports = NROTLPMetricExporter
