/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

// Our agent instruments Node.js core modules that the agent itself needs to
// use. But we don't want the agent usage of core modules to be included in
// traces. So we perform this side effect load in order to prime the cache
// with unpatched instances.
require('./lib/util/unwrapped-core')

// TODO: HealthReporter is only used for its exported constants. But maybe
// it should still be an injected dep?
const HealthReporter = require('./lib/health-reporter.js')
const NAMES = require('./lib/metrics/names.js')

const workerThreads = require('node:worker_threads')

class Bootstrap {
  #agent
  #logger
  // Whether the logger has been given its final configuration and destination.
  #loggerFinalized = false

  // State.
  #cache
  #isMainThread
  #preAgentTime
  #pkgJSON

  // Injected functions.
  #findStartupBlockers
  #isOtelBridgeAvailable
  #ProcessVersion

  // Injected modules. These are loaded lazily, at the point of use, when
  // not provided.
  #Agent
  #API
  #configLoader
  #securityAgent
  #shimmer
  #uninstrumented

  /**
   * Prepares the agent bootstrap process. Every dependency is optional and
   * falls back to the agent's own implementation. The `configLoader`,
   * `Agent`, `securityAgent`, `shimmer`, `uninstrumented`, and `API`
   * defaults are not loaded until they are needed during initialization.
   *
   * @param {number} timeBeforeBootstrapStart The number of seconds the
   * process had been running before the bootstrap process started. This is
   * used to calculate startup timing metrics.
   * @param {object} [deps] Optional dependencies.
   * @param {object} [deps.cache] The object the public API instance is
   * cached on. Defaults to `require.cache`.
   * @param {boolean} [deps.isMainThread] Whether the agent is being loaded on
   * the main thread. Defaults to the value provided by `node:worker_threads`.
   * @param {AgentLogger} [deps.logger] The logger to use.
   * @param {Function} [deps.findStartupBlockers] Function used to determine
   * if the configuration prevents the agent from starting.
   * @param {Function} [deps.isOtelBridgeAvailable] Function used to determine
   * if the OpenTelemetry bridge packages are installed.
   * @param {object} [deps.configLoader] Object whose `getOrCreateInstance`
   * method returns the agent configuration.
   * @param {Function} [deps.ProcessVersion] Class used to check the Node.js
   * version of the running process.
   * @param {Function} [deps.Agent] Class used to create the agent instance.
   * @param {object} [deps.securityAgent] Object whose `start` method starts
   * the security agent with the public API instance.
   * @param {object} [deps.shimmer] Module used to register the agent's
   * instrumentation.
   * @param {object} [deps.uninstrumented] Module used to warn about modules
   * that were loaded before the agent.
   * @param {Function} [deps.API] Class used to create the public API instance
   * when an agent is created.
   */
  constructor(
    timeBeforeBootstrapStart,
    {
      cache = require.cache,
      isMainThread = workerThreads.isMainThread,
      logger,
      findStartupBlockers,
      isOtelBridgeAvailable,
      configLoader,
      ProcessVersion,
      Agent,
      securityAgent,
      shimmer,
      uninstrumented,
      API
    } = {}
  ) {
    this.#preAgentTime = timeBeforeBootstrapStart
    this.#pkgJSON = require('./package.json')

    this.#cache = cache
    this.#isMainThread = isMainThread
    this.#logger = logger ?? require('./lib/logger.js')
    this.#findStartupBlockers = findStartupBlockers ??
      require('./lib/config/find-startup-blockers.js')
    this.#isOtelBridgeAvailable = isOtelBridgeAvailable ??
      require('./lib/otel/bridge-available.js').isOtelBridgeAvailable
    this.#ProcessVersion = ProcessVersion ??
      require('./lib/util/process-version.js')

    this.#Agent = Agent
    this.#configLoader = configLoader
    this.#securityAgent = securityAgent
    this.#shimmer = shimmer
    this.#uninstrumented = uninstrumented
    this.#API = API

    this.#logger.info(
      'Using New Relic for Node.js. Agent version: %s; Node version: %s.',
      this.#pkgJSON.version,
      process.version
    )
  }

  /**
   * The true entrypoint for the New Relic agent. It loads up the actual
   * instrumentation agent and assigns the public API as the ultimate
   * export returned to the user.
   *
   * When successful, `require.cache.__NR_cache` (or whatever cache object was
   * provided at construction) will have the public API instance assigned to it
   * as a side effect.
   *
   * @returns {API} Instance of the public API.
   */
  initialize() {
    this.#logger.debug('Loading agent from %s', __dirname)
    const psemver = new this.#ProcessVersion({ logger: this.#logger })

    try {
      this.#logger.debug(
        'Process was running %s seconds before agent was loaded.',
        this.#preAgentTime
      )

      if (psemver.satisfies(this.#pkgJSON.engines.node) === false) {
        throw Error(
          `New Relic for Node.js requires a version of Node ${this.#pkgJSON.engines.node}. \n` +
          `Please upgrade from your current Node version: ${process.version}. Not starting!`
        )
      }

      // TODO: Update this check when Node v27 support is added
      if (psemver.satisfies('>=27.0.0') === true) {
        this.#logger.warn(
          'New Relic for Node.js %s has not been tested on Node.js %s. Please ' +
          'update the agent or downgrade your version of Node.js',
          this.#pkgJSON.version,
          process.version
        )
      }

      this.#logger.debug('Current working directory at module load is %s.', process.cwd())
      this.#logger.debug('Process title is %s.', process.title)

      // execArgv happens before the script name but after the original executable name
      // https://nodejs.org/api/process.html#process_process_execargv
      const cliArgs = [
        process.argv[0],
        ...process.execArgv,
        ...process.argv.slice(1)
      ]

      this.#logger.debug('Application was invoked as %s', cliArgs.join(' '))

      // The configuration loader is imported lazily during the bootstrap
      // process because it has a lot of side effects that are relied upon
      // for proper agent bootstrapping.
      const configLoader = this.#configLoader ?? require('./lib/config/index.js')
      const config = configLoader.getOrCreateInstance()

      this.#logger.applyAgentConfig(config)
      this.#loggerFinalized = true

      if (!config.agent_enabled) {
        this.#logger.info('Module disabled in configuration. Not starting.')
      } else if (!config.worker_threads.enabled && !this.#isMainThread) {
        this.#logger.warn(
          'New Relic for Node.js in worker_threads is not officially supported. Not starting! To bypass this, set `config.worker_threads.enabled` to true in configuration.'
        )
      } else if (
        this.#findStartupBlockers(config, 'opentelemetry', {
          otelBridgeAvailable: this.#isOtelBridgeAvailable(__filename)
        }).length > 0
      ) {
        this.#logger.warn(
          'OpenTelemetry bridge enabled, but packages are missing. Not starting!'
        )
      } else {
        if (!this.#isMainThread && config.worker_threads.enabled) {
          this.#logger.warn(
            'Attempting to load agent in worker thread. This is not officially supported. Use at your own risk.'
          )
        }
        this.#agent = this.#createAgent(config)
        this.#addStartupMetrics()
      }
    } catch (error) {
      this.#finalizeLoggerOnFailure()
      const message = 'New Relic for Node.js was unable to bootstrap itself due to an error:'
      this.#logger.error(error, message)

      console.error(message)
      console.error(error.stack)
    }

    const api = this.#initApi()

    // If we loaded an agent, record a startup time for the agent.
    // NOTE: Metrics are recorded in seconds.
    if (this.#agent) {
      const agent = this.#agent
      const startTime = this.#preAgentTime
      agent.recordSupportability(
        'Nodejs/Application/Opening/Duration',
        startTime
      )
      agent.recordSupportability(
        'Nodejs/Application/Initialization/Duration',
        process.uptime() - startTime
      )
      agent.once('started', function timeAgentStart() {
        agent.recordSupportability(
          'Nodejs/Application/Registration/Duration',
          process.uptime() - startTime
        )
      })

      if (agent.config.security.agent.enabled) {
        const securityAgent = this.#securityAgent ?? require('@newrelic/security-agent')
        securityAgent.start(api)
      }
    }

    return api
  }

  #addStartupMetrics() {
    this.#recordLoaderMetrics()
    this.#recordNodeVersionMetric()
    this.#recordFeatureFlagMetrics()
    this.#recordSourceMapMetric()
    this.#recordDisabledPackagesMetrics()
  }

  #createAgent(config) {
    /* Only load the rest of the module if configuration is available and the
     * configurator didn't throw.
     *
     * The agent must be a singleton, or else module loading will be patched
     * multiple times, with undefined results. New Relic's instrumentation
     * can't be enabled or disabled without an application restart.
     */
    const Agent = this.#Agent ?? require('./lib/agent.js')
    const agent = new Agent(config)

    if (config.logging.diagnostics) {
      this.#logger.warn(
        'Diagnostics logging is enabled, this may cause significant overhead.'
      )
    }

    const appNameBlockers = this.#findStartupBlockers(config, 'app_name')
    if (appNameBlockers.length > 0) {
      const message =
        'New Relic requires that you name this application!\n' +
        'Set app_name in your newrelic.js or newrelic.cjs file or set environment variable\n' +
        'NEW_RELIC_APP_NAME. Not starting!'
      agent.healthReporter.setStatus(HealthReporter.STATUS_MISSING_APP_NAME)
      throw new Error(message)
    }

    const shimmer = this.#shimmer ?? require('./lib/shimmer.js')
    shimmer.bootstrapInstrumentation(agent)

    // Check for already loaded modules and warn about them.
    const uninstrumented = this.#uninstrumented ?? require('./lib/uninstrumented.js')
    uninstrumented.check(shimmer.registeredInstrumentations)
    shimmer.registerHooks(agent)

    {
      const logger = this.#logger
      agent.start(function afterStart(error) {
        if (error) {
          agent.healthReporter.setStatus(HealthReporter.STATUS_INTERNAL_UNEXPECTED_ERROR)
          const errorMessage = 'New Relic for Node.js halted startup due to an error:'
          logger.error(error, errorMessage)

          console.error(errorMessage)
          console.error(error.stack)

          return
        }

        logger.debug('New Relic for Node.js is connected to New Relic.')
      })
    }

    return agent
  }

  /**
   * Sends the logs to `stderr` when bootstrapping fails before the logger has
   * been given its final configuration, e.g. on an unsupported Node.js
   * version. Otherwise, the logs collected so far, and the failure itself,
   * would stay queued and never be written.
   */
  #finalizeLoggerOnFailure() {
    if (this.#loggerFinalized === true) {
      return
    }
    this.#logger.applyAgentConfig({ logging: { filepath: 'stderr' } })
    this.#loggerFinalized = true
  }

  #initApi() {
    const API = this.#agent != null
      ? this.#API ?? require('./api.js')
      : require('./stub_api.js')
    const api = new API(this.#agent)
    this.#cache.__NR_cache = api
    return api
  }

  /**
   * Records supportability metrics for disabled instrumentation packages.
   */
  #recordDisabledPackagesMetrics() {
    for (const [pkg, config] of Object.entries(this.#agent.config.instrumentation)) {
      if (config.enabled === false) {
        this.#agent.recordSupportability(`Nodejs/Instrumentation/${pkg}/disabled`)
      }
    }
  }

  /**
   * Records all the feature flags configured and if they are enabled/disabled.
   */
  #recordFeatureFlagMetrics() {
    // TODO: inject dependency?
    const featureFlags = require('#agentlib/feature-flags.js').prerelease
    const configFlags = Object.keys(this.#agent.config.feature_flag)
    for (let i = 0; i < configFlags.length; ++i) {
      const flag = configFlags[i]
      const enabled = this.#agent.config.feature_flag[flag]

      if (enabled !== featureFlags[flag]) {
        this.#agent.recordSupportability(
          'Nodejs/FeatureFlag/' + flag + '/' + (enabled ? 'enabled' : 'disabled')
        )
      }
    }
  }

  /**
   * Determines if an execArgv entry is an ESM loader flag pointing at the agent's
   * ESM loader. Supports both the space separated (`--import newrelic/esm-loader.mjs`)
   * and equals (`--import=newrelic/esm-loader.mjs`) forms.
   * @param {string} arg The current `process.execArgv` entry.
   * @param {string} [next] The entry following `arg`.
   * @returns {boolean} True if the flag loads `newrelic/esm-loader.mjs`.
   */
  #isAgentEsmLoader(arg, next) {
    const flags = ['--loader', '--experimental-loader', '--import']
    const eq = arg.indexOf('=')
    if (eq === -1) {
      return flags.includes(arg) && next === 'newrelic/esm-loader.mjs'
    }
    return flags.includes(arg.slice(0, eq)) && arg.slice(eq + 1) === 'newrelic/esm-loader.mjs'
  }

  /**
   * Determines if an execArgv entry preloads the agent via `-r newrelic`,
   * `--require newrelic`, or `--require=newrelic`. Node rejects `-r=newrelic`,
   * so that form is not handled.
   * @param {string} arg The current `process.execArgv` entry.
   * @param {string} [next] The entry following `arg`.
   * @returns {boolean} True if the flag preloads `newrelic`.
   */
  #isAgentPreload(arg, next) {
    if (arg === '--require=newrelic') {
      return true
    }
    return (arg === '-r' || arg === '--require') && next === 'newrelic'
  }

  /**
   * Splits the `NODE_OPTIONS` environment variable into individual arguments.
   * Node separates entries on whitespace and allows double quotes to group a
   * value that contains spaces.
   * @returns {string[]} The arguments found in `NODE_OPTIONS`.
   */
  #getNodeOptionsArgs() {
    const options = process.env.NODE_OPTIONS ?? ''
    const tokens = options.match(/"(?:\\.|[^"\\])*"|\S+/g) ?? []
    return tokens.map((token) => token.replace(/^"(.*)"$/, '$1'))
  }

  /**
   * Used to determine how the agent is getting loaded:
   *  1. -r newrelic (or --require newrelic / --require=newrelic)
   *  2. --import( or --loader/--experimental-loader) newrelic/esm-loader.mjs
   *  3. require('newrelic')
   *
   *  Then a supportability metric is loaded to decide.
   */
  #recordLoaderMetrics() {
    let isDashR = false

    const metrics = this.#agent.metrics
    // Node applies NODE_OPTIONS before the command line flags.
    const args = [...this.#getNodeOptionsArgs(), ...process.execArgv]
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]
      const value = args[i + 1]
      if (this.#isAgentPreload(arg, value)) {
        metrics.getOrCreateMetric(NAMES.FEATURES.CJS.PRELOAD).incrementCallCount()
        isDashR = true
      } else if (this.#isAgentEsmLoader(arg, value)) {
        metrics.getOrCreateMetric(NAMES.FEATURES.ESM.LOADER).incrementCallCount()
      }
    }

    if (isDashR === false) {
      metrics.getOrCreateMetric(NAMES.FEATURES.CJS.REQUIRE).incrementCallCount()
    }
  }

  /**
   * Records the major version of the Node.js runtime
   * TODO: As new versions come out, make sure to update Angler metrics.
   */
  #recordNodeVersionMetric() {
    const nodeMajor = /^v?(\d+)/.exec(process.version)
    const version = (nodeMajor && nodeMajor[1]) || 'unknown'
    this.#agent.recordSupportability(`Nodejs/Version/${version}`)
  }

  /**
   * Checks to see if `--enable-source-maps` is being used and logs a
   * supportability metric.
   */
  #recordSourceMapMetric() {
    const isSourceMapsEnabled = process.execArgv.includes('--enable-source-maps')
    if (isSourceMapsEnabled === true) {
      this.#agent.metrics.getOrCreateMetric(
        NAMES.FEATURES.SOURCE_MAPS
      ).incrementCallCount()
    }
  }
}

/**
 * Helper function to initiate the bootstrapping process. Also guards against
 * multiple agent loads by inspecting the cache and acting upon it.
 *
 * @param {number} timeBeforeBootstrapStart Represents how long the application
 * has been running prior to the agent bootstrap process starting. This is
 * used to calculate startup timing metrics.
 * @param {object} [deps] Optional dependencies.
 * @param {object} [deps.cache] Represents the module require cache. This is
 * used to determine if the agent has already been bootstrapped or not.
 * @param {AgentLogger} [deps.logger] Logger instance.
 * @param {Bootstrap} [deps.BootstrapClass] The `Bootstrap` class to use.
 *
 * @returns {API} The public API instance.
 */
function loadAgent(
  timeBeforeBootstrapStart,
  {
    cache = require.cache,
    logger = require('./lib/logger.js'),
    BootstrapClass = Bootstrap,
  } = {}
) {
  if (cache.__NR_cache) {
    logger.warn(
      'Attempting to load a second copy of newrelic from %s, using cache instead',
      __dirname
    )
    cache.__NR_cache.agent?.recordSupportability('Agent/DoubleLoad')
    return cache.__NR_cache
  }
  return new BootstrapClass(
    timeBeforeBootstrapStart ?? process.uptime(),
    { cache, logger }
  ).initialize()
}

module.exports = {
  Bootstrap,
  loadAgent
}
