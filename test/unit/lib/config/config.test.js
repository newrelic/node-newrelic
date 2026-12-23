/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')
const sinon = require('sinon')

const Config = require('#agentlib/config/index.js')

test('should handle a directly passed minimal configuration', () => {
  let config
  assert.doesNotThrow(function testInitialize() {
    config = Config.initialize({})
  })
  assert.equal(config.agent_enabled, true)
})

test('when loading invalid configuration file', async (t) => {
  let realpathSyncStub
  const fsUnwrapped = require('#agentlib/util/unwrapped-core.js').fs

  t.beforeEach(() => {
    realpathSyncStub = sinon.stub(fsUnwrapped, 'realpathSync').callsFake(() => 'BadPath')
  })

  t.afterEach(() => {
    realpathSyncStub.restore()
  })

  await t.test('should continue agent startup with config.newrelic_home property removed', () => {
    const LocalConfig = require('#agentlib/config/index.js')
    let configuration

    assert.doesNotThrow(function envTest() {
      configuration = LocalConfig.initialize()
    })

    assert.ok(!configuration.newrelic_home)
  })
})

test('when loading options via constructor', async (t) => {
  await t.test('should properly pick up on expected_messages', () => {
    const options = {
      expected_messages: {
        Error: ['oh no']
      }
    }

    const config = new Config({
      error_collector: options
    })

    assert.deepStrictEqual(config.error_collector.expected_messages, options.expected_messages)
  })

  await t.test('should properly pick up on ignore_messages', () => {
    const options = {
      ignore_messages: {
        Error: ['oh no']
      }
    }

    const config = new Config({
      error_collector: options
    })

    assert.deepStrictEqual(config.error_collector.ignore_messages, options.ignore_messages)
  })

  await t.test('should trim should trim spaces from license key', () => {
    const config = new Config({ license_key: ' license ' })
    assert.equal(config.license_key, 'license')
  })

  await t.test('should have log aliases', () => {
    const config = new Config({ logging: { level: 'verbose' } })
    assert.equal(config.logging.level, 'trace')
  })
})

test('#publicSettings', async (t) => {
  let configuration

  t.beforeEach(() => {
    configuration = Config.initialize({})

    // ensure environment is clean
    delete configuration.newrelic_home
  })

  t.afterEach(() => {
    configuration = null
  })

  await t.test('should be able to create a flat JSONifiable version', () => {
    const pub = configuration.publicSettings()

    // The object returned from Config.publicSettings
    // should not have any values of type object
    for (const key in pub) {
      if (pub[key] !== null) {
        assert.notStrictEqual(typeof pub[key], 'object')
      }
    }
  })

  await t.test('should not return serialized attributeFilter object from publicSettings', () => {
    const pub = configuration.publicSettings()

    const result = Object.keys(pub).some((key) => key.includes('attributeFilter'))

    assert.ok(!result)
  })

  await t.test('should not return serialized mergeServerConfig props from publicSettings', () => {
    const pub = configuration.publicSettings()
    const result = Object.keys(pub).some((key) => key.includes('mergeServerConfig'))

    assert.ok(!result)
  })

  await t.test('should obfuscate certificates in publicSettings', () => {
    configuration = Config.initialize({
      certificates: ['some-pub-cert-1', 'some-pub-cert-2']
    })

    const publicSettings = configuration.publicSettings()

    assert.equal(publicSettings['certificates.0'], '****')
    assert.equal(publicSettings['certificates.1'], '****')
  })

  await t.test('should omit `ai_monitoring.enabled` when it is unset', () => {
    const pub = configuration.publicSettings()
    assert.equal(Object.hasOwn(pub, 'ai_monitoring.enabled'), false)
    // The collector treats any `ai_monitoring.*` key as the signal that the
    // agent supports AI monitoring, so the others must still be sent.
    assert.equal(pub['ai_monitoring.basic_telemetry.enabled'], true)
    assert.equal(Object.hasOwn(pub, 'ai_monitoring.record_content.enabled'), true)
    assert.equal(pub['ai_monitoring.streaming.enabled'], true)
  })

  await t.test('should turn the app name into an array', () => {
    configuration = Config.initialize({ app_name: 'test app name' })
    assert.deepStrictEqual(configuration.applications(), ['test app name'])
  })
})

test('parsedLabels', () => {
  const longKey = 'a'.repeat(257)
  const longValue = 'b'.repeat(257)
  const configuration = Config.initialize({ labels: `a: b; ${longKey}: ${longValue}` })
  assert.deepEqual(configuration.parsedLabels, [
    { label_type: 'a', label_value: 'b' },
    { label_type: 'a'.repeat(255), label_value: 'b'.repeat(255) }
  ])
})

test('parsedLabels object', () => {
  const configuration = Config.initialize({ labels: { foo: 'bar', bar: 'baz' } })
  assert.deepEqual(configuration.parsedLabels, [
    { label_type: 'foo', label_value: 'bar' },
    { label_type: 'bar', label_value: 'baz' },
  ])
})

test('parsedLabels empty values in object', () => {
  const configuration = Config.initialize({ labels: { foo: undefined, bar: undefined } })
  assert.deepEqual(configuration.parsedLabels, [])
})

test('loggingLabels', async (t) => {
  await t.test('should exclude labels regardless of case', () => {
    const config = {
      labels: {
        label1: 'value1',
        LABEL2: 'value2',
        'LABEL2-ALSO': 'value3'
      },
      application_logging: {
        forwarding: {
          labels: {
            enabled: true,
            exclude: ['LaBeL2']
          }
        }
      }
    }

    const configuration = Config.initialize(config)
    const expectedLabels = {
      'tags.label1': 'value1',
      'tags.LABEL2-ALSO': 'value3'
    }

    assert.deepEqual(configuration.loggingLabels, expectedLabels)
  })

  await t.test(
    'should not add applicationLabels when `application_logging.forwarding.labels.enabled` is false',
    () => {
      const config = {
        labels: {
          label1: 'value1',
          LABEL2: 'value2',
          'LABEL2-ALSO': 'value3'
        },
        application_logging: {
          forwarding: {
            labels: {
              enabled: false
            }
          }
        }
      }

      const configuration = Config.initialize(config)
      assert.deepEqual(configuration.loggingLabels, undefined)
    }
  )

  await t.test('should not add applicationLabels if no labels defined', () => {
    const config = {
      labels: {},
      application_logging: {
        forwarding: {
          labels: {
            enabled: true
          }
        }
      }
    }

    const configuration = Config.initialize(config)
    assert.deepEqual(configuration.loggingLabels, {})
  })
})

test('distributed tracing samplers', async (t) => {
  await t.test('should set root sampler to \'always_on\'', () => {
    const config = {
      distributed_tracing: {
        sampler: {
          root: 'always_on'
        }
      }
    }

    const configuration = Config.initialize(config)
    assert.equal(configuration.distributed_tracing.sampler.root, 'always_on')
  })

  await t.test('should set remote parent sampled sampler to \'adaptive\'', () => {
    const config = {
      distributed_tracing: {
        sampler: {
          remote_parent_sampled: 'adaptive'
        }
      }
    }

    const configuration = Config.initialize(config)
    assert.equal(configuration.distributed_tracing.sampler.remote_parent_sampled, 'adaptive')
  })

  const samplers = ['sampler', 'sampler.partial_granularity']
  const samplerTypes = ['root', 'remote_parent_sampled', 'remote_parent_not_sampled']
  for (const samplerName of samplers) {
    const name = samplerName.split('.')[1]
    for (const type of samplerTypes) {
      await t.test(`should set ${samplerName}.${type} to trace_id_ratio_based`, () => {
        const config = {
          distributed_tracing: {
            sampler: {}
          }
        }
        const typeConfig = {
          [type]: {
            trace_id_ratio_based: {
              ratio: 0.5
            }
          }
        }

        if (samplerName === 'sampler') {
          config.distributed_tracing.sampler = typeConfig
        } else {
          config.distributed_tracing.sampler[name] = { ...typeConfig }
        }

        const configuration = Config.initialize(config)
        if (samplerName === 'sampler') {
          assert.equal(configuration.distributed_tracing.sampler[type].trace_id_ratio_based.ratio, 0.5)
        } else {
          assert.equal(configuration.distributed_tracing.sampler[name][type].trace_id_ratio_based.ratio, 0.5)
        }
      })

      await t.test(`should reject ${samplerName}.${type} trace_id_ratio_based without a ratio`, () => {
        const config = {
          distributed_tracing: {
            sampler: {}
          }
        }
        const typeConfig = {
          [type]: {
            trace_id_ratio_based: {
              wrongKey: 0.5
            }
          }
        }

        if (samplerName === 'sampler') {
          config.distributed_tracing.sampler = typeConfig
        } else {
          config.distributed_tracing.sampler[name] = { ...typeConfig }
        }

        assert.throws(
          () => Config.initialize(config),
          /trace_id_ratio_based must have required property 'ratio'/
        )
      })

      await t.test(`should set ${samplerName}.${type} to adaptive when adaptive.sampling_target is specified`, () => {
        const config = {
          distributed_tracing: {
            sampler: {}
          }
        }
        const typeConfig = {
          [type]: {
            adaptive: {
              sampling_target: 21
            }
          }
        }

        if (samplerName === 'sampler') {
          config.distributed_tracing.sampler = typeConfig
        } else {
          config.distributed_tracing.sampler[name] = { ...typeConfig }
        }

        const configuration = Config.initialize(config)
        if (samplerName === 'sampler') {
          assert.equal(configuration.distributed_tracing.sampler[type].adaptive.sampling_target, 21)
        } else {
          assert.equal(configuration.distributed_tracing.sampler[name][type].adaptive.sampling_target, 21)
        }
      })

      await t.test(`should reject ${samplerName}.${type} adaptive.sampling_target that is not an integer in [1, 120]`, () => {
        const config = {
          distributed_tracing: {
            sampler: {}
          }
        }
        const typeConfig = {
          [type]: {
            adaptive: {
              sampling_target: 'foo'
            }
          }
        }

        if (samplerName === 'sampler') {
          config.distributed_tracing.sampler = typeConfig
        } else {
          config.distributed_tracing.sampler[name] = { ...typeConfig }
        }

        assert.throws(
          () => Config.initialize(config),
          /adaptive\/sampling_target must be integer/
        )
      })
    }
  }

  await t.test('should set root and remote parent sampled but leave remote parent not sampled as adaptive', () => {
    const config = {
      distributed_tracing: {
        sampler: {
          root: {
            trace_id_ratio_based: {
              ratio: 0.5
            }
          },
          remote_parent_sampled: 'always_on'
        }
      }
    }

    const configuration = Config.initialize(config)
    assert.equal(configuration.distributed_tracing.sampler.root.trace_id_ratio_based.ratio, 0.5)
    assert.equal(configuration.distributed_tracing.sampler.remote_parent_sampled, 'always_on')
    assert.equal(configuration.distributed_tracing.sampler.remote_parent_not_sampled, 'adaptive')
  })

  await t.test('should set all samplers to trace id ratio based', () => {
    const config = {
      distributed_tracing: {
        sampler: {
          root: {
            trace_id_ratio_based: {
              ratio: 0.5
            }
          },
          remote_parent_sampled: {
            trace_id_ratio_based: {
              ratio: 0.6
            }
          },
          remote_parent_not_sampled: {
            trace_id_ratio_based: {
              ratio: 0.85
            }
          },
          partial_granularity: {
            root: {
              trace_id_ratio_based: {
                ratio: 0.4
              }
            },
            remote_parent_sampled: {
              trace_id_ratio_based: {
                ratio: 0.5
              }
            },
            remote_parent_not_sampled: {
              trace_id_ratio_based: {
                ratio: 0.6
              }
            }
          }
        }
      }
    }

    const configuration = Config.initialize(config)
    assert.equal(configuration.distributed_tracing.sampler.root.trace_id_ratio_based.ratio, 0.5)
    assert.equal(configuration.distributed_tracing.sampler.remote_parent_sampled.trace_id_ratio_based.ratio, 0.6)
    assert.equal(configuration.distributed_tracing.sampler.remote_parent_not_sampled.trace_id_ratio_based.ratio, 0.85)
    assert.equal(configuration.distributed_tracing.sampler.partial_granularity.root.trace_id_ratio_based.ratio, 0.4)
    assert.equal(configuration.distributed_tracing.sampler.partial_granularity.remote_parent_sampled.trace_id_ratio_based.ratio, 0.5)
    assert.equal(configuration.distributed_tracing.sampler.partial_granularity.remote_parent_not_sampled.trace_id_ratio_based.ratio, 0.6)
  })

  await t.test('should reject a misconfigured trace_id_ratio_based.ratio', () => {
    const config = {
      distributed_tracing: {
        sampler: {
          root: {
            trace_id_ratio_based: {
              ratio: 'invalid'
            }
          },
          remote_parent_sampled: {
            trace_id_ratio_based:
              'ratio'
          },
          remote_parent_not_sampled: {
            trace_id_ratio_based: {
              ratio: null
            }
          },
        }
      }
    }

    assert.throws(
      () => Config.initialize(config),
      /trace_id_ratio_based\/ratio must be number/
    )
  })

  await t.test('should reject adaptive.sampling_target not within [1, 120] range', () => {
    const config = {
      distributed_tracing: {
        sampler: {
          root: {
            adaptive: {
              sampling_target: 121
            }
          },
          remote_parent_sampled: {
            adaptive: {
              sampling_target: 0
            }
          },
          remote_parent_not_sampled: {
            adaptive: {
              sampling_target: null
            }
          },
        }
      }
    }

    assert.throws(
      () => Config.initialize(config),
      /adaptive\/sampling_target must be <= 120/
    )
  })

  await t.test('should set all samplers to a string', () => {
    const config = {
      distributed_tracing: {
        sampler: {
          root: 'always_on',
          remote_parent_sampled: 'adaptive',
          remote_parent_not_sampled: 'adaptive',
          partial_granularity: {
            root: 'adaptive',
            remote_parent_sampled: 'always_on',
            remote_parent_not_sampled: 'adaptive'
          }
        }
      }
    }

    const configuration = Config.initialize(config)
    assert.equal(configuration.distributed_tracing.sampler.root, 'always_on')
    assert.equal(configuration.distributed_tracing.sampler.remote_parent_sampled, 'adaptive')
    assert.equal(configuration.distributed_tracing.sampler.remote_parent_not_sampled, 'adaptive')
    assert.equal(configuration.distributed_tracing.sampler.partial_granularity.root, 'adaptive')
    assert.equal(configuration.distributed_tracing.sampler.partial_granularity.remote_parent_sampled, 'always_on')
    assert.equal(configuration.distributed_tracing.sampler.partial_granularity.remote_parent_not_sampled, 'adaptive')
  })

  await t.test('should set cpu profiling options', () => {
    const config = {
      profiling: {
        enabled: true,
        delay: 100,
        duration: 20000,
        sample_interval: 200,
        include: ['cpu'],
        source_mapping: { enabled: true }
      }
    }

    const configuration = Config.initialize(config)
    assert.equal(configuration.profiling.enabled, true)
    assert.equal(configuration.profiling.delay, 100)
    assert.equal(configuration.profiling.duration, 20000)
    assert.equal(configuration.profiling.sample_interval, 200)
    assert.deepEqual(configuration.profiling.include, ['cpu'])
    assert.equal(configuration.profiling.source_mapping.enabled, true)
  })

  await t.test('should set apollo server options', () => {
    const config = {
      apollo_server: {
        scalars: true,
        introspection_queries: true,
        service_definition_queries: true,
        health_check_queries: true,
        field_metrics: true,
        collapse_field_metrics: true
      }
    }

    const configuration = Config.initialize(config)
    const apollo = configuration.apollo_server
    assert.equal(apollo.scalars, true)
    assert.equal(apollo.introspection_queries, true)
    assert.equal(apollo.service_definition_queries, true)
    assert.equal(apollo.health_check_queries, true)
    assert.equal(apollo.field_metrics, true)
    assert.equal(apollo.collapse_field_metrics, true)
  })

  await t.test('should reject an invalid collapse_field_metrics value', () => {
    const config = {
      apollo_server: {
        collapse_field_metrics: 'yes'
      }
    }

    assert.throws(
      () => Config.initialize(config),
      /collapse_field_metrics must be boolean/
    )
  })
})

test('redacted_license_key', async (t) => {
  await t.test('should show first 10 characters and redact the rest', () => {
    const key = 'usa123abcdefghijklmnopqrstuvwxyz1234'
    const config = new Config({ license_key: key })
    assert.equal(config.redacted_license_key.substring(0, 10), key.substring(0, 10), 'first 10 chars should be visible')
    assert.equal(config.redacted_license_key.substring(10), '*'.repeat(key.length - 10), 'remaining chars should be redacted')
  })

  await t.test('should maintain original license key length after redaction', () => {
    const key = 'usa123abcdefghijklmnopqrstuvwxyz1234'
    const config = new Config({ license_key: key })
    assert.equal(config.redacted_license_key.length, key.length, 'redacted key should have same length as original')
    assert.equal(config.redacted_license_key, 'usa123abcd**************************', 'first 10 chars visible, rest replaced with *')
  })

  await t.test('should fully redact license keys of 10 or fewer characters', () => {
    const key = 'usa123'
    const config = new Config({ license_key: key })
    assert.equal(config.redacted_license_key.length, key.length, 'redacted key should have same length as original')
    assert.equal(config.redacted_license_key, '******', 'short keys should be fully redacted')
  })

  await t.test('should return empty string when license_key is empty', () => {
    const config = new Config({ license_key: '' })
    assert.equal(config.redacted_license_key, '', 'should return empty string for empty license')
  })
})

test('otlp_resource_attributes', () => {
  const config = Config.initialize()
  assert.deepEqual(config.otlp_resource_attributes, {})
})

test('otel_gen_ai_attrs', () => {
  const config = Config.initialize()
  assert.deepEqual(config.otel_gen_ai_attrs, [])
})

test('isVmMetricsEnabled', async (t) => {
  t.beforeEach((ctx) => {
    ctx.nr = {}
    ctx.nr.emitWarning = sinon.stub(process, 'emitWarning')
  })

  t.afterEach((ctx) => {
    ctx.nr.emitWarning.restore()
  })

  await t.test('returns true by default', () => {
    const config = Config.initialize({})
    assert.equal(config.isVmMetricsEnabled(), true)
  })

  await t.test('returns false when disabled via config', () => {
    const config = Config.initialize({
      virtual_machine: {
        collect_metrics: {
          enabled: false
        }
      }
    })
    assert.equal(config.isVmMetricsEnabled(), false)
  })
})

test('Core Tracing is disabled', async (t) => {
  await t.test('should not allow disabling full granularity', () => {
    const config = Config.initialize({
      distributed_tracing: { sampler: { full_granularity: { enabled: false } } }
    })
    assert.equal(config.distributed_tracing.sampler.full_granularity.enabled, true)
  })

  await t.test('should not allow enabling partial granularity', () => {
    const config = Config.initialize({
      distributed_tracing: { sampler: { partial_granularity: { enabled: true } } }
    })
    assert.equal(config.distributed_tracing.sampler.partial_granularity.enabled, false)
  })
})

test('ai_monitoring.enabled deprecation', async (t) => {
  const MESSAGE = '`ai_monitoring.enabled` is deprecated in favor of ' +
    '`ai_monitoring.basic_telemetry.enabled` and will be removed in ' +
    'a future major version. To keep recording message content, also set ' +
    '`ai_monitoring.record_content.enabled` to `true`.'
  const ENV_VAR = 'NEW_RELIC_AI_MONITORING_ENABLED'

  /**
   * Stubs `process.emitWarning`, and provides a logger that captures the
   * deprecation message, for every subtest of the given suite.
   *
   * @param {object} suite The suite's test context.
   */
  function captureWarnings(suite) {
    suite.beforeEach((ctx) => {
      ctx.nr = {}
      ctx.nr.emitWarning = sinon.stub(process, 'emitWarning')
      ctx.nr.warnings = []
      ctx.nr.logger = {
        warn(msg) {
          if (msg === MESSAGE) {
            ctx.nr.warnings.push(msg)
          }
        },
        child() {
          return ctx.nr.logger
        },
        trace() {},
        debug() {},
        info() {},
        error() {}
      }
    })

    suite.afterEach((ctx) => {
      ctx.nr.emitWarning.restore()
      delete process.env[ENV_VAR]
    })
  }

  /**
   * Asserts the deprecation was reported exactly once, both to the agent log
   * and as a process `DeprecationWarning`.
   *
   * @param {object} ctx The test context.
   */
  function assertWarned(ctx) {
    assert.deepEqual(ctx.nr.warnings, [MESSAGE])
    assert.equal(ctx.nr.emitWarning.callCount, 1)
    assert.deepEqual(ctx.nr.emitWarning.firstCall.args, [MESSAGE, 'DeprecationWarning'])
  }

  /**
   * Asserts the deprecation was not reported anywhere.
   *
   * @param {object} ctx The test context.
   */
  function assertNotWarned(ctx) {
    assert.deepEqual(ctx.nr.warnings, [])
    assert.equal(ctx.nr.emitWarning.callCount, 0)
  }

  await t.test('warning', async (t) => {
    captureWarnings(t)

    for (const enabled of [true, false]) {
      await t.test(`should warn when set to ${enabled} in the config`, (t) => {
        new Config({ ai_monitoring: { enabled } }, { logger: t.nr.logger }) // eslint-disable-line no-new
        assertWarned(t)
      })

      await t.test(`should warn when set to ${enabled} via environment variable`, (t) => {
        process.env[ENV_VAR] = `${enabled}`
        new Config({}, { logger: t.nr.logger }) // eslint-disable-line no-new
        assertWarned(t)
      })
    }

    await t.test('should warn when set in a config passed to `Config.initialize`', (t) => {
      Config.initialize({ ai_monitoring: { enabled: true } }, { logger: t.nr.logger })
      assertWarned(t)
    })

    await t.test('should warn once when set in both the config and the environment', (t) => {
      process.env[ENV_VAR] = 'false'
      new Config({ ai_monitoring: { enabled: true } }, { logger: t.nr.logger }) // eslint-disable-line no-new
      assertWarned(t)
    })

    await t.test('should warn when set alongside `ai_monitoring.basic_telemetry.enabled`', (t) => {
      // eslint-disable-next-line no-new
      new Config(
        { ai_monitoring: { enabled: true, basic_telemetry: { enabled: true } } },
        { logger: t.nr.logger }
      )
      assertWarned(t)
    })

    await t.test('should warn when set alongside high security mode', (t) => {
      // High security mode forces the value to `false` after the check, so the
      // customer's setting must still be reported.
      // eslint-disable-next-line no-new
      new Config({ high_security: true, ai_monitoring: { enabled: true } }, { logger: t.nr.logger })
      assertWarned(t)
    })

    await t.test('should not warn when unset', (t) => {
      new Config({}, { logger: t.nr.logger }) // eslint-disable-line no-new
      assertNotWarned(t)
    })

    await t.test('should not warn when no config is provided', (t) => {
      new Config(undefined, { logger: t.nr.logger }) // eslint-disable-line no-new
      assertNotWarned(t)
    })

    await t.test('should not warn when explicitly set to `null`', (t) => {
      // Schema validation must not coerce `null` to `false`, which would be an
      // explicit opt-out for `ai_monitoring.enabled`.
      const config = new Config(
        { ai_monitoring: { enabled: null, record_content: { enabled: null } } },
        { logger: t.nr.logger }
      )
      assert.strictEqual(config.ai_monitoring.enabled, null)
      assert.strictEqual(config.ai_monitoring.record_content.enabled, null)
      assert.equal(config.isAiMonitoringEnabled(), true)
      assert.equal(config.shouldRecordAiContent(), false)
      assertNotWarned(t)
    })

    await t.test('should not warn when the environment variable is empty', (t) => {
      // An empty value is skipped, so the setting stays unset.
      process.env[ENV_VAR] = ''
      const config = new Config({}, { logger: t.nr.logger })
      assert.strictEqual(config.ai_monitoring.enabled, null)
      assert.equal(config.isAiMonitoringEnabled(), true)
      assertNotWarned(t)
    })

    await t.test('should not warn when only `ai_monitoring.basic_telemetry.enabled` is set', (t) => {
      // eslint-disable-next-line no-new
      new Config({ ai_monitoring: { basic_telemetry: { enabled: false } } }, { logger: t.nr.logger })
      assertNotWarned(t)
    })

    await t.test('should not warn when only high security mode sets it', (t) => {
      new Config({ high_security: true }, { logger: t.nr.logger }) // eslint-disable-line no-new
      assertNotWarned(t)
    })

    await t.test('should not warn when set via server side config', (t) => {
      const config = new Config({}, { logger: t.nr.logger })
      config.onConnect({ agent_config: { 'ai_monitoring.enabled': true } })
      assertNotWarned(t)
    })
  })
})

test('virtual_machine', async (t) => {
  t.beforeEach((ctx) => {
    ctx.nr = {}
    ctx.nr.emitWarning = sinon.stub(process, 'emitWarning')
  })

  t.afterEach((ctx) => {
    ctx.nr.emitWarning.restore()
  })

  await t.test('collect_metrics defaults to true', (t) => {
    const config = Config.initialize({})
    assert.equal(config.virtual_machine.collect_metrics.enabled, true)
    assert.equal(t.nr.emitWarning.callCount, 0)
  })

  await t.test('collect_metrics can be set to false', (t) => {
    const config = Config.initialize({
      virtual_machine: {
        collect_metrics: {
          enabled: false
        }
      }
    })
    assert.equal(config.virtual_machine.collect_metrics.enabled, false)
    assert.equal(t.nr.emitWarning.callCount, 0)
  })

  await t.test('collect_metrics can be disabled via environment', (t) => {
    process.env.NEW_RELIC_VIRTUAL_MACHINE_COLLECT_METRICS_ENABLED = 'false'
    t.after(() => {
      delete process.env.NEW_RELIC_VIRTUAL_MACHINE_COLLECT_METRICS_ENABLED
    })

    const config = Config.initialize({})
    assert.equal(config.virtual_machine.collect_metrics.enabled, false)
    assert.equal(t.nr.emitWarning.callCount, 0)
  })

  await t.test('native_metrics warns when set but is honored (direct)', (t) => {
    const config = Config.initialize({
      plugins: {
        native_metrics: {
          enabled: false
        }
      }
    })
    assert.equal(config.virtual_machine.collect_metrics.enabled, true)
    assert.equal(config.plugins.native_metrics.enabled, false)
    assert.equal(config.isVmMetricsEnabled(), false)
    assert.equal(t.nr.emitWarning.callCount, 1)
  })

  await t.test('native_metrics warns when set but is honored (env)', (t) => {
    process.env.NEW_RELIC_NATIVE_METRICS_ENABLED = 'false'
    t.after(() => {
      delete process.env.NEW_RELIC_NATIVE_METRICS_ENABLED
    })

    const config = Config.initialize({})
    assert.equal(config.virtual_machine.collect_metrics.enabled, true)
    assert.equal(config.plugins.native_metrics.enabled, false)
    assert.equal(config.isVmMetricsEnabled(), false)
    assert.equal(t.nr.emitWarning.callCount, 1)
  })

  await t.test('native_metrics is not considered set when its env var is empty', (t) => {
    process.env.NEW_RELIC_NATIVE_METRICS_ENABLED = ''
    t.after(() => {
      delete process.env.NEW_RELIC_NATIVE_METRICS_ENABLED
    })

    const config = Config.initialize({
      virtual_machine: {
        collect_metrics: {
          enabled: false
        }
      }
    })
    assert.equal(config.plugins.native_metrics.enabled, true)
    assert.equal(config.isVmMetricsEnabled(), false)
    assert.equal(t.nr.emitWarning.callCount, 0)
  })
})

test('baggage', async (t) => {
  await t.test('defaults to true', () => {
    const config = Config.initialize()
    assert.equal(config.baggage.propagation.enabled, true)
    assert.equal(config.baggagePropagationEnabled(), true)
  })

  await t.test('reads from env', (t) => {
    process.env.NEW_RELIC_BAGGAGE_PROPAGATION_ENABLED = 'false'
    t.after(() => delete process.env.NEW_RELIC_BAGGAGE_PROPAGATION_ENABLED)
    const config = Config.initialize()
    assert.equal(config.baggagePropagationEnabled(), false)
  })

  await t.test('reads passed in config', () => {
    const config = Config.initialize({
      baggage: {
        propagation: { enabled: false }
      }
    })
    assert.equal(config.baggagePropagationEnabled(), false)
  })
})
