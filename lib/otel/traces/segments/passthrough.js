/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const { SpanKind } = require('@opentelemetry/api')
const createInternalSegment = require('./internal.js')

const SPAN_KINDS = {
  [SpanKind.INTERNAL]: 'internal',
  [SpanKind.SERVER]: 'server',
  [SpanKind.CLIENT]: 'client',
  [SpanKind.PRODUCER]: 'producer',
  [SpanKind.CONSUMER]: 'consumer'
}

/**
 * Passes an OTel span through as-is: like `internal`, the segment is named from
 * the OTel span and uses the generic recorder (no External/Datastore metrics),
 * but the original OTel span kind is kept on the resulting span event.
 *
 * @param {Agent} agent the agent instance
 * @param {object} otelSpan the OTel span being synthesized
 * @param {object} rule the matched transformation rule
 * @returns {object} the synthesized segment, its transaction, and the rule
 */
module.exports = function createPassthroughSegment(agent, otelSpan, rule) {
  const result = createInternalSegment(agent, otelSpan, rule)
  const spanKind = SPAN_KINDS[otelSpan?.kind]
  if (result.segment && spanKind) {
    result.segment.spanKind = spanKind
  }
  return result
}
