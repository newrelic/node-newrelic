/*
 * Copyright 2021 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// These tests construct configuration objects that will default to
// writing a log file into the current working directory. This is not
// necessary for the tests, so we disable them.
process.env.NEW_RELIC_LOG_ENABLED = 'false'

const { describe, test } = require('node:test')
const assert = require('node:assert')
const Config = require('#agentlib/config/index.js')

describe('when receiving server-side configuration', () => {
  // Unfortunately, the Config currently relies on initialize to
  // instantiate the logger in the module which is later leveraged
  // by methods on the instantiated Config instance.
  Config.initialize({})

  test.beforeEach((ctx) => {
    const config = new Config()
    ctx.nr = { config }
  })

  test('should set the agent run ID', (t) => {
    const { config } = t.nr
    config.onConnect({ agent_run_id: 1234 })
    assert.equal(config.run_id, 1234)
  })

  test('should set the account ID', (t) => {
    const { config } = t.nr
    config.onConnect({ account_id: 76543 })
    assert.equal(config.account_id, 76543)
  })

  test('should set the entity GUID', (t) => {
    const { config } = t.nr
    config.onConnect({ entity_guid: 1729 })
    assert.equal(config.entity_guid, 1729)
  })

  test('should set the application ID', (t) => {
    const { config } = t.nr
    config.onConnect({ application_id: 76543 })
    assert.equal(config.application_id, 76543)
  })

  test('should always respect collect_traces', (t) => {
    const { config } = t.nr
    assert.equal(config.collect_traces, true)

    config.onConnect({ collect_traces: false })
    assert.equal(config.collect_traces, false)
  })

  test('should disable the transaction tracer when told to', (t) => {
    const { config } = t.nr
    assert.equal(config.transaction_tracer.enabled, true)

    config.onConnect({ 'transaction_tracer.enabled': false })
    assert.equal(config.transaction_tracer.enabled, false)
  })

  test('should always respect collect_errors', (t) => {
    const { config } = t.nr
    assert.equal(config.collect_errors, true)

    config.onConnect({ collect_errors: false })
    assert.equal(config.collect_errors, false)
  })

  test('should always respect collect_span_events', (t) => {
    const { config } = t.nr
    assert.equal(config.collect_span_events, true)
    assert.equal(config.span_events.enabled, true)

    config.onConnect({ collect_span_events: false })
    assert.equal(config.span_events.enabled, false)
  })

  test('should disable the error tracer when told to', (t) => {
    const { config } = t.nr
    assert.equal(config.error_collector.enabled, true)

    config.onConnect({ 'error_collector.enabled': false })
    assert.equal(config.error_collector.enabled, false)
  })

  test('should set apdex_t', (t) => {
    t.plan(2)
    const { config } = t.nr
    assert.equal(config.apdex_t, 0.1)

    config.once('apdex_t', (value) => {
      t.assert.equal(value, 0.05)
      t.assert.equal(config.apdex_t, 0.05)
    })

    config.onConnect({ apdex_t: 0.05 })
  })

  test('should map transaction_tracer.transaction_threshold', (t) => {
    const { config } = t.nr
    assert.equal(config.transaction_tracer.transaction_threshold, 'apdex_f')

    config.onConnect({ 'transaction_tracer.transaction_threshold': 0.75 })
    assert.equal(config.transaction_tracer.transaction_threshold, 0.75)
  })

  test('should map URL rules to the URL normalizer', (t) => {
    t.plan(1)
    const { config } = t.nr
    config.once('url_rules', function (rules) {
      t.assert.deepEqual(rules, [{ name: 'sample_rule' }])
    })

    config.onConnect({ url_rules: [{ name: 'sample_rule' }] })
  })

  test('should map metric naming rules to the metric name normalizer', (t) => {
    t.plan(1)
    const { config } = t.nr
    config.once('metric_name_rules', function (rules) {
      t.assert.deepEqual(rules, [{ name: 'sample_rule' }])
    })

    config.onConnect({ metric_name_rules: [{ name: 'sample_rule' }] })
  })

  test('should map txn naming rules to the txn name normalizer', (t) => {
    t.plan(1)
    const { config } = t.nr
    config.once('transaction_name_rules', function (rules) {
      t.assert.deepEqual(rules, [{ name: 'sample_rule' }])
    })

    config.onConnect({ transaction_name_rules: [{ name: 'sample_rule' }] })
  })

  test('should log the product level', (t) => {
    const { config } = t.nr
    assert.equal(config.product_level, 0)
    config.onConnect({ product_level: 30 })

    assert.equal(config.product_level, 30)
  })

  test('should reject high_security', (t) => {
    const { config } = t.nr
    config.onConnect({ high_security: true })
    assert.equal(config.high_security, false)
  })

  test('should load named transaction apdexes', (t) => {
    const { config } = t.nr
    const apdexes = { 'WebTransaction/Custom/UrlGenerator/en/betting/Football': 7.0 }
    assert.deepEqual(config.web_transactions_apdex, {})

    config.onConnect({ web_transactions_apdex: apdexes })
    assert.deepEqual(config.web_transactions_apdex, apdexes)
  })

  test('should not configure record_sql', (t) => {
    const { config } = t.nr
    assert.equal(config.transaction_tracer.record_sql, 'obfuscated')

    config.onConnect({ 'transaction_tracer.record_sql': 'raw' })
    assert.equal(config.transaction_tracer.record_sql, 'obfuscated')
  })

  test('should not configure explain_threshold', (t) => {
    const { config } = t.nr
    assert.equal(config.transaction_tracer.explain_threshold, 500)
    config.onConnect({ 'transaction_tracer.explain_threshold': 100 })
    assert.equal(config.transaction_tracer.explain_threshold, 500)
  })

  test('should not configure slow_sql.enabled', (t) => {
    const { config } = t.nr
    assert.equal(config.slow_sql.enabled, false)

    config.onConnect({ 'transaction_tracer.enabled': true })
    assert.equal(config.slow_sql.enabled, false)
  })

  test('should not configure slow_sql.max_samples', (t) => {
    const { config } = t.nr
    assert.equal(config.slow_sql.max_samples, 10)

    config.onConnect({ 'transaction_tracer.max_samples': 5 })
    assert.equal(config.slow_sql.max_samples, 10)
  })

  test('should not blow up when sampling_rate is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ sampling_rate: 0 })
    })
  })

  test('should not blow up when cross_process_id is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ cross_process_id: 'junk' })
    })
  })

  test('should not blow up with cross_application_tracer.enabled', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ 'cross_application_tracer.enabled': true })
    })
  })

  test('should not blow up when encoding_key is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ encoding_key: 'hamsnadwich' })
    })
  })

  test('should not blow up when trusted_account_ids is received', (t) => {
    t.plan(2)
    const { config } = t.nr
    config.once('trusted_account_ids', (value) => {
      t.assert.deepEqual(value, [1, 2, 3], 'should get the initial keys')
    })

    assert.doesNotThrow(() => {
      config.onConnect({ trusted_account_ids: [1, 2, 3] })
    }, 'should allow it once')

    config.once('trusted_account_ids', (value) => {
      t.assert.deepEqual(value, [2, 3, 4], 'should get the modified keys')
    })

    assert.doesNotThrow(() => {
      config.onConnect({ trusted_account_ids: [2, 3, 4] })
    }, 'should allow modification')
  })

  test('should not blow up when trusted_account_key is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ trusted_account_key: 123 })
    })
  })

  test('should not blow up when high_security is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ high_security: true })
    })
  })

  test('should not blow up when ssl is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ ssl: true })
    })
  })

  test('should not disable ssl', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ ssl: false })
    })
    assert.equal(config.ssl, true)
  })

  test('should not blow up when transaction_tracer.record_sql is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ 'transaction_tracer.record_sql': true })
    })
  })

  test('should not blow up when slow_sql.enabled is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ 'slow_sql.enabled': true })
    })
  })

  test('should not blow up when rum.load_episodes_file is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ 'rum.load_episodes_file': true })
    })
  })

  test('should not blow up when browser_monitoring.loader is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ 'browser_monitoring.loader': 'none' })
    })
  })

  test('should set browser_monitoring.loader_version when received', (t) => {
    const { config } = t.nr
    config.onConnect({ 'browser_monitoring.loader_version': '1.317.0' })
    assert.equal(config.browser_monitoring.loader_version, '1.317.0')
  })

  test('should not blow up when beacon is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ beacon: 'beacon-0.newrelic.com' })
    })
  })

  test('should not blow up when error beacon is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ error_beacon: null })
    })
  })

  test('should not blow up when js_agent_file is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ js_agent_file: 'jxc4afffef.js' })
    })
  })

  test('should not blow up when js_agent_loader_file is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ js_agent_loader_file: 'nr-js-bootstrap.js' })
    })
  })

  test('should not blow up when episodes_file is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ episodes_file: 'js-agent.newrelic.com/nr-100.js' })
    })
  })

  test('should not blow up when episodes_url is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ episodes_url: 'https://js-agent.newrelic.com/nr-100.js' })
    })
  })

  test('should not blow up when browser_key is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ browser_key: 'beefchunx' })
    })
  })

  test('should not blow up when collect_analytics_events is received', (t) => {
    const { config } = t.nr
    config.transaction_events.enabled = true
    assert.doesNotThrow(() => {
      config.onConnect({ collect_analytics_events: false })
    })
    assert.equal(config.transaction_events.enabled, false)
  })

  test('should not blow up when collect_custom_events is received', (t) => {
    const { config } = t.nr
    config.custom_insights_events.enabled = true
    assert.doesNotThrow(() => {
      config.onConnect({ collect_custom_events: false })
    })
    assert.equal(config.custom_insights_events.enabled, false)
  })

  test('should not blow up when transaction_events.enabled is received', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ 'transaction_events.enabled': false })
    })
    assert.equal(config.transaction_events.enabled, false)
  })

  test('should override default max_payload_size_in_bytes', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ max_payload_size_in_bytes: 100 })
    })
    assert.equal(config.max_payload_size_in_bytes, 100)
  })

  test('should not accept serverless_mode', (t) => {
    const { config } = t.nr
    assert.doesNotThrow(() => {
      config.onConnect({ 'serverless_mode.enabled': true })
    })
    assert.equal(config.serverless_mode.enabled, false)
  })

  describe('when handling embedded agent_config', () => {
    test('should not blow up when agent_config is passed in', (t) => {
      const { config } = t.nr
      assert.doesNotThrow(() => {
        config.onConnect({ agent_config: {} })
      })
    })

    test('should ignore status codes set on the server', (t) => {
      const { config } = t.nr
      config.onConnect({
        agent_config: {
          'error_collector.ignore_status_codes': [401, 409, 415]
        }
      })
      assert.deepEqual(config.error_collector.ignore_status_codes, [404, 401, 409, 415])
    })

    test('should ignore status codes set on the server as strings', (t) => {
      const { config } = t.nr
      config.onConnect({
        agent_config: {
          'error_collector.ignore_status_codes': ['401', '409', '415']
        }
      })
      assert.deepEqual(config.error_collector.ignore_status_codes, [404, 401, 409, 415])
    })

    test('should ignore status codes set on the server when using a range', (t) => {
      const { config } = t.nr
      config.onConnect({
        agent_config: {
          'error_collector.ignore_status_codes': [401, '420-421', 415, 'abc']
        }
      })
      assert.deepEqual(config.error_collector.ignore_status_codes, [404, 401, 420, 421, 415])
    })

    test(
      'should not error out when ignore status codes are neither numbers nor strings',
      (t) => {
        const { config } = t.nr
        config.onConnect({
          agent_config: {
            'error_collector.ignore_status_codes': [{ non: 'sense' }]
          }
        })
        assert.deepEqual(config.error_collector.ignore_status_codes, [404])
      }
    )

    test('should not add codes that parse to NaN', (t) => {
      const { config } = t.nr
      config.onConnect({
        agent_config: {
          'error_collector.ignore_status_codes': ['abc']
        }
      })
      assert.deepEqual(config.error_collector.ignore_status_codes, [404])
    })

    test('should not ignore status codes from server with invalid range', (t) => {
      const { config } = t.nr
      config.onConnect({
        agent_config: {
          'error_collector.ignore_status_codes': ['421-420']
        }
      })
      assert.deepEqual(config.error_collector.ignore_status_codes, [404])
    })

    test('should not ignore status codes from server if given out of range', (t) => {
      const { config } = t.nr
      config.onConnect({
        agent_config: {
          'error_collector.ignore_status_codes': ['1-1776']
        }
      })
      assert.deepEqual(config.error_collector.ignore_status_codes, [404])
    })

    test('should ignore negative status codes from server', (t) => {
      const { config } = t.nr
      config.onConnect({
        agent_config: {
          'error_collector.ignore_status_codes': [-7]
        }
      })
      assert.deepEqual(config.error_collector.ignore_status_codes, [404, -7])
    })

    test('should set `span_event_harvest_config` from server', (t) => {
      const { config } = t.nr
      const spanEventHarvestConfig = {
        report_period_ms: 1000,
        harvest_limit: 10000
      }
      config.onConnect({
        agent_config: {
          span_event_harvest_config: spanEventHarvestConfig
        }
      })

      assert.deepEqual(config.span_event_harvest_config, spanEventHarvestConfig)
    })

    const ignoreServerConfigFlags = [true, false]
    for (const ignoreServerConfig of ignoreServerConfigFlags) {
      test(
        `should ${
          ignoreServerConfig ? 'not ' : ''
        }update local configuration with server side config values when ignore_server_configuration is set to ${ignoreServerConfig}`,
        (t) => {
          const { config } = t.nr
          assert.equal(config.slow_sql.enabled, false)
          assert.equal(config.transaction_tracer.enabled, true)
          const serverSideConfig = {
            'slow_sql.enabled': true,
            'transaction_tracer.enabled': false
          }
          config.ignore_server_configuration = ignoreServerConfig

          config.onConnect({
            agent_config: serverSideConfig
          })

          // should stay same if `ignore_server_configuration` is true
          if (ignoreServerConfig) {
            assert.equal(config.slow_sql.enabled, false)
            assert.equal(config.transaction_tracer.enabled, true)
            // should use updated value if `ignore_server_configuration` is false
          } else {
            assert.equal(config.slow_sql.enabled, true)
            assert.equal(config.transaction_tracer.enabled, false)
          }
        }
      )
    }
  })

  describe('when event_harvest_config is set', () => {
    test('should emit event_harvest_config when harvest interval is changed', (t) => {
      t.plan(1)
      const { config } = t.nr
      const expectedHarvestConfig = {
        report_period_ms: 5000,
        harvest_limits: {
          analytic_event_data: 833,
          custom_event_data: 833,
          error_event_data: 8
        }
      }

      config.once('event_harvest_config', function (harvestconfig) {
        t.assert.deepEqual(harvestconfig, expectedHarvestConfig)
      })

      config.onConnect({ event_harvest_config: expectedHarvestConfig })
    })

    test('should emit null when an invalid report period is provided', (t) => {
      t.plan(1)
      const { config } = t.nr
      const invalidHarvestConfig = {
        report_period_ms: -1,
        harvest_limits: {
          analytic_event_data: -1,
          custom_event_data: -1,
          error_event_data: -1
        }
      }

      config.once('event_harvest_config', function (harvestconfig) {
        t.assert.deepEqual(harvestconfig, null, 'emitted value should be null')
      })

      config.onConnect({ event_harvest_config: invalidHarvestConfig })
    })

    test('should update event_harvest_config when a sub-value changed', (t) => {
      t.plan(1)
      const { config } = t.nr
      const originalHarvestConfig = {
        report_period_ms: 60000,
        harvest_limits: {
          analytic_event_data: 10000,
          custom_event_data: 10000,
          error_event_data: 100
        }
      }

      config.event_harvest_config = originalHarvestConfig

      const expectedHarvestConfig = {
        report_period_ms: 5000,
        harvest_limits: {
          analytic_event_data: 833,
          custom_event_data: 833,
          error_event_data: 8
        }
      }

      config.once('event_harvest_config', function (harvestconfig) {
        t.assert.deepEqual(harvestconfig, expectedHarvestConfig)
      })

      config.onConnect({ event_harvest_config: expectedHarvestConfig })
    })

    test('should ignore invalid limits on event_harvest_config', (t) => {
      t.plan(1)
      const { config } = t.nr
      const originalHarvestConfig = {
        report_period_ms: 60000,
        harvest_limits: {
          analytic_event_data: 10000,
          custom_event_data: 10000,
          error_event_data: 100
        }
      }

      config.event_harvest_config = originalHarvestConfig

      const invalidHarvestLimits = {
        report_period_ms: 60000,
        harvest_limits: {
          analytic_event_data: -1,
          custom_event_data: -1,
          error_event_data: 200
        }
      }

      const cleanedHarvestLimits = {
        report_period_ms: 60000,
        harvest_limits: {
          error_event_data: 200
        }
      }

      config.once('event_harvest_config', function (harvestconfig) {
        t.assert.deepEqual(harvestconfig, cleanedHarvestLimits, 'should not include invalid limits')
      })

      config.onConnect({ event_harvest_config: invalidHarvestLimits })
    })
  })

  describe('when apdex_t is set', () => {
    test('should emit `apdex_t` when apdex_t changes', (t) => {
      t.plan(1)
      const { config } = t.nr
      config.once('apdex_t', function (apdexT) {
        t.assert.equal(apdexT, 0.75)
      })

      config.onConnect({ apdex_t: 0.75 })
    })

    test('should update its apdex_t only when it has changed', (t) => {
      const { config } = t.nr
      assert.equal(config.apdex_t, 0.1)

      config.once('apdex_t', function () {
        throw new Error('should never get here')
      })

      config.onConnect({ apdex_t: 0.1 })
    })
  })

  describe('ai_monitoring SSC scenarios', () => {
    test('should disable ai monitoring when collect_ai is false', (t) => {
      const { config } = t.nr
      config.ai_monitoring.basic_telemetry.enabled = true
      config.ai_monitoring.record_content.enabled = true
      config.onConnect({ collect_ai: false })
      assert.equal(config.isAiMonitoringEnabled(), false)
      assert.equal(config.shouldRecordAiContent(), false)
      // collect_ai is kept apart from the local setting, so it is never sent
      // back to the collector on the next connect.
      assert.equal(config.ai_monitoring.basic_telemetry.enabled, true)
      assert.equal(config.publicSettings()['ai_monitoring.basic_telemetry.enabled'], true)
    })

    test('should disable default basic telemetry when collect_ai is false', (t) => {
      const { config } = t.nr
      assert.equal(config.isAiMonitoringEnabled(), true)
      config.onConnect({ collect_ai: false })
      assert.equal(config.isAiMonitoringEnabled(), false)
    })

    test('should let collect_ai false override `ai_monitoring.enabled` from the connect response', async (t) => {
      // Both key orders, since collect_ai and agent_config are siblings.
      for (const response of [
        { collect_ai: false, agent_config: { 'ai_monitoring.enabled': true } },
        { agent_config: { 'ai_monitoring.enabled': true }, collect_ai: false }
      ]) {
        await t.test(Object.keys(response).join(' then '), () => {
          const config = new Config()
          config.onConnect(response)
          assert.equal(config.ai_monitoring.enabled, true)
          assert.equal(config.isAiMonitoringEnabled(), false)
        })
      }
    })

    test('should take no action when collect_ai is true', (t) => {
      const { config } = t.nr
      config.ai_monitoring.basic_telemetry.enabled = false
      config.onConnect({ collect_ai: true })
      // collect_ai can only disable, never enable
      assert.equal(config.isAiMonitoringEnabled(), false)
    })

    test('should let `ai_monitoring.enabled` from the connect response disable when collect_ai is true', (t) => {
      const { config } = t.nr
      config.ai_monitoring.basic_telemetry.enabled = true
      config.onConnect({ collect_ai: true, agent_config: { 'ai_monitoring.enabled': false } })
      assert.equal(config.ai_monitoring.enabled, false)
      assert.equal(config.isAiMonitoringEnabled(), false)
    })

    test('should clear a previous collect_ai false when a later connect omits it', (t) => {
      const { config } = t.nr
      config.onConnect({ collect_ai: false })
      assert.equal(config.isAiMonitoringEnabled(), false)
      config.onConnect({ apdex_t: 0.5 })
      assert.equal(config.isAiMonitoringEnabled(), true)
    })

    test('should enable ai monitoring when only ai_monitoring.enabled is sent', (t) => {
      const { config } = t.nr
      config.ai_monitoring.basic_telemetry.enabled = false
      config.onConnect({ agent_config: { 'ai_monitoring.enabled': true } })
      assert.equal(config.ai_monitoring.enabled, true)
      assert.equal(config.isAiMonitoringEnabled(), true)
    })

    test('should not enable ai monitoring via server side config when high security mode is on', (t) => {
      const config = new Config({
        high_security: true,
        ai_monitoring: { basic_telemetry: { enabled: true } }
      })
      // HSM forces ai_monitoring off at construction
      assert.equal(config.ai_monitoring.enabled, false)
      config.onConnect({ high_security: true, collect_ai: false, agent_config: { 'ai_monitoring.enabled': true } })
      assert.equal(config.ai_monitoring.enabled, false)
    })

    test('should change values via server side config for ai_monitoring', (t) => {
      t.plan(6)
      const { config } = t.nr
      config.ai_monitoring.streaming.enabled = true
      config.ai_monitoring.record_content.enabled = true
      config.on('ai_monitoring.enabled', (value) => {
        t.assert.equal(value, true)
      })

      config.on('ai_monitoring.streaming.enabled', (value) => {
        t.assert.equal(value, false)
      })

      config.on('ai_monitoring.record_content.enabled', (value) => {
        t.assert.equal(value, false)
      })

      config.onConnect({ agent_config: { 'ai_monitoring.enabled': true, 'ai_monitoring.record_content.enabled': false, 'ai_monitoring.streaming.enabled': false } })
      t.assert.equal(config.ai_monitoring.enabled, true)
      t.assert.equal(config.ai_monitoring.streaming.enabled, false)
      t.assert.equal(config.ai_monitoring.record_content.enabled, false)
    })

    test('should change ai_monitoring.basic_telemetry.enabled via server side config', (t) => {
      t.plan(2)
      const { config } = t.nr
      assert.equal(config.ai_monitoring.basic_telemetry.enabled, true)
      config.on('ai_monitoring.basic_telemetry.enabled', (value) => {
        t.assert.equal(value, false)
      })

      config.onConnect({ agent_config: { 'ai_monitoring.basic_telemetry.enabled': false } })
      t.assert.equal(config.ai_monitoring.basic_telemetry.enabled, false)
    })

    test('should disable basic telemetry when SSC option is Off', () => {
      const config = new Config()
      config.onConnect({
        agent_config: {
          'ai_monitoring.basic_telemetry.enabled': false,
          'ai_monitoring.record_content.enabled': false
        }
      })
      assert.equal(config.isAiMonitoringEnabled(), false)
    })

    test('should send basic telemetry without content when SSC option is Basic', () => {
      const config = new Config({ ai_monitoring: { basic_telemetry: { enabled: false } } })
      config.onConnect({
        agent_config: {
          'ai_monitoring.basic_telemetry.enabled': true,
          'ai_monitoring.record_content.enabled': false
        }
      })
      assert.equal(config.isAiMonitoringEnabled(), true)
      assert.equal(config.shouldRecordAiContent(), false)
    })

    test('should not force content on when only the connect response sets ai_monitoring.enabled', () => {
      // A customer with nothing set locally is a new AIM customer, so there is
      // no previous content default to preserve.
      const config = new Config()
      config.onConnect({ agent_config: { 'ai_monitoring.enabled': true } })
      assert.equal(config.isAiMonitoringEnabled(), true)
      assert.equal(config.shouldRecordAiContent(), false)
    })

    test('should keep the locally set ai_monitoring.enabled across reconnects', () => {
      // The second connect sees the server value from the first, which must not
      // be mistaken for a local setting.
      const config = new Config()
      config.onConnect({ agent_config: { 'ai_monitoring.enabled': true } })
      config.onConnect({ agent_config: { 'ai_monitoring.enabled': true } })
      assert.equal(config.shouldRecordAiContent(), false)
    })

    test('should send basic telemetry with content when SSC option is Full AIM', () => {
      const config = new Config()
      config.onConnect({
        agent_config: {
          'ai_monitoring.basic_telemetry.enabled': true,
          'ai_monitoring.record_content.enabled': true
        }
      })
      assert.equal(config.ai_monitoring.enabled, null)
      assert.equal(config.isAiMonitoringEnabled(), true)
      assert.equal(config.shouldRecordAiContent(), true)
    })
  })

  describe('when handling profiling.enabled', () => {
    test('should enable profiling when server passes `profiling.enabled` to true', (t) => {
      t.plan(2)
      const { config } = t.nr
      config.on('profiling.enabled', (value) => {
        t.assert.equal(value, true)
      })
      config.profiling.enabled = false
      config.onConnect({ agent_config: { 'profiling.enabled': true } })
      t.assert.equal(config.profiling.enabled, true)
    })

    test('should disable profiling when server passes `profiling.enabled` to false', (t) => {
      t.plan(2)
      const { config } = t.nr
      config.on('profiling.enabled', (value) => {
        t.assert.equal(value, false)
      })
      config.profiling.enabled = true
      config.onConnect({ agent_config: { 'profiling.enabled': false } })
      t.assert.equal(config.profiling.enabled, false)
    })

    test('should not disable profiling when server passes `profiling.enabled` to false and feature is already disabled', (t) => {
      t.plan(1)
      const { config } = t.nr
      config.on('profiling.enabled', () => {
        throw new Error('should not update dynamically')
      })
      config.profiling.enabled = false
      config.onConnect({ agent_config: { 'profiling.enabled': false } })
      t.assert.equal(config.profiling.enabled, false)
    })

    test('should not enable profiling when server passes `profiling.enabled` to true and feature is already enabled', (t) => {
      t.plan(1)
      const { config } = t.nr
      config.on('profiling.enabled', () => {
        throw new Error('should not update dynamically')
      })
      config.profiling.enabled = true
      config.onConnect({ agent_config: { 'profiling.enabled': true } })
      t.assert.equal(config.profiling.enabled, true)
    })
  })

  describe('Hybrid Agent OTLP Resource Attributes', () => {
    test('should assign `otlp_resource_attributes` from server side config', (t) => {
      const { config } = t.nr
      const payload = {
        licenseKey: 'fake-key',
        'tags.account': 'Test Account',
        instanceName: 'host nodejs:test-app',
        'tags.accountId': '1',
        appName: 'test-app',
        host: 'host',
        'entity.guid': 'guid',
        'host.displayName': 'host',
        'agent.version': '1.1.1',
        realAgentId: '11111111',
        'tags.trustedAccountId': '1'
      }
      config.otlp_resource_attributes = {}
      config.onConnect({ otlp_resource_attributes: payload })
      assert.deepEqual(config.otlp_resource_attributes, payload)
    })

    test('should set to empty object if `otlp_resource_attributes` is null', (t) => {
      const { config } = t.nr
      config.otlp_resource_attributes = {}
      config.onConnect({ otlp_resource_attributes: null })
      assert.deepEqual(config.otlp_resource_attributes, {})
    })

    test('should set to empty object if `otlp_resource_attributes` is undefined', (t) => {
      const { config } = t.nr
      config.otlp_resource_attributes = {}
      config.onConnect({ otlp_resource_attributes: undefined })
      assert.deepEqual(config.otlp_resource_attributes, {})
    })
  })

  describe('Hybrid Agent gen_ai Untruncated Attributes', () => {
    test('should assign `otel_gen_ai_attrs` from server side `gen_ai.untruncated_attributes`', (t) => {
      const { config } = t.nr
      const payload = [
        'gen_ai.input.messages',
        'gen_ai.output.messages',
        'gen_ai.system_instructions',
        'gen_ai.tool.definitions'
      ]
      config.onConnect({ gen_ai: { untruncated_attributes: payload } })
      assert.deepEqual(config.otel_gen_ai_attrs, payload)
    })

    test('should default `otel_gen_ai_attrs` to an empty array', (t) => {
      const { config } = t.nr
      assert.deepEqual(config.otel_gen_ai_attrs, [])
    })

    test('should set to empty array if `gen_ai` is sent without `untruncated_attributes`', (t) => {
      const { config } = t.nr
      config.otel_gen_ai_attrs = ['gen_ai.input.messages']
      config.onConnect({ gen_ai: {} })
      assert.deepEqual(config.otel_gen_ai_attrs, [])
    })

    test('should set to empty array if `gen_ai` is null', (t) => {
      const { config } = t.nr
      config.otel_gen_ai_attrs = ['gen_ai.input.messages']
      config.onConnect({ gen_ai: null })
      assert.deepEqual(config.otel_gen_ai_attrs, [])
    })
  })
})
