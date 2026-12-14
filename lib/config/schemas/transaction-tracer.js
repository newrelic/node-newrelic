/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const description = require('../description.js')

const explainDescription = description`
Sets the minimum duration, in milliseconds, that a query must take to be 
considered slow. Slow queries have a backtrace attached to their segment and, 
when \`slow_sql.enabled\` is \`true\`, are collected as slow query samples. SQL is 
recorded on every query segment regardless of this threshold. This setting has 
no effect when \`record_sql\` is \`off\`. Despite its name, the agent does not run 
explain plans.
`

const recordSqlDescription = description`
Controls whether SQL is recorded for datastore queries, and in what form. When
set to \`raw\`, the query text is recorded as is. When set
to \`obfuscated\`, literal values are replaced with \`?\` before the query is
recorded. The SQL is attached to every query segment, so it appears in
transaction traces and span events. Queries that run for at least
as long as the \`explain_threshold\` also get a backtrace and, when the
setting \`slow_sql.enabled\` is \`true\`, a slow query sample. When set
to \`off\`, no SQL, backtraces, or slow query samples are recorded. When
the setting \`high_security\` is \`true\`, this is forced to \`obfuscated\`.
`

const thresholdDescription = description`
Sets the duration, in seconds, at which a transaction is considered slow and
becomes eligible for a transaction trace. When set to \`apdex_f\`, the
threshold is four times \`apdex_t\`. With a server-side \`apdex_t\` of
500 milliseconds, the threshold is 2 seconds. Any value that is not
a number is treated as \`apdex_f\`.
`

const topnDescription = description`
Sets the maximum number of distinct transaction names the agent tracks when
selecting slow transaction traces. Raising it spreads traces across more of
your transactions, and lowering it concentrates them on fewer. Each harvest
cycle, the agent sends at most one slow transaction trace (synthetics traces
are collected separately), which is the slowest transaction that
exceeds \`transaction_threshold\` and meets these rules:
- A transaction whose name is already tracked is only traced when it is slower
than the slowest trace previously collected for that name.
- Once \`top_n\` names are tracked, transactions with other names are not traced.

The agent skips these rules for the first five traces after startup. If no trace
is collected for five consecutive harvest cycles, the agent clears its tracked
names and starts over. A value of 0 is treated as 1.
`

module.exports = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'transaction-tracer.js',
  type: 'object',
  description: 'Settings for collecting slow transaction traces. The `record_sql` and `explain_threshold` settings also control SQL recording and slow query samples for datastore queries.',
  properties: {
    attributes: {
      type: 'object',
      description: 'Settings for filtering which attributes are included in transaction traces. These rules apply in addition to the global `attributes` settings.',
      properties: {
        enabled: {
          type: 'boolean',
          default: true,
          description: 'If set to `true`, the agent will include attributes in transaction traces.'
        },
        exclude: {
          type: 'array',
          items: {
            type: 'string'
          },
          default: [],
          description: 'A list containing prefixes of attributes to exclude from transaction traces. You may supply * as a wildcard at the end of a prefix.'
        },
        include: {
          type: 'array',
          items: {
            type: 'string'
          },
          default: [],
          description: 'A list containing prefixes of attributes to include in transaction traces. You may supply * as a wildcard at the end of a prefix.'
        }
      },
      additionalProperties: true
    },
    enabled: {
      'x-newrelic-env-var': 'NEW_RELIC_TRACER_ENABLED',
      type: 'boolean',
      default: true,
      description: 'If set to `true`, the agent will collect slow transaction traces and send them to New Relic. When set to `false`, transactions are still instrumented, because metrics, events, and spans depend on them; only trace collection stops. To stop instrumentation entirely, disable the agent.'
    },
    explain_threshold: {
      'x-newrelic-env-var': 'NEW_RELIC_EXPLAIN_THRESHOLD',
      type: 'integer',
      default: 500,
      description: explainDescription
    },
    record_sql: {
      'x-newrelic-env-var': 'NEW_RELIC_RECORD_SQL',
      'x-newrelic-coerce': 'allowList',
      type: 'string',
      enum: [
        'off',
        'obfuscated',
        'raw'
      ],
      default: 'obfuscated',
      description: recordSqlDescription
    },
    top_n: {
      'x-newrelic-env-var': 'NEW_RELIC_TRACER_TOP_N',
      type: 'integer',
      default: 20,
      description: topnDescription
    },
    transaction_threshold: {
      'x-newrelic-env-var': 'NEW_RELIC_TRACER_THRESHOLD',
      'x-newrelic-coerce': 'numericOrString',
      type: [
        'number',
        'string'
      ],
      default: 'apdex_f',
      description: thresholdDescription
    }
  },
  additionalProperties: true
}
