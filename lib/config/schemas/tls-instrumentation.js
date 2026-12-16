/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const description = require('../description.js')

const enabledDescription = description`
When true, the agent records an inventory of the TLS connections the
application opens: the negotiated protocol version, cipher suite, key exchange
group, and the certificate chain the peer presented. They are reported as
SSLConnectionDetails and SSLPeerCertificate custom events. Nothing is recorded
when high security mode is on or custom events are disabled.
`

module.exports = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'tls-instrumentation.js',
  type: 'object',
  description: 'Settings for the TLS connection inventory.',
  properties: {
    enabled: {
      type: 'boolean',
      default: false,
      description: enabledDescription
    }
  },
  additionalProperties: true
}
