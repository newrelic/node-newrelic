/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const description = require('../description.js')

const obfuscationDescription = description`
Settings for obfuscating URL paths. When enabled, the agent applies the configured
regular expression to the paths of incoming and outgoing HTTP requests before they
are recorded on transactions, transaction traces, error events, external segments,
and spans.
`

module.exports = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'url-obfuscation.js',
  type: 'object',
  description: obfuscationDescription,
  properties: {
    enabled: {
      type: 'boolean',
      default: false,
      description: 'Toggles whether to obfuscate URL paths.'
    },
    regex: {
      type: 'object',
      description: 'The regular expression, flags, and replacement value used to obfuscate URL paths.',
      properties: {
        flags: {
          type: 'string',
          default: '',
          description: 'A string containing RegEx flags to use when matching URL paths. Without the `g` flag, only the first match in a path is replaced.'
        },
        pattern: {
          'x-newrelic-coerce': 'regex',
          type: 'string',
          default: null,
          description: 'A regular expression to match against URL paths. If the pattern is invalid, a warning is logged and paths are left unobfuscated.'
        },
        replacement: {
          type: 'string',
          default: '',
          description: 'The value that replaces each match in a URL path. It can contain references to capture groups in the pattern (e.g. `$1`).'
        }
      },
      additionalProperties: true
    }
  },
  additionalProperties: true
}
