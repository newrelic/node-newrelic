/*
 * Copyright 2025 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const Traceparent = require('#agentlib/w3c/traceparent.js')

/**
 * Accepts trace context payload if span has a parent. It will use the
 * span context to extract the traceId, traceFlags and trace state.
 *
 * @param {object} params to function
 * @param {Transaction} params.transaction active transaction
 * @param {object} params.otelSpan active span
 * @param {string} params.transport indicator of type of span(http, kafkajs, rabbitmq, etc)
 */
function propagateTraceContext({ transaction, otelSpan, transport }) {
  const spanContext = otelSpan.spanContext()
  const parentSpanId = otelSpan?.parentSpanId || otelSpan?.parentSpanContext?.spanId

  if (parentSpanId) {
    // The sampled decision must come from the parent: the span's own context is
    // always created as sampled, which would hide an unsampled upstream parent
    // from the remote parent sampler. Fall back to the span's flags when the
    // parent context is unavailable.
    const traceFlags = otelSpan?.parentSpanContext?.traceFlags ?? spanContext.traceFlags
    // prefix traceFlags with 0 as it is stored as a parsed int on spanContext
    const traceparent = new Traceparent({
      traceId: spanContext.traceId,
      parentId: parentSpanId,
      flags: `0${traceFlags}`
    })
    transaction.acceptTraceContextPayload(traceparent.toString(), spanContext?.traceState?.state, transport)
  }
}

module.exports = {
  propagateTraceContext
}
