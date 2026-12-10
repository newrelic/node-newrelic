/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const { ROOT_CONTEXT, SpanKind } = require('@opentelemetry/api')

const defaultAttributes = {
  'gen_ai.operation.name': 'chat',
  'gen_ai.provider.name': 'openai',
  'gen_ai.request.model': 'gpt-5.6-luna',
  'server.address': 'api.openai.com',
  'server.port': 443
}

/**
 * Creates a GenAI client span shaped like the spans emitted by OTel GenAI
 * instrumentations, e.g. `@opentelemetry/instrumentation-openai`. The
 * attributes are passed at span creation so they are present when the span
 * processor synthesizes the segment in `onStart`.
 *
 * @param {object} params The function parameters.
 * @param {object} params.tracer The tracer used to start the span.
 * @param {string} [params.name] The name of the span.
 * @param {object} [params.attributes] The attributes to set on the span.
 * @returns {object} The started GenAI client span.
 */
function createGenAiClientSpan({ tracer, name = 'chat gpt-5.6-luna', attributes = defaultAttributes }) {
  return tracer.startSpan(name, { kind: SpanKind.CLIENT, attributes }, ROOT_CONTEXT)
}

module.exports = {
  createGenAiClientSpan
}
