/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const errorHelper = require('../errors/helper')
const hashes = require('../util/hashes')
const defaultLogger = require('../logger').child({ component: 'transaction' })
const Metrics = require('../metrics')
const NAMES = require('../metrics/names')
const NameState = require('./name-state')
const Timer = require('../timer')
const Trace = require('./trace')
const synthetics = require('../synthetics')
const urltils = require('../util/urltils')
const TraceContext = require('./tracecontext').TraceContext
const Logs = require('./logs')
const IncomingPayload = require('./distributed-trace/incoming-payload.js')
const OutgoingPayload = require('./distributed-trace/outgoing-payload.js')
const { PayloadData } = require('./distributed-trace/payload.js')
const OutgoingPayloadStub = OutgoingPayload.Stub
const PartialTrace = require('./trace/partial-trace.js')
const Type = require('./type.js')
const Transport = require('./distributed-trace/transport.js')
const headerAttributes = require('../header-attributes')
const headerProcessing = require('../header-processing')
const QUERY_PARAMS_PATH = 'request.parameters.'
const ROUTE_PARAMS_PREFIX = 'request.parameters.route.'

/*
 *
 * CONSTANTS
 *
 */
const DESTS = require('../config/attribute-filter').DESTINATIONS
const FROM_MILLIS = 1e-3
const TYPE_METRICS = {
  web: NAMES.WEB.RESPONSE_TIME,
  bg: NAMES.OTHER_TRANSACTION.RESPONSE_TIME,
  message: NAMES.OTHER_TRANSACTION.MESSAGE
}

const TRACE_CONTEXT_PARENT_HEADER = 'traceparent'
const TRACE_CONTEXT_STATE_HEADER = 'tracestate'
const NEWRELIC_TRACE_HEADER = 'newrelic'

const MULTIPLE_INSERT_MESSAGE =
  'insertDistributedTraceHeaders called on headers object that already contains ' +
  "distributed trace data. These may be overwritten. traceparent? '%s', newrelic? '%s'."

const PARTIAL_TYPES = {
  REDUCED: 'reduced',
  ESSENTIAL: 'essential',
  COMPACT: 'compact'
}

class Transaction {
  static DESTINATIONS = DESTS
  static PARTIAL_TYPES = PARTIAL_TYPES
  static TRACE_CONTEXT_PARENT_HEADER = TRACE_CONTEXT_PARENT_HEADER
  static TYPES = Type

  #logger
  // Backing field for the lazily-generated `traceId`. Left null until first
  // read (or an explicit set) so transactions that never read it don't pay the
  // id-generation cost.
  #traceId

  /**
   * A storage field for `baggage` header values that should be propagated
   * during the current transaction.
   *
   * @type {string[]}
   */
  #baggage = []

  /**
   * Encapsulates trace metrics and the trace segment for a single agent
   * transaction.
   *
   * @param {Agent} agent The current agent instance.
   * @param {string} [traceId] Specify the trace identifier of the transaction.
   * This is used in OTEL bridge mode to ensure the trace id is the same as
   * the OTEL span's.
   * @param {object} [dependencies] Injected dependencies.
   * @param {AgentLogger} [dependencies.logger] A logger instance.
   *
   * @throws {Error} if an agent instance is not provided.
   *
   * @fires Agent#transactionStarted
   */
  constructor(agent, traceId, { logger = defaultLogger } = {}) {
    if (!agent) {
      throw new Error('every transaction must be bound to the agent')
    }

    this.#logger = logger
    this.agent = agent
    this.metrics = new Metrics(agent.config.apdex_t, agent.mapper, agent.metricNameNormalizer)

    ++agent.activeTransactions

    this.numSegments = 0
    this.id = hashes.makeId(16)

    this.trace = new Trace(this)
    this.exceptions = []
    this.userErrors = []
    this.timer = new Timer()
    this.timer.begin()

    this._recorders = []
    this._intrinsicAttributes = Object.create(null)
    this._partialName = null

    // If handledExternally is set to true the transaction will not end
    // automatically, instead it should be ended by user code.
    this.handledExternally = false

    this.error = null
    this.forceIgnore = null
    this.forceName = null
    this.ignore = false
    this.name = null
    this.nameState = new NameState(null, null, null, null)
    this.queueTime = 0
    this.statusCode = null
    this.syntheticsHeader = null
    this.syntheticsInfoHeader = null
    this.syntheticsData = null
    this.syntheticsInfoData = null
    this.url = null
    this.verb = null
    this.baseSegment = null
    this.type = Type.WEB
    // DT fields
    this.parentId = null
    this.parentType = null
    this.parentApp = null
    this.parentAcct = null
    this.parentTransportType = null
    this.parentTransportDuration = null
    this.#traceId = traceId || null
    this.parentSpanId = null
    this.isDistributedTrace = null
    this.acceptedDistributedTrace = null

    // Lazy evaluate the priority and sampling in case we end up accepting a payload.
    this.priority = null
    this.sampled = null
    this.traceContext = new TraceContext(this)
    this.logs = new Logs(agent)
    this.ignoreApdex = false
    // flag used to create partial trace when transaction ends
    this.partialType = null
    // partial trace is created when transaction ends and if transaction is partialType
    this.partialTrace = null

    agent.emit('transactionStarted', this)
  }

  get traceId() {
    if (this.#traceId === null) {
      this.#traceId = hashes.makeId(32)
    }
    return this.#traceId
  }

  set traceId(val) {
    this.#traceId = val
  }

  /**
   * Cleans up references that will not be used later for processing such as
   * transaction traces.
   *
   * Errors won't be needed for later processing but can contain extra details we
   * don't want to hold in memory. Particularly, axios errors can result in indirect
   * references to promises which will prevent them from being destroyed and result
   * in a memory leak. This is due to the TraceSegment not getting removed from the
   * async-hooks segmentMap because 'destroy' never fires.
   */
  #cleanUnneededReferences() {
    this.userErrors = null
    this.exceptions = null
  }

  #copyNameToActiveSpan(name) {
    const spanContext = this.agent.tracer.getSpanContext()
    if (!spanContext) {
      this.#logger.trace(
        'Span context not available, not adding transaction.name attribute for %s',
        name
      )
      return
    }

    spanContext.addIntrinsicAttribute('transaction.name', name)
  }

  /**
   * Creates a distributed trace payload utilizing the information present
   * in the current transaction. Used internally when adding distributed
   * trace header to the transaction.
   *
   * @returns {OutgoingPayload|OutgoingPayloadStub} The distributed trace
   * payload, or a stub when distributed tracing is not adequately configured.
   */
  #createDistributedTracePayload() {
    const config = this.agent.config
    const accountId = config.account_id
    const appId = config.primary_application_id
    const distTraceEnabled = config.distributed_tracing.enabled

    if (!accountId || !appId || !distTraceEnabled) {
      this.#logger.debug(
        'Invalid configuration for distributed trace payload ' +
        '(distributed_tracing.enabled: %s, account_id: %s, application_id: %s) ' +
        'in transaction %s',
        distTraceEnabled,
        accountId,
        appId,
        this.id
      )

      return new OutgoingPayloadStub()
    }

    const currSegment = this.agent.tracer.getSegment()
    const data = new PayloadData({
      accountId,
      appId,
      type: PayloadData.TYPE_APP,
      transactionId: this.id,
      traceId: this.traceId,
      priority: this.priority,
      sampled: this.sampled,
      timestamp: Date.now()
    })

    if (config.span_events.enabled && this.sampled && currSegment) {
      data.guid = currSegment.id
    }

    if (config.trusted_account_key && config.trusted_account_key !== accountId) {
      data.trustKey = config.trusted_account_key
    }

    this.isDistributedTrace = true
    this.agent.recordSupportability('DistributedTrace/CreatePayload/Success')

    return new OutgoingPayload(data)
  }

  /**
   * Add the error information to the current segment and add the segment ID as
   * an attribute onto the exception.
   *
   * @param {Exception} exception The exception object to be collected.
   * @param {TraceSegment} segment The segment to which the exception is linked.
   */
  #linkExceptionToSegment(exception, segment) {
    segment = segment || this.agent.tracer.getSegment()
    if (!segment) {
      return
    }

    const spanContext = segment.getSpanContext()
    if (spanContext) {
      // Exception attributes will be added to span unless transaction
      // status code has been ignored. Last error wins.
      const config = this.agent.config
      const details = exception.getErrorDetails(config)
      spanContext.setError(details)
    }

    // Add the span/segment ID to the exception as agent attributes
    exception.agentAttributes.spanId = segment.id
  }

  /**
   * Derive the transaction partial name from `this.url` and `this.statusCode`.
   *
   * @returns {object} An object with the derived partial name in `value` and a
   * boolean flag in `ignore`.
   */
  #partialNameFromUri() {
    const scrubbedUrl = this.url
    const status = this.statusCode

    // 0. If there is a name in the name-state stack, use it.
    let partialName = this._partialName
    let ignore = false
    if (!this.nameState.isEmpty()) {
      partialName = this.nameState.getFullName()
    }

    // 1. name set by the api
    if (this.forceName !== null) {
      partialName = this.forceName
    }

    // 2. user normalization rules (set in configuration) can override transaction
    // naming from API
    const userNormalized = this.#runUserNamingRules(scrubbedUrl)
    ignore = ignore || userNormalized.ignore
    if (userNormalized.matched) {
      partialName = userNormalized.value
    }

    // 3. URL normalization rules (sent by server).
    // Nothing has already set a name for this transaction, so normalize and
    // potentially apply the URL backstop now. Only do so if no user rules matched.
    if (!partialName) {
      // avoid polluting root path when 404
      const statusName = this.nameState.getStatusName(status)
      if (statusName) {
        partialName = statusName
      } else {
        const normalized = this.agent.urlNormalizer.normalize(scrubbedUrl)
        ignore = ignore || normalized.ignore
        partialName = normalized.value
      }
    }

    return {
      ignore,
      value: partialName
    }
  }

  /**
   * Executes the user and server provided naming rules to clean up the given
   * url.
   *
   * @param {string} requestUrl The URL to normalize.
   * @returns {object} The normalization results after running user and server
   * rules.
   */
  #runUserNamingRules(requestUrl) {
    // 1. user normalization rules (set in configuration)
    const normalized = this.agent.userNormalizer.normalize(requestUrl)
    if (normalized.matched) {
      // After applying user naming rule, apply server-side sent rules to
      // further squash possible MGIs
      const serverNormalized = this.agent.urlNormalizer.normalize(normalized.value)
      if (serverNormalized.ignore) {
        normalized.ignore = true
      }
      if (serverNormalized.matched) {
        // NAMES.NORMALIZED is prepended by the sever rule normalizer
        normalized.value = serverNormalized.value
      } else {
        normalized.value = NAMES.NORMALIZED + normalized.value
      }
    }
    return normalized
  }

  /**
   * Inspects the provided headers object for any available baggage headers.
   * When found, collects each header on the transaction so that they can
   * be attached to any subsequent outgoing transactions.
   *
   * @param {object} headers Standard core _distinct_ headers object.
   */
  acceptBaggage(headers) {
    if (headers == null || typeof headers !== 'object') {
      this.#logger.trace(
        { transactionId: this.id },
        'Not accepting baggage headers due to headers not being an object.'
      )
      return
    }

    if (!headers.baggage || headers.baggage.length === 0) {
      this.#logger.trace(
        { transactionId: this.id },
        'Skipping baggage propagation because no headers are present.'
      )
      return
    }

    try {
      // TODO: message brokers, e.g. SQS, may have a singular baggage header
      // to propagate.
      Array.prototype.push.apply(this.#baggage, headers.baggage)
    } catch (error) {
      this.#logger.trace(error, 'Failed to accept baggage for transaction %s', this.id)
      this.agent.recordSupportability('Baggage/Accept/Exception')
      return
    }

    this.agent.recordSupportability('Baggage/Accept/Success')
  }

  /**
   * Parses incoming headers for distributed trace information and applies
   * the results to the current transaction. W3C TraceContext format is
   * preferred over the New Relic DT format. New Relic DT format will be used if
   * no `traceparent` header is found.
   *
   * @param {string} transportType The transport type that delivered the trace.
   * @param {object} headers Headers to search for supported trace formats.
   * Keys must be lowercase.
   */
  acceptDistributedTraceHeaders(transportType, headers) {
    if (headers == null || typeof headers !== 'object') {
      this.#logger.trace(
        'Ignoring distributed trace headers for transaction %s. Headers not passed in as object.',
        this.id
      )
      return
    }

    const transport = Transport.isValid(transportType) ? transportType : Transport.UNKNOWN

    // assumes header keys already lowercase
    const traceparentHeader = headers[TRACE_CONTEXT_PARENT_HEADER]?.toString('utf8')
    const tracestateHeader = headers[TRACE_CONTEXT_STATE_HEADER]?.toString('utf8')

    if (traceparentHeader) {
      this.#logger.trace('Accepting trace context DT payload for transaction %s', this.id)
      this.acceptTraceContextPayload(traceparentHeader, tracestateHeader, transport)
    } else if (NEWRELIC_TRACE_HEADER in headers) {
      this.#logger.trace('Accepting newrelic DT payload for transaction %s', this.id)
      // assumes header keys already lowercase
      const payload = headers[NEWRELIC_TRACE_HEADER]
      new IncomingPayload({
        agent: this.agent,
        logger: this.#logger,
        transaction: this
      }).parseAndApply(payload, transport)
    }
  }

  /**
   * Entry point for handling header propagation. This includes W3C distributed
   * trace headers, New Relic specific trace headers, and W3C baggage headers.
   *
   * @param {object} params Method parameters.
   * @param {object} params.headers HTTP headers of the request (must be
   * lowercased, by default http instrumentation has headers lowercased, other
   * libraries must pass this in lowercased).
   * @param {object} params.distinctHeaders HTTP headers that have not been
   * normalized into single values.
   * @param {string} [params.transport] Transport type that delivered the
   * request. Use the static values available on {@link Transport}.
   */
  acceptInboundHeaders({ headers, distinctHeaders, transport }) {
    if (this.agent.config.baggagePropagationEnabled() === true) {
      // Baggage propagation is not dependent upon distributed trace
      // configuration.
      this.acceptBaggage(distinctHeaders)
    } else {
      this.#logger.debug('Skipping baggage propagation because it is disabled.')
    }

    if (!this.agent.config.distributed_tracing.enabled) {
      this.#logger.debug('DT is not enabled, not accepted upstream headers')
      return
    }

    // Node http request headers are automatically lowercase
    // need to pass in lower case for other instrumentation
    this.acceptDistributedTraceHeaders(transport, headers)
  }

  acceptTraceContextPayload(traceparentHeader, tracestateHeader, transport) {
    if (this.isDistributedTrace) {
      this.#logger.warn(
        'Already accepted or created a distributed trace payload for transaction %s, ignoring call',
        this.id
      )

      if (this.acceptedDistributedTrace) {
        this.agent.recordSupportability('TraceContext/Accept/Ignored/Multiple')
      } else {
        this.agent.recordSupportability('TraceContext/Accept/Ignored/CreateBeforeAccept')
      }

      return
    }

    const { traceparent, tracestate } = this.traceContext.acceptTraceContextPayload(traceparentHeader, tracestateHeader)
    if (traceparent === undefined) {
      // If the traceparent wasn't accepted, there isn't anything to do. Per spec,
      // the trace state should not be used if the traceparent is not provided
      // or is not valid.
      return
    }

    this.acceptedDistributedTrace = true
    this.isDistributedTrace = true

    this.traceId = traceparent.traceId
    this.parentSpanId = traceparent.parentId
    this.parentTransportType = transport

    if (tracestate !== undefined && tracestate.intrinsics?.isValid === true) {
      // Add properties that are only available if we have a New Relic tracestate
      // list member present.
      this.parentType = tracestate.parentType
      this.parentAcct = tracestate.parentAccountId
      this.parentApp = tracestate.parentAppId
      this.parentId = tracestate.transactionId
      if (tracestate.timestamp != null) {
        this.parentTransportDuration = Math.max(0, (Date.now() - tracestate.timestamp) / 1_000)
      }
    }

    this.agent.samplers.applyDTSamplingDecision({ transaction: this, traceparent, tracestate })
  }

  /**
   * Copies distributed trace attributes from the transaction instance
   * to the supplied attributes object. Typically, the object passed in is
   * an instance of `Object.create(null)`.
   *
   * @param {object} attrs The intrinsics object to add distributed trace
   * attributes to.
   */
  addDistributedTraceIntrinsics(attrs) {
    // Apply sampling decision if not already made
    this.agent.samplers.applySamplingDecision({ transaction: this })
    // *always* add these if DT flag is enabled.
    attrs.traceId = this.traceId
    attrs.guid = this.id
    attrs.priority = this.priority

    attrs.sampled = !!this.sampled

    // add the rest only if payload was received
    if (this.parentType) {
      attrs['parent.type'] = this.parentType
    }

    if (this.parentApp) {
      attrs['parent.app'] = this.parentApp
    }

    if (this.parentAcct) {
      attrs['parent.account'] = this.parentAcct
    }

    if (this.parentTransportType) {
      attrs['parent.transportType'] = this.parentTransportType
    }

    if (this.parentTransportDuration != null) {
      attrs['parent.transportDuration'] = this.parentTransportDuration
    }
  }

  /**
   * Associate an exception with the transaction.  When the transaction ends,
   * the exception will be collected along with the transaction details.
   *
   * @param {Exception} exception The exception object to be collected.
   * @param {TraceSegment} segment The segment to which the exception is linked.
   * @returns {boolean} Whether the exception was added, which it is not when the
   * transaction is no longer active.
   */
  addException(exception, segment) {
    if (!this.isActive()) {
      this.#logger.trace('Transaction is not active. Not capturing error: ', exception)
      return false
    }

    this.#linkExceptionToSegment(exception, segment)
    this.exceptions.push(exception)
    return true
  }

  /**
   * Applies stored headers to the provided object. Stored headers come from
   * inbound requests, or message queues. Such headers include W3C baggage and
   * W3C trace context headers.
   *
   * @param {object} params Method parameters.
   * @param {object} params.headers Plain object to inject headers to. Multiple
   * valued headers will be attached as an array value to a single field.
   * @param {object} [params.setter] Object with a `set(object, string, string)`
   * method, i.e. `set(headers, headerName, headerValue)`.
   * @param {object} [params.spanContext] Context to use for context-sensitive
   * operations.
   */
  addOutboundHeaders({ headers, setter = null, spanContext }) {
    if (Object.prototype.toString.call(headers) !== '[object Object]') {
      this.#logger.debug(
        { transactionId: this.id },
        'Not adding outbound headers because headers object is missing.'
      )
      return
    }

    if (
      this.agent.config.baggagePropagationEnabled() === true &&
      this.#baggage.length > 0
    ) {
      try {
        headers.baggage = this.#baggage
        this.agent.recordSupportability('Baggage/Inject/Success')
      } catch (error) {
        this.#logger.trace(error, 'Failed to inject baggage for transaction %s', this.id)
        this.agent.recordSupportability('Baggage/Inject/Exception')
      }
    }

    if (this.agent.config.distributed_tracing.enabled === true) {
      this.insertDistributedTraceHeaders(headers, setter, spanContext)
    }
  }

  /**
   * The instrumentation associates metrics with the different kinds of trace
   * segments. The metrics recorders are dependent on the transaction name to
   * collect their scoped metrics, and so must wait for the transaction's
   * name to be finalized before the recording process. Segments are only
   * responsible for their own life cycle, so responsibility for understanding
   * when the transaction name has been finalized is handed off to the trace,
   * which for now defers running these recorders until the trace is ended.
   *
   * @param {function(string): void} recorder The callback which records
   * metrics. Takes a single parameter, which is the transaction's name.
   */
  addRecorder(recorder) {
    this._recorders.push(recorder)
  }

  /**
   * Adds query parameters to create attributes in the form
   * 'request.parameters.{key}'. These attributes will only be created
   * when 'request.parameters.*' is included in the attribute config.
   *
   * Used by the "serverless mode" lambda logic
   *
   * @param {Object<string, string>} requestParameters of the request object
   */
  addRequestParameters(requestParameters) {
    requestParameters ??= {}
    for (const [key, value] of Object.entries(requestParameters)) {
      this.trace.attributes.addAttribute(
        DESTS.NONE,
        QUERY_PARAMS_PATH + key,
        value
      )

      const segment = this.baseSegment

      segment.attributes.addAttribute(DESTS.NONE, QUERY_PARAMS_PATH + key, value)
    }
  }

  /**
   * Associate a user error (reported using the noticeError() API) with the
   * transaction. When the transaction ends, the exception will be collected
   * along with the transaction details.
   *
   * @param {Exception} exception The exception object to be collected.
   */
  addUserError(exception) {
    if (!this.isActive()) {
      this.#logger.trace('Transaction is not active. Not capturing user error: ', exception)
      return
    }

    this.#linkExceptionToSegment(exception)
    this.userErrors.push(exception)
  }

  /**
   * Executes the user naming rules and applies the results to the transaction.
   *
   * @param {string} requestUrl The URL to normalize and apply to this
   * transaction.
   */
  applyUserNamingRules(requestUrl) {
    const normalized = this.#runUserNamingRules(requestUrl)
    if (normalized.ignore) {
      this.ignore = normalized.ignore
    }
    if (normalized.matched) {
      this._partialName = normalized.value
    }
  }

  /**
   * Close out the current transaction and its associated trace. Remove any
   * instances of this transaction annotated onto the call stack.
   *
   * @returns {Transaction|undefined} Current instance when the transaction
   * is still active. Otherwise, undefined.
   *
   * @fires Agent#transactionFinished
   */
  end() {
    if (this.isActive() === false) {
      return
    }

    if (!this.name) {
      this.finalizeName(null) // Use existing partial name.
    }
    if (this.baseSegment) {
      this.baseSegment.touch()
    }

    this.agent.recordSupportability('Nodejs/Transactions/Segments', this.numSegments)
    this.agent.samplers.applySamplingDecision({ transaction: this })
    this.trace.end()

    this.timer.end()
    // recorders must be run before the trace is collected
    if (this.ignore === false) {
      this.record()

      // This method currently must be called after all recorders have been fired due
      // to some of the recorders (namely the db recorders) adding parameters to the
      // segments.
      if (this.partialType && this.agent.spanEventAggregator.toString() !== 'StreamingSpanEventAggregator') {
        this.partialTrace = new PartialTrace(this)
        this.partialTrace.generateSpanEvents()
      } else {
        this.trace.generateSpanEvents()
      }
      this.logs.flush(this.priority)
    }

    this.agent.emit('transactionFinished', this)

    // Do after emit so all post-processing can complete
    this.#cleanUnneededReferences()

    return this
  }

  /**
   * Sets the transaction's name and determines if it will be ignored.
   *
   * @param {string} [name] The partial name to use for the finalized
   * transaction. If omitted the current partial name is used.
   */
  finalizeName(name) {
    // If no name is given, and this is a web transaction with a url, then
    // finalize the name using the stored url.
    if (name == null && this.isWeb() && this.url) {
      this.finalizeNameFromWeb(this.statusCode)
      return
    }

    // this may seem out of place but certain API methods
    // set the _partialName directly so use that as a fallback
    this._partialName = name || this._partialName

    name = this.getFullName()

    if (!name) {
      this.#logger.debug('No name for transaction %s, not finalizing.', this.id)
      return
    }

    this.name = name

    if (this.forceIgnore !== null) {
      this.ignore = this.forceIgnore
    }

    this.baseSegment && this.baseSegment.setNameFromTransaction(this)

    this.#copyNameToActiveSpan(this.name)

    if (this.#logger.traceEnabled()) {
      this.#logger.trace(
        {
          transactionId: this.id,
          transactionName: this.name,
          ignore: this.ignore
        },
        'Finished setting transaction name from string'
      )
    }
  }

  /**
   * Derives the transaction's name from `transaction.url` and status code.
   *
   * The transaction's name will be set after this as well as its ignored status
   * based on the derived name.
   *
   * @param {number} statusCode The response status code.
   */
  finalizeNameFromWeb(statusCode) {
    if (this.#logger.traceEnabled()) {
      this.#logger.trace(
        {
          requestURL: this.url,
          statusCode,
          transactionId: this.id,
          transactionName: this.name
        },
        'Setting transaction name'
      )
    }

    this.statusCode = statusCode
    this.name = this.getFullName()

    // If a namestate stack exists, copy route parameters over to the trace
    // and segment.
    if (!this.nameState.isEmpty() && this.baseSegment && this.agent.config.high_security === false) {
      this.nameState.forEachParams(
        (params) => {
          for (const [key, value] of Object.entries(params)) {
            this.trace.attributes.addAttribute(DESTS.NONE, ROUTE_PARAMS_PREFIX + key, value)
            const segment = this.agent.tracer.getSegment()
            if (!segment) {
              this.#logger.trace(
                'Active segment not available, not adding request.parameters.route attribute for %s',
                key
              )
            } else {
              segment.attributes.addAttribute(DESTS.NONE, ROUTE_PARAMS_PREFIX + key, value)
            }
          }
        },
        this
      )
    }

    // Allow the API to explicitly set the ignored status.
    if (this.forceIgnore !== null) {
      this.ignore = this.forceIgnore
    }

    const obfuscatedUrl = urltils.obfuscatePath(this.agent.config, this.url)
    this.url = obfuscatedUrl
    // URL is sent as an agent attribute with transaction events
    this.trace.attributes.addAttribute(
      DESTS.TRANS_EVENT | DESTS.ERROR_EVENT,
      'request.uri',
      obfuscatedUrl
    )

    this?.baseSegment?.markAsWeb(this, obfuscatedUrl)

    this.#copyNameToActiveSpan(this.name)

    if (this.#logger.traceEnabled()) {
      this.#logger.trace(
        {
          transactionId: this.id,
          transactionName: this.name,
          ignore: this.ignore
        },
        'Finished setting transaction name from Uri'
      )
    }
  }

  /**
   * Finalize a web transaction. This includes naming the transaction, collecting
   * response headers, and ending the transaction and its base segment.
   *
   * @param {object} params The parameters for finalizing the transaction.
   * @param {number} params.statusCode The response status code.
   * @param {string} [params.statusMessage] The response status message.
   * @param {object} [params.headers] The response headers.
   * @param {boolean} params.end Whether to end the transaction and baseSegment.
   */
  finalizeWeb({ statusCode, statusMessage, headers, end }) {
    // Naming must happen before the segment and transaction are ended
    // because metrics recording depends on naming's side effects.
    this.finalizeNameFromWeb(statusCode)
    if (statusCode != null) {
      const responseCode = String(statusCode)

      if (/^\d+$/.test(responseCode)) {
        this.trace.attributes.addAttribute(
          DESTS.TRANS_COMMON,
          'http.statusCode',
          responseCode
        )

        this.baseSegment.addSpanAttribute('http.statusCode', responseCode)
      }
    }

    if (statusMessage !== undefined) {
      this.trace.attributes.addAttribute(
        DESTS.TRANS_COMMON,
        'http.statusText',
        statusMessage
      )

      this.baseSegment.addSpanAttribute('http.statusText', statusMessage)
    }

    if (headers) {
      headerAttributes.collectResponseHeaders(headers, this)
    }

    if (end) {
      // And we are done! End the segment and transaction.
      this.baseSegment.end()
      this.end()
    }
  }

  getFullName() {
    let name = null
    // use value from `api.setTransaction`
    if (this.forceName) {
      name = this.forceName
      // use value from previously finalized named
    } else if (this.name) {
      return this.name
      // derive name from uri in web case
      // or just use whatever was this._partialName
    } else {
      name = this.getName()
    }

    if (!name) {
      return null
    }

    this._partialName = name
    let fullName = TYPE_METRICS[this.type] + '/' + name
    const normalized = this.agent.transactionNameNormalizer.normalize(fullName)
    if (normalized.ignore) {
      this.ignore = true
    }

    fullName = normalized.value

    // apply transaction segment term normalizer
    // only to web transactions
    if (this.isWeb() && this.url) {
      fullName = this.agent.txSegmentNormalizer.normalize(fullName).value
    }

    return fullName
  }

  /**
   * @returns {object} agent intrinsic attribute for this transaction.
   */
  getIntrinsicAttributes() {
    if (!this._intrinsicAttributes.totalTime) {
      const config = this.agent.config
      this._intrinsicAttributes.totalTime = this.trace.getTotalTimeDurationInMillis() * FROM_MILLIS

      if (config.distributed_tracing.enabled) {
        this.addDistributedTraceIntrinsics(this._intrinsicAttributes)
      }

      synthetics.assignIntrinsicsToTransaction(this)
    }
    return Object.assign(Object.create(null), this._intrinsicAttributes)
  }

  /**
   * Gets the transaction name safely.
   *
   * Gathering the transaction name for WebTransactions is risky complicated
   * business. OtherTransactions (aka background) are much simpler as they are
   * always fully specified by the user at creation time.
   *
   * This has the potential of causing the normalizers run extra times, which can
   * cause extra performance overhead. Once this is refactored we can make the
   * caching better and eliminate this extra overhead. Be mindful of if/when this
   * is called.
   *
   * @returns {string} finalized name value or partial name
   */
  getName() {
    if (this.isWeb() && this.url) {
      const finalName = this.#partialNameFromUri()
      if (finalName.ignore) {
        this.ignore = true
      }
      return finalName.value
    }
    return this._partialName
  }

  /**
   * For web transactions, this represents the time from when the request was received
   * to when response was sent.  For background transactions, it is equal to duration
   * of the transaction trace (until last segment ended).
   *
   * @returns {number} timer or trace duration in milliseconds
   */
  getResponseTimeInMillis() {
    if (this.isWeb()) {
      return this.timer.getDurationInMillis()
    }
    return this.trace.getDurationInMillis()
  }

  /**
   * @returns {boolean} true if an error happened during the transaction or if
   * the transaction itself is considered to be an error.
   */
  hasErrors() {
    const isErroredTransaction = urltils.isError(this.agent.config, this.statusCode)
    const transactionHasExceptions = this.exceptions.length > 0
    const transactionHasUserErrors = this.userErrors.length > 0
    return transactionHasExceptions || transactionHasUserErrors || isErroredTransaction
  }

  /**
   * @returns {boolean} true if the transaction's current status code is errored
   * but considered ignored via the config.
   */
  hasIgnoredErrorStatusCode() {
    return urltils.isIgnoredError(this.agent.config, this.statusCode)
  }

  /**
   * @returns {boolean} true if all the errors/exceptions collected so far are
   * expected errors
   */
  hasOnlyExpectedErrors() {
    if (this.exceptions.length === 0) {
      return false
    }

    for (let i = 0; i < this.exceptions.length; i++) {
      const exception = this.exceptions[i]
      // this exception is neither expected nor ignored
      const isUnexpected = !(
        errorHelper.isExpectedException(this, exception, this.agent.config, urltils) ||
        errorHelper.shouldIgnoreError(this, exception.error, this.agent.config)
      )
      if (isUnexpected) {
        return false
      }
    }
    return true
  }

  /**
   * Increments counters used to report details.
   * `numSegments` - recorded as supportability metric when transaction ends
   * `agent.totalActiveSegments` used as a trace level log value when metrics are harvested
   * `agent.segmentsCreatedInHarvest` used as a trace level log value when metrics are harvested
   */
  incrementCounters() {
    ++this.numSegments
    this.agent.incrementCounters()
  }

  /**
   * Initializes a web transaction with request information:
   *  Assigns type(web), verb, url, port attributes on transaction.
   *  Collects request headers as attributes on the transaction.
   *  Applies user naming rules to the transaction.
   *  Calculates queue time if possible.
   *  Assigns synthetics information if present.
   *  Adds distributed trace if present.
   *
   * @param {object} params Parameters to initialize the web transaction.
   * @param {string} params.absoluteUrl Full URL of the request.
   * @param {string} params.method HTTP method of the request.
   * @param {number} params.port Port of the request.
   * @param {object} [params.headers] HTTP headers of the request.
   * @param {object} [params.distinctHeaders] HTTP headers that have not been
   * normalized into single entries.
   * @param {string} [params.transport] Transport type that delivered the request.
   */
  initializeWeb({
    absoluteUrl,
    method,
    port,
    headers = {},
    distinctHeaders = {},
    transport
  }) {
    this.type = Type.WEB
    headerAttributes.collectRequestHeaders(headers, this)

    if (method != null) {
      this.trace.attributes.addAttribute(DESTS.TRANS_COMMON, 'request.method', method)
      this.baseSegment.addSpanAttribute('request.method', method)
      this.verb = method
    }

    this.port = port

    // the error tracer needs a URL for tracing, even though naming overwrites
    try {
      const parsedUrl = new URL(absoluteUrl)
      const data = urltils.scrubAndParseParameters(parsedUrl)
      this.url = data.path
      this.addRequestParameters(data.parameters)
    } catch (err) {
      this.#logger.debug('Could not parse URL %s: %s', absoluteUrl, err.message)
      this.url = '/unknown'
    }

    // need to set any config-driven names early for RUM
    this.#logger.trace({ url: this.url, transaction: this.id },
      'Applying user naming rules for RUM.')

    this.applyUserNamingRules(this.url)

    const queueTimeStamp = headerProcessing.getQueueTime(this.#logger, headers)
    if (queueTimeStamp) {
      this.queueTime = Date.now() - queueTimeStamp
    }

    synthetics.assignHeadersToTransaction(this.agent.config, this, headers)
    this.acceptInboundHeaders({ headers, distinctHeaders, transport })
  }

  /**
   * Inserts distributed trace headers into the provided headers map.
   *
   * @param {object} headers The headers map to insert distributed trace headers into.
   * @param {object} setter otel bridge setter to assign headers
   * @param {object} spanContext otel span context
   */
  insertDistributedTraceHeaders(headers, setter, spanContext) {
    if (!headers) {
      this.#logger.trace('insertDistributedTraceHeaders called without headers.')
      return
    }

    if (!this.agent.config.distributed_tracing.enabled) {
      this.#logger.trace('DT is not enabled, not adding w3c trace context headers')
      return
    }

    checkForExistingNrTraceHeaders(headers, this.#logger)

    // Ensure we have priority before generating trace headers.
    this.agent.samplers.applySamplingDecision({ transaction: this })
    this.traceContext.addTraceContextHeaders(headers, setter, spanContext)
    this.isDistributedTrace = true

    this.#logger.trace('Added outbound request w3c trace context headers in transaction %s', this.id)

    if (this.agent.config.distributed_tracing.exclude_newrelic_header) {
      this.#logger.trace('Excluding newrelic header due to exclude_newrelic_header: true')
      return
    }

    try {
      const newrelicFormatData = this.#createDistributedTracePayload().httpSafe()
      if (newrelicFormatData) {
        headers[NEWRELIC_TRACE_HEADER] = newrelicFormatData
        this.#logger.trace('Added outbound request distributed tracing headers in transaction %s', this.id)
      }
    } catch (error) {
      this.#logger.trace(error, 'Failed to create distributed trace payload')
    }
  }

  /**
   * @returns {boolean} True when the transaction's timer is still going.
   */
  isActive() {
    return this.timer.isActive()
  }

  /**
   *
   * Gets the current ignore state for the transaction.
   *
   * @returns {boolean} May be a truthy value.
   */
  isIgnored() {
    return this.ignore || this.forceIgnore
  }

  isSampled() {
    this.agent.samplers.applySamplingDecision({ transaction: this })
    return this.sampled
  }

  /**
   * Indicates if the transaction instance represents a web transaction.
   *
   * @returns {boolean} True when the transaction is a web transaction.
   * False if the transaction is a background transaction.
   */
  isWeb() {
    return this.type === Type.WEB
  }

  /**
   * Measure the duration of an operation named by a metric, optionally
   * belonging to a scope.
   *
   * @param {string} name The name of the metric to gather.
   * @param {string} scope (optional) Scope to which the metric is bound.
   * @param {number} duration The time taken by the operation, in milliseconds.
   * @param {number} exclusive The time exclusively taken by an operation, and
   * not its children.
   */
  measure(name, scope, duration, exclusive) {
    this.metrics.measureMilliseconds(name, scope, duration, exclusive)
  }

  /**
   * Run the metrics recorders for this trace. If the transaction's name /
   * scope hasn't been set yet, the recorder will be passed an undefined name,
   * and should be written to handle this.
   */
  record() {
    const name = this.name
    for (let i = 0, l = this._recorders.length; i < l; ++i) {
      this._recorders[i](name, this)
    }
  }

  /**
   * Based on the status code and the duration of a web transaction, either
   * mark the transaction as frustrating, or record its time for apdex purposes.
   *
   * @param {string} name Metric name.
   * @param {number} duration Duration of the transaction, in milliseconds.
   * @param {number} keyApdexInMillis Duration sent to the metrics
   * getOrCreateApdexMetric method, to derive apdex from timing in milliseconds.
   */
  setApdex(name, duration, keyApdexInMillis) {
    if (this.ignoreApdex) {
      this.#logger.trace(
        'Ignoring the collection of apdex stats for %s as ignoreApdex is true',
        this.name
      )
      return
    }

    const apdexStats = this.metrics.getOrCreateApdexMetric(name, null, keyApdexInMillis)

    // if we have an error-like status code, and all the errors are
    // expected, we know the status code was caused by an expected
    // error, so we will not report "frustrating."  Otherwise, we
    // don't know which error triggered the error-like status code,
    // and will still increment "frustrating."  If this is an issue,
    // users can either set a status code as expected, or ignore the
    // specific error to avoid incrementing to frustrating
    if (
      urltils.isError(this.agent.config, this.statusCode) &&
      !urltils.isExpectedError(this.agent.config, this.statusCode) &&
      !this.hasOnlyExpectedErrors()
    ) {
      apdexStats.incrementFrustrating()
    } else {
      apdexStats.recordValueInMillis(duration, keyApdexInMillis)
    }
  }

  /**
   * Set the forceIgnore value on the transaction. This will cause the
   * transaction to clean up after itself without collecting any data.
   *
   * @param {boolean} ignore The value to assign to  transaction.ignore
   */
  setForceIgnore(ignore) {
    if (ignore != null) {
      this.forceIgnore = ignore
    } else {
      this.#logger.debug('Transaction#setForceIgnore called with null value')
    }
  }

  /**
   * Set's the transaction partial name.
   *
   * The partial name is everything after the `WebTransaction/` part.
   *
   * @param {string} name - The new transaction partial name to use.
   */
  setPartialName(name) {
    this._partialName = name
  }
}

function checkForExistingNrTraceHeaders(headers, logger) {
  const traceparentHeader = headers[TRACE_CONTEXT_PARENT_HEADER]
  const newrelicHeader = headers[NEWRELIC_TRACE_HEADER]

  const hasExisting = traceparentHeader || newrelicHeader
  if (hasExisting) {
    logger.trace(MULTIPLE_INSERT_MESSAGE, traceparentHeader, newrelicHeader)
  }
}

module.exports = Transaction
