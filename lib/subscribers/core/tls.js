/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const BaseCoreSubscriber = require('./base')
const TlsInventory = require('./tls-inventory')
const { wrapMethod } = require('../wrap-method')

/**
 * Inventories the TLS connections the application opens. `tls.connect` is the
 * one call `https`, `http2` and the bundled `undici` all make to open a
 * client TLS socket, so wrapping it covers them without touching each client.
 *
 * It publishes no tracing channels and creates no segments. It stays off, and
 * wraps nothing, unless `tls_instrumentation.enabled` is true.
 */
class TlsSubscriber extends BaseCoreSubscriber {
  #inventory = null

  constructor({ agent, logger }) {
    super({ agent, logger, packageName: 'tls' })
  }

  /**
   * Built on first use, so a disabled subscriber allocates nothing.
   *
   * @returns {TlsInventory} The inventory this subscriber feeds.
   */
  get inventory() {
    this.#inventory ??= new TlsInventory({ agent: this.agent, logger: this.logger })
    return this.#inventory
  }

  get enabled() {
    return super.enabled && this.config.tls_instrumentation?.enabled === true
  }

  instrument(tls) {
    const inventory = this.inventory
    wrapMethod({
      module: tls,
      methodName: 'connect',
      logger: this.logger,
      wrapper: function wrapConnect(original) {
        return function wrappedConnect(...args) {
          const socket = original.apply(this, args)
          inventory.watch(socket, args)
          return socket
        }
      }
    })
  }

  disable() {
    super.disable()
    this.#inventory?.stop()
  }
}

module.exports = TlsSubscriber
