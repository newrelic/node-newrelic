/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const { SpanKind } = require('@opentelemetry/api')
const { SPAN_KIND } = require('#agentlib/spans/helpers.js')
const createInternalSegment = require('./internal.js')

/**
 * Passes an OTel span through as-is: like `internal`, the segment is named from
 * the OTel span and uses the generic recorder (no External/Datastore metrics),
 * but the original OTel span kind is kept on the resulting span event.
 *
 * @param {Agent} agent The agent instance.
 * @param {object} otelSpan The OTel span being synthesized.
 * @param {object} rule The matched transformation rule.
 * @returns {object} The synthesized segment, its transaction, and the rule.
 */
module.exports = function createPassthroughSegment(agent, otelSpan, rule) {
  const result = createInternalSegment(agent, otelSpan, rule)
  // `SpanKind` is a numeric enum with a reverse mapping, e.g. `SpanKind[2]`
  // is `'CLIENT'`, which keys into the agent's `SPAN_KIND` values.
  const spanKind = SPAN_KIND[SpanKind[otelSpan?.kind]]
  if (result.segment && spanKind) {
    result.segment.spanKind = spanKind
  }
  return result
}
