/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const AzureHandler = require('#agentlib/subscribers/azure-functions/azure-handler-base.js')
const Transaction = require('#agentlib/transaction/index.js')
const { TYPES } = Transaction
const { Transform } = require('node:stream')
const recordWeb = require('#agentlib/metrics/recorders/http.js')

/**
 * Converts the request headers into a plain object keyed by header name.
 * Azure Functions v4 exposes request headers as a WHATWG `Headers` instance,
 * which cannot be read via property access. The entries of a `Headers`
 * instance have lowercase names, and any repeated fields have already been
 * combined into a single comma separated value. Plain object headers are
 * returned as-is.
 *
 * @param {Headers|object} headers The request headers.
 * @returns {object} The headers as a plain object.
 */
function normalizeHeaders(headers) {
  if (typeof headers?.entries === 'function' && typeof headers?.get === 'function') {
    return Object.fromEntries(headers.entries())
  }
  return headers
}

/**
 * Builds the distinct headers map used for baggage propagation.
 *
 * @param {object} headers Normalized request headers.
 * @returns {object} An object with a `baggage` array when the request has
 * baggage, otherwise an empty object.
 */
function distinctHeaders(headers) {
  const result = Object.create(null)
  const baggage = headers?.baggage

  if (baggage != null) {
    result.baggage = Array.isArray(baggage) ? baggage : [baggage]
  }
  return result
}

module.exports = class HttpHandler extends AzureHandler {
  constructor({ subscriber }) {
    super(subscriber)
    this.type = TYPES.WEB
  }

  #initializeWeb(transaction, request) {
    const absoluteUrl = request.url
    const url = new URL(absoluteUrl)
    const transport = url.protocol === 'https:' ? 'HTTPS' : 'HTTP'
    const port = url.port || (transport === 'HTTPS' ? 443 : 80)
    const headers = normalizeHeaders(request.headers)
    transaction.initializeWeb({
      absoluteUrl,
      method: request.method,
      port,
      headers,
      distinctHeaders: distinctHeaders(headers),
      transport
    })
  }

  runHandlerInContext({ originalHandler, ctx, thisArg, handlerArgs }) {
    const { transaction } = ctx
    const [request] = handlerArgs
    const self = this
    function inContext() {
      self.#initializeWeb(transaction, request)
      return originalHandler.apply(this, arguments)
    }

    return this.agent.tracer.runInContext({ handler: inContext, context: ctx, thisArg, args: handlerArgs })
  }

  finalizeTransaction({ result, transaction }) {
    transaction.finalizeWeb({ statusCode: result?.status, headers: result?.headers, end: false })
    if (result?.body instanceof Transform) {
      result.body.on('close', () => transaction.end())
    } else {
      transaction.end()
    }
    return result
  }

  createSegment({ handlerArgs, ctx }) {
    const [request] = handlerArgs
    return this.subscriber.createSegment({
      name: request.url,
      recorder: recordWeb,
      ctx
    })
  }
}
