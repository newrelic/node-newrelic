/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const test = require('node:test')
const assert = require('node:assert')

const sinon = require('sinon')

const HealthReporter = require('#agentlib/health-reporter.js')
const { Bootstrap, loadAgent } = require('../../bootstrap.js')
const createLoggerMock = require('./mocks/logger')
const createMockAgent = require('./mocks/agent')
const createShimmerMock = require('./mocks/shimmer')
const createMetricsMock = require('./mocks/metrics')

test('loader metrics', async (t) => {
  t.beforeEach(setup)

  t.afterEach((ctx) => {
    process.execArgv = []
    delete process.env.NODE_OPTIONS
    ctx.nr.sandbox.restore()
  })

  await t.test('should detect preload via NODE_OPTIONS', (t) => {
    process.env.NODE_OPTIONS = '--require newrelic'
    const api = t.nr.bootstrap.initialize()
    const metricCall = api.agent.metrics.getOrCreateMetric

    assert.equal(metricCall.args.length, 1)
    assert.equal(metricCall.args[0][0], 'Supportability/Features/CJS/Preload')
  })

  for (const opts of ['--import newrelic/esm-loader.mjs', '--import=newrelic/esm-loader.mjs']) {
    await t.test(`should detect esm loader via NODE_OPTIONS (${opts})`, (t) => {
      process.env.NODE_OPTIONS = opts
      const api = t.nr.bootstrap.initialize()
      const metricCall = api.agent.metrics.getOrCreateMetric

      assert.equal(metricCall.args.length, 2)
      assert.equal(metricCall.args[0][0], 'Supportability/Features/ESM/Loader')
      assert.equal(metricCall.args[1][0], 'Supportability/Features/CJS/Require')
    })
  }

  await t.test('should combine NODE_OPTIONS and execArgv', (t) => {
    process.env.NODE_OPTIONS = '--require newrelic'
    process.execArgv = ['--import', 'newrelic/esm-loader.mjs']
    const api = t.nr.bootstrap.initialize()
    const metricCall = api.agent.metrics.getOrCreateMetric

    assert.equal(metricCall.args.length, 2)
    assert.equal(metricCall.args[0][0], 'Supportability/Features/CJS/Preload')
    assert.equal(metricCall.args[1][0], 'Supportability/Features/ESM/Loader')
  })

  await t.test('should handle quoted NODE_OPTIONS values', (t) => {
    process.env.NODE_OPTIONS = '--max-old-space-size=512 "--require" "newrelic"'
    const api = t.nr.bootstrap.initialize()
    const metricCall = api.agent.metrics.getOrCreateMetric

    assert.equal(metricCall.args[0][0], 'Supportability/Features/CJS/Preload')
  })

  await t.test('should load preload metric when agent is loaded via -r', (t) => {
    process.execArgv = ['-r', 'newrelic']
    const api = t.nr.bootstrap.initialize()
    const metricCall = api.agent.metrics.getOrCreateMetric

    assert.equal(metricCall.args.length, 1)
    assert.equal(metricCall.args[0][0], 'Supportability/Features/CJS/Preload')
  })

  const requireForms = [['--require', 'newrelic'], ['--require=newrelic']]
  for (const execArgv of requireForms) {
    await t.test(`should load preload metric when agent is loaded via ${execArgv.join(' ')}`, (t) => {
      process.execArgv = execArgv
      const api = t.nr.bootstrap.initialize()
      const metricCall = api.agent.metrics.getOrCreateMetric

      assert.equal(metricCall.args.length, 1)
      assert.equal(metricCall.args[0][0], 'Supportability/Features/CJS/Preload')
    })
  }

  await t.test('should not load preload metric if --require=<value> is not newrelic', (t) => {
    process.execArgv = ['--require=some-cool-lib']
    const api = t.nr.bootstrap.initialize()
    const metricCall = api.agent.metrics.getOrCreateMetric

    assert.equal(metricCall.args.length, 1)
    assert.equal(metricCall.args[0][0], 'Supportability/Features/CJS/Require')
  })

  await t.test('should not load preload metric if -r is present but is not newrelic', (t) => {
    process.execArgv = ['-r', 'some-cool-lib']
    const api = t.nr.bootstrap.initialize()
    const metricCall = api.agent.metrics.getOrCreateMetric

    assert.equal(metricCall.args.length, 1)
    assert.equal(metricCall.args[0][0], 'Supportability/Features/CJS/Require')
    assert.match(
      t.nr.loggerMock.debug.args[4][1],
      /node -r some-cool-lib.*bootstrap\.test\.js/,
      'should log how the agent is called'
    )
  })

  await t.test(
    'should detect preload metric if newrelic is one of the -r calls but not the first',
    (t) => {
      process.execArgv = [
        '-r',
        'some-cool-lib',
        '--inspect',
        '-r',
        'newrelic'
      ]
      const api = t.nr.bootstrap.initialize()
      const metricCall = api.agent.metrics.getOrCreateMetric

      assert.equal(metricCall.args.length, 1)
      assert.equal(metricCall.args[0][0], 'Supportability/Features/CJS/Preload')
    }
  )

  const esmOpts = ['--import', '--loader', '--experimental-loader']
  for (const esmOpt of esmOpts) {
    await t.test(
      `should load preload and require metric if is esm loader(${esmOpt}) and -r to load agent`,
      (t) => {
        process.execArgv = [
          esmOpt,
          'newrelic/esm-loader.mjs',
          '-r',
          'newrelic'
        ]
        const api = t.nr.bootstrap.initialize()
        const metricCall = api.agent.metrics.getOrCreateMetric

        assert.equal(metricCall.args.length, 2)
        assert.equal(metricCall.args[0][0], 'Supportability/Features/ESM/Loader')
        assert.equal(metricCall.args[1][0], 'Supportability/Features/CJS/Preload')
        assert.match(
          t.nr.loggerMock.debug.args[4][1],
          new RegExp(`node ${esmOpt} newrelic/esm-loader.mjs -r newrelic.*bootstrap\\.test\\.js`),
          'should log how the agent is called'
        )
      }
    )

    await t.test(`should detect esm loader when using the equals form (${esmOpt}=)`, (t) => {
      process.execArgv = [`${esmOpt}=newrelic/esm-loader.mjs`]
      const api = t.nr.bootstrap.initialize()
      const metricCall = api.agent.metrics.getOrCreateMetric

      assert.equal(metricCall.args.length, 2)
      assert.equal(metricCall.args[0][0], 'Supportability/Features/ESM/Loader')
      assert.equal(metricCall.args[1][0], 'Supportability/Features/CJS/Require')
    })
  }

  await t.test('should not detect esm loader when the equals form points elsewhere', (t) => {
    process.execArgv = ['--import=some-other-loader.mjs']
    const api = t.nr.bootstrap.initialize()
    const metricCall = api.agent.metrics.getOrCreateMetric

    assert.equal(metricCall.args.length, 1)
    assert.equal(metricCall.args[0][0], 'Supportability/Features/CJS/Require')
  })

  await t.test(
    'should load preload and require metric if esm loader and require  of agent',
    (t) => {
      process.execArgv = ['--loader', 'newrelic/esm-loader.mjs']
      const api = t.nr.bootstrap.initialize()
      const metricCall = api.agent.metrics.getOrCreateMetric

      assert.equal(metricCall.args.length, 2)
      assert.equal(metricCall.args[0][0], 'Supportability/Features/ESM/Loader')
      assert.equal(metricCall.args[1][0], 'Supportability/Features/CJS/Require')
    }
  )

  await t.test('should load require metric when agent is required', (t) => {
    const api = t.nr.bootstrap.initialize()
    const metricCall = api.agent.metrics.getOrCreateMetric

    assert.equal(metricCall.args.length, 1)
    assert.equal(metricCall.args[0][0], 'Supportability/Features/CJS/Require')
  })

  await t.test('should load enable source map metric when --enable-source-maps is present', (t) => {
    process.execArgv = ['--enable-source-maps']
    const api = t.nr.bootstrap.initialize()
    const metricCall = api.agent.metrics.getOrCreateMetric

    assert.equal(metricCall.args.length, 2)
    assert.equal(metricCall.args[1][0], 'Supportability/Features/EnableSourceMaps')
  })
})

/**
 * Builds the mocks needed to drive a `Bootstrap` instance through its
 * startup paths, and attaches them, along with a default instance, to
 * `ctx.nr`.
 *
 * @param {object} ctx The test context to decorate.
 */
function setup(ctx) {
  const sandbox = sinon.createSandbox()
  const metricsMock = createMetricsMock(sandbox)
  const MockAgent = createMockAgent(sandbox, metricsMock)
  const loggerMock = createLoggerMock(sandbox)
  const processVersionStub = { satisfies: sandbox.stub() }
  const mockConfig = {
    applications: sandbox.stub(),
    agent_enabled: true,
    instrumentation: {
      foo: { enabled: false },
      bar: { enabled: false },
      enabled: { enabled: true }
    },
    logging: {},
    feature_flag: { flag_1: true, flag_2: false },
    security: { agent: { enabled: false } },
    worker_threads: { enabled: false },
    opentelemetry: { enabled: false }
  }
  const configMock = {
    getOrCreateInstance: sandbox.stub().returns(mockConfig)
  }
  const securityAgentMock = { start: sandbox.stub() }
  const ApiMock = function (agent) {
    this.agent = agent
  }

  sandbox.stub(console, 'error')
  processVersionStub.satisfies.onCall(0).returns(true)
  processVersionStub.satisfies.onCall(1).returns(false)
  mockConfig.applications.returns(['my-app-name'])
  MockAgent.prototype.start.yields(null)

  const deps = {
    cache: {},
    logger: loggerMock,
    isOtelBridgeAvailable: () => true,
    configLoader: configMock,
    ProcessVersion: function ProcessVersionMock() {
      return processVersionStub
    },
    Agent: MockAgent,
    securityAgent: securityAgentMock,
    shimmer: createShimmerMock(sandbox),
    uninstrumented: { check: sandbox.stub() },
    API: ApiMock
  }

  ctx.nr = {
    sandbox,
    MockAgent,
    loggerMock,
    processVersionStub,
    mockConfig,
    configMock,
    securityAgentMock,
    ApiMock,
    deps,
    bootstrap: new Bootstrap(1, deps)
  }
}

test('loadAgent', async (t) => {
  t.beforeEach((ctx) => {
    const sandbox = sinon.createSandbox()
    const api = {}
    const BootstrapMock = sandbox.stub().returns({
      initialize: sandbox.stub().returns(api)
    })

    ctx.nr = {
      sandbox,
      api,
      BootstrapMock,
      loggerMock: createLoggerMock(sandbox)
    }
  })

  t.afterEach((ctx) => {
    ctx.nr.sandbox.restore()
  })

  await t.test('should record double load when NR_cache and agent exist on NR_cache', (t) => {
    const mockAgent = { recordSupportability: t.nr.sandbox.stub() }
    const cache = { __NR_cache: { agent: mockAgent } }
    const result = loadAgent(1, {
      cache,
      logger: t.nr.loggerMock,
      BootstrapClass: t.nr.BootstrapMock
    })

    assert.equal(result, cache.__NR_cache, 'should return the cached api')
    assert.equal(mockAgent.recordSupportability.callCount, 1, 'should record double load')
    assert.equal(mockAgent.recordSupportability.args[0][0], 'Agent/DoubleLoad')
    assert.equal(t.nr.loggerMock.warn.callCount, 1)
    assert.equal(t.nr.loggerMock.debug.callCount, 0)
    assert.equal(t.nr.BootstrapMock.callCount, 0, 'should not bootstrap again')
  })

  await t.test('should bootstrap the agent when nothing is cached', (t) => {
    const cache = {}
    const result = loadAgent(1, {
      cache,
      logger: t.nr.loggerMock,
      BootstrapClass: t.nr.BootstrapMock
    })

    assert.equal(result, t.nr.api, 'should return the initialized api')
    assert.equal(t.nr.BootstrapMock.callCount, 1)
    assert.ok(t.nr.BootstrapMock.calledWithNew())
    assert.deepEqual(t.nr.BootstrapMock.args[0], [1, { cache, logger: t.nr.loggerMock }])
  })
})

test('Node.js version checks', async (t) => {
  t.beforeEach(setup)

  t.afterEach((ctx) => {
    ctx.nr.sandbox.restore()
  })

  await t.test('should throw error if using an unsupported version of Node.js', (t) => {
    t.nr.processVersionStub.satisfies.onCall(0).returns(false)
    const api = t.nr.bootstrap.initialize()
    assert.equal(t.nr.loggerMock.error.callCount, 1, 'should log an error')
    assert.match(
      t.nr.loggerMock.error.args[0][0].message,
      /New Relic for Node.js requires a version of Node/
    )
    assert.equal(api.constructor.name, 'Stub')
  })

  await t.test('should log warning if using an odd version of node', (t) => {
    t.nr.processVersionStub.satisfies.onCall(1).returns(true)
    t.nr.configMock.getOrCreateInstance.returns({ agent_enabled: false })
    t.nr.bootstrap.initialize()
    assert.equal(t.nr.loggerMock.warn.callCount, 1, 'should log a warning')
    assert.match(
      t.nr.loggerMock.warn.args[0][0],
      /New Relic for Node\.js.*has not been tested on Node/
    )
  })
})

test('startup gating', async (t) => {
  t.beforeEach(setup)

  t.afterEach((ctx) => {
    ctx.nr.sandbox.restore()
  })

  await t.test('should use stub api if agent_enabled is false', (t) => {
    t.nr.configMock.getOrCreateInstance.returns({ agent_enabled: false })
    const api = t.nr.bootstrap.initialize()
    assert.equal(t.nr.loggerMock.info.callCount, 2, 'should log info logs')
    assert.equal(t.nr.loggerMock.info.args[1][0], 'Module disabled in configuration. Not starting.')
    assert.equal(api.constructor.name, 'Stub')
  })

  await t.test('should log warning if not in main thread and make a stub api', (t) => {
    const bootstrap = new Bootstrap(1, { ...t.nr.deps, isMainThread: false })
    const api = bootstrap.initialize()
    assert.equal(t.nr.loggerMock.warn.callCount, 1)
    assert.equal(
      t.nr.loggerMock.warn.args[0][0],
      'New Relic for Node.js in worker_threads is not officially supported. Not starting! To bypass this, set `config.worker_threads.enabled` to true in configuration.'
    )
    assert.equal(api.agent, undefined, 'should not initialize an agent')
    assert.equal(api.constructor.name, 'Stub')
  })

  await t.test(
    'should log warning if not in main thread and worker_threads.enabled is true and init agent',
    (t) => {
      t.nr.mockConfig.worker_threads.enabled = true
      const bootstrap = new Bootstrap(1, { ...t.nr.deps, isMainThread: false })
      const api = bootstrap.initialize()
      assert.equal(t.nr.loggerMock.warn.callCount, 1)
      assert.equal(
        t.nr.loggerMock.warn.args[0][0],
        'Attempting to load agent in worker thread. This is not officially supported. Use at your own risk.'
      )
      assert.ok(api.agent instanceof t.nr.MockAgent, 'should initialize an agent')
      assert.ok(api instanceof t.nr.ApiMock)
    }
  )
})

test('logger finalization', async (t) => {
  t.beforeEach(setup)

  t.afterEach((ctx) => {
    ctx.nr.sandbox.restore()
  })

  await t.test('should apply the loaded config to the logger', (t) => {
    const { loggerMock, mockConfig } = t.nr
    t.nr.bootstrap.initialize()

    assert.equal(loggerMock.applyAgentConfig.callCount, 1)
    assert.equal(loggerMock.applyAgentConfig.args[0][0], mockConfig)
  })

  await t.test('should send logs to stderr when bootstrap fails before loading config', (t) => {
    const { loggerMock } = t.nr
    t.nr.processVersionStub.satisfies.onCall(0).returns(false)
    t.nr.bootstrap.initialize()

    assert.equal(t.nr.configMock.getOrCreateInstance.callCount, 0, 'should not load config')
    assert.equal(loggerMock.applyAgentConfig.callCount, 1)
    assert.deepStrictEqual(
      loggerMock.applyAgentConfig.args[0][0],
      { logging: { filepath: 'stderr' } }
    )
    assert.equal(loggerMock.error.callCount, 1, 'should log the error')
    assert.ok(
      loggerMock.applyAgentConfig.firstCall.calledBefore(loggerMock.error.firstCall),
      'should finalize the logger before logging the error'
    )
  })

  await t.test('should send logs to stderr when applying the config fails', (t) => {
    const { loggerMock, mockConfig } = t.nr
    const error = new Error('apply failed')
    loggerMock.applyAgentConfig.onFirstCall().throws(error)
    t.nr.bootstrap.initialize()

    assert.equal(loggerMock.applyAgentConfig.callCount, 2)
    assert.equal(loggerMock.applyAgentConfig.args[0][0], mockConfig)
    assert.deepStrictEqual(
      loggerMock.applyAgentConfig.args[1][0],
      { logging: { filepath: 'stderr' } }
    )
    assert.equal(loggerMock.error.callCount, 1, 'should log the error')
    assert.equal(loggerMock.error.args[0][0], error)
  })

  await t.test('should keep the configured destination when bootstrap fails afterwards', (t) => {
    const { loggerMock, mockConfig } = t.nr
    mockConfig.applications.returns([])
    t.nr.sandbox.stub(HealthReporter.prototype, 'setStatus')
    t.nr.bootstrap.initialize()

    assert.equal(loggerMock.error.callCount, 1, 'should log the error')
    assert.equal(loggerMock.applyAgentConfig.callCount, 1, 'should not finalize again')
    assert.equal(loggerMock.applyAgentConfig.args[0][0], mockConfig)
  })

  await t.test('should apply the config before logging that the agent is not starting', (t) => {
    const { loggerMock } = t.nr
    t.nr.configMock.getOrCreateInstance.returns({ agent_enabled: false, logging: {} })
    t.nr.bootstrap.initialize()

    const disabledLog = loggerMock.info
      .getCalls()
      .find((call) => call.args[0] === 'Module disabled in configuration. Not starting.')
    assert.ok(disabledLog, 'should log that the agent is disabled')
    assert.ok(
      loggerMock.applyAgentConfig.firstCall.calledBefore(disabledLog),
      'should finalize the logger first'
    )
  })
})

test('agent creation', async (t) => {
  t.beforeEach((ctx) => {
    setup(ctx)
    ctx.nr.setStatus = ctx.nr.sandbox.stub(HealthReporter.prototype, 'setStatus')
  })

  t.afterEach((ctx) => {
    ctx.nr.sandbox.restore()
  })

  await t.test('should log warning when logging diagnostics is enabled', (t) => {
    t.nr.mockConfig.logging.diagnostics = true
    t.nr.bootstrap.initialize()
    assert.equal(
      t.nr.loggerMock.warn.args[0][0],
      'Diagnostics logging is enabled, this may cause significant overhead.'
    )
  })

  await t.test('should throw error is app name is not set in config', (t) => {
    t.nr.mockConfig.applications.returns([])
    const api = t.nr.bootstrap.initialize()
    assert.equal(t.nr.setStatus.callCount, 1)
    assert.equal(t.nr.setStatus.args[0][0], HealthReporter.STATUS_MISSING_APP_NAME)
    assert.equal(t.nr.loggerMock.error.callCount, 1, 'should log an error')
    assert.match(
      t.nr.loggerMock.error.args[0][0].message,
      /New Relic requires that you name this application!/
    )
    assert.equal(api.constructor.name, 'Stub')
  })

  await t.test('should log error if agent startup failed', (t) => {
    const err = new Error('agent start failed')
    t.nr.MockAgent.prototype.start.yields(err)
    t.nr.bootstrap.initialize()
    assert.equal(t.nr.setStatus.callCount, 1)
    assert.equal(t.nr.setStatus.args[0][0], HealthReporter.STATUS_INTERNAL_UNEXPECTED_ERROR)
    assert.equal(t.nr.loggerMock.error.callCount, 1, 'should log a startup error')
    assert.equal(t.nr.loggerMock.error.args[0][0], err)
    assert.equal(
      t.nr.loggerMock.error.args[0][1],
      'New Relic for Node.js halted startup due to an error:'
    )
  })
})

test('startup metrics', async (t) => {
  t.beforeEach(setup)

  t.afterEach((ctx) => {
    ctx.nr.sandbox.restore()
  })

  await t.test('should record supportability metrics and startup durations', (t) => {
    const uptime = t.nr.sandbox.stub(process, 'uptime').returns(1.5)
    const api = t.nr.bootstrap.initialize()
    const version = /^v(\d+)/.exec(process.version)
    const calls = api.agent.recordSupportability.args

    assert.deepEqual(calls, [
      [`Nodejs/Version/${version[1]}`],
      ['Nodejs/FeatureFlag/flag_1/enabled'],
      ['Nodejs/FeatureFlag/flag_2/disabled'],
      ['Nodejs/Instrumentation/foo/disabled'],
      ['Nodejs/Instrumentation/bar/disabled'],
      ['Nodejs/Application/Opening/Duration', 1],
      ['Nodejs/Application/Initialization/Duration', 0.5]
    ])

    uptime.returns(3.25)
    api.agent.emit('started')
    assert.equal(calls.length, 8)
    assert.deepEqual(calls[7], ['Nodejs/Application/Registration/Duration', 2.25])
    assert.equal(t.nr.loggerMock.debug.callCount, 6, 'should log 6 debug messages')
  })
})

test('API initialization', async (t) => {
  t.beforeEach(setup)

  t.afterEach((ctx) => {
    ctx.nr.sandbox.restore()
  })

  await t.test('should set api on the injected cache', (t) => {
    const api = t.nr.bootstrap.initialize()
    assert.equal(t.nr.deps.cache.__NR_cache, api)
    assert.ok(api instanceof t.nr.ApiMock)
  })

  await t.test('should not start the security agent by default', (t) => {
    t.nr.bootstrap.initialize()
    assert.equal(t.nr.securityAgentMock.start.callCount, 0, 'should not register security agent')
  })

  await t.test('should load k2 agent if config.security.agent.enabled', (t) => {
    t.nr.mockConfig.security.agent.enabled = true
    const api = t.nr.bootstrap.initialize()
    assert.equal(t.nr.securityAgentMock.start.callCount, 1, 'should register security agent')
    assert.equal(
      t.nr.securityAgentMock.start.args[0][0],
      api,
      'should call start on security agent with proper args'
    )
  })
})
