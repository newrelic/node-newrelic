/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const otel = require('@opentelemetry/api')
const helper = require('#testlib/agent_helper.js')

// The OTEL bridge builds outbound `traceparent` headers from the active
// FakeSpan's span context. The sampled flag in that header must agree with the
// transaction's sampling decision, and with the `tracestate` header.
const cases = [
  { sampler: 'always_on', sampled: true, flags: '01', tracestateSampled: '1' },
  { sampler: 'always_off', sampled: false, flags: '00', tracestateSampled: '0' }
]

for (const { sampler, sampled, flags, tracestateSampled } of cases) {
  test(`outbound traceparent flags reflect sampling decision (${sampler})`, (t, end) => {
    const agent = helper.instrumentMockedAgent({
      distributed_tracing: { enabled: true, sampler: { root: sampler } },
      opentelemetry: { enabled: true, traces: { enabled: true } }
    })
    t.after(() => helper.unloadAgent(agent))
    agent.config.trusted_account_key = '1'
    agent.config.account_id = '1'
    agent.config.primary_application_id = '2'

    helper.runInTransaction(agent, (tx) => {
      // Reading the span context before anything else forces the decision, so
      // the flag is already correct before any header is injected.
      assert.equal(tx.sampled, null, 'no decision yet')
      assert.equal(otel.trace.getActiveSpan().spanContext().traceFlags, sampled ? 1 : 0)
      assert.equal(tx.sampled, sampled, 'reading the span context made the decision')

      const headers = {}
      otel.propagation.inject(otel.context.active(), headers)

      assert.equal(tx.sampled, sampled)
      const [, traceId, spanId, outFlags] = headers.traceparent.split('-')
      assert.equal(outFlags, flags)
      assert.equal(traceId, tx.traceId)
      assert.equal(spanId, otel.trace.getActiveSpan().spanContext().spanId)
      // tracestate sampled field is the 7th hyphen-delimited value.
      assert.equal(headers.tracestate.split('=')[1].split('-')[6], tracestateSampled)

      // After the decision is made the span context agrees as well.
      assert.equal(otel.trace.getActiveSpan().spanContext().traceFlags, sampled ? 1 : 0)
      end()
    })
  })
}

// An OTEL-created root span (rather than the agent's own FakeSpan) is always
// created with SAMPLED trace flags, so the header must still follow the
// transaction's decision.
for (const { sampler, sampled, flags } of cases) {
  test(`outbound traceparent flags follow the transaction for an OTEL root span (${sampler})`, (t, end) => {
    const agent = helper.instrumentMockedAgent({
      distributed_tracing: { enabled: true, sampler: { root: sampler } },
      opentelemetry: { enabled: true, traces: { enabled: true } }
    })
    t.after(() => helper.unloadAgent(agent))
    agent.config.trusted_account_key = '1'
    agent.config.account_id = '1'
    agent.config.primary_application_id = '2'

    const tracer = otel.trace.getTracer('test')
    // Server spans start a transaction, so no pre-existing one is needed.
    tracer.startActiveSpan('root', { kind: otel.SpanKind.SERVER }, (span) => {
      assert.equal(span.constructor.name, 'NrSpan')
      assert.equal(span.spanContext().traceFlags, 1, 'span itself is created as sampled')

      const headers = {}
      otel.propagation.inject(otel.context.active(), headers)
      const tx = agent.getTransaction()
      assert.equal(tx.sampled, sampled)
      const [, traceId, spanId, outFlags] = headers.traceparent.split('-')
      assert.equal(traceId, span.spanContext().traceId)
      assert.equal(spanId, span.spanContext().spanId)
      assert.equal(outFlags, flags)
      span.end()
      end()
    })
  })
}
