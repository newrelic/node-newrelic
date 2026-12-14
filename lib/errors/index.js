/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const logger = require('../logger').child({ component: 'errors_lib' })
const DESTINATIONS = require('../config/attribute-filter').DESTINATIONS
const props = require('../util/properties')
const urltils = require('../util/urltils')
const errorHelper = require('../errors/helper')
const isError = require('./is-error.js')
const {
  maybeAddQueueAttributes,
  maybeAddExternalAttributes,
  maybeAddDatabaseAttributes
} = require('../util/attributes')
const synthetics = require('../synthetics')
const ERROR_EXPECTED_PATH = 'error.expected'

/**
 * Wraps `Error` instances for delivery to the back end. The wrapper includes
 * the original error along with metadata, such as custom attributes, to be
 * delivered.
 *
 * @class
 * @param {object} options Configuration options for the exception
 * @param {Error} options.error The error object to be wrapped
 * @param {number} [options.timestamp=0] Unix timestamp (in milliseconds) when the error occurred
 * @param {object} [options.customAttributes={}] Custom user-defined attributes associated with the error
 * @param {object} [options.agentAttributes={}] Agent-generated attributes associated with the error
 * @param {boolean} [options.expected] Whether this error is expected (not a true failure)
 */
class Exception {
  constructor({ error, timestamp, customAttributes, agentAttributes, expected }) {
    this.error = error
    this.timestamp = timestamp || 0
    this.customAttributes = customAttributes || {}
    this.agentAttributes = agentAttributes || {}
    this._expected = expected
    this.errorGroupCallback = null
  }

  getErrorDetails(config) {
    const errorDetails = errorHelper.extractErrorInformation(null, this.error, config)
    if (typeof this._expected === 'undefined') {
      this._expected = errorHelper.isExpected(
        errorDetails.type,
        errorDetails.message,
        null,
        config,
        urltils
      )
    }
    errorDetails.expected = this._expected

    return errorDetails
  }
}

/**
 * Determines the message to report for an error cause.
 *
 * @param {Error|string|object} error The error cause to inspect.
 * @param {boolean} isObject Whether the cause is an object (or function).
 * @returns {string|undefined} The cause's message, or `undefined` if the cause
 * does not look like an error.
 */
function causeMessage(error, isObject) {
  if (typeof error === 'string') return error
  if (isError(error) === true) return typeof error.message === 'string' ? error.message : ''
  if (isObject && error.message) return String(error.message)
  return undefined
}

/**
 * Given the `.cause` value from an `Error` instance, serialize the chain
 * into an object than can be attached to the agent attributes object.
 *
 * @param {object} params Function parameters.
 * @param {Error|string|object} params.error The error cause to serialize. Usually an `Error` or a string.
 * @param {object} params.agentConfig The agent configuration, used to determine if messages must be redacted.
 * @param {Set<object>} [params.seen] The causes already serialized, used to break circular chains.
 * @returns {object[]} Serialized causes object array.
 */
function serializeCauses({ error, agentConfig, seen = new Set() }) {
  if (!error) return []

  const isObject = typeof error === 'object' || typeof error === 'function'
  if (isObject) {
    if (seen.has(error)) return []
    seen.add(error)
  }

  const stack = sanitizeStack(isObject ? error.stack : undefined, error?.name, agentConfig)
  const message = causeMessage(error, isObject)
  if (message === undefined) {
    // The "error" isn't actually an error object, e.g. `{ foo: 'bar' }`.
    return [{ message: 'cause does not look like an Error instance', stack, cause: undefined }]
  }

  const shouldRedact =
    agentConfig.high_security === true ||
    agentConfig.strip_exception_messages.enabled === true

  return [{
    message: shouldRedact ? '<redacted>' : message,
    stack,
    cause: isObject && error.cause
      ? serializeCauses({ error: error.cause, agentConfig, seen })
      : undefined
  }]
}

/**
 * Given either or both of a transaction and an exception, generate an error
 * trace in the JSON format expected by the collector. Since this will be
 * used by both the HTTP instrumentation, which uses HTTP status codes to
 * determine whether a transaction is in error, and the domain-based error
 * handler, which traps actual instances of Error, try to set sensible
 * defaults for everything.
 *
 * NOTE: this function returns an array, but also conditionally mutates the array
 * to add a "transaction" property with the transaction id to the array, which works
 * because everything's an object in JS. I'm not entirely sure why we do this, but
 * weird enough to make note of
 *
 * @param {Transaction} transaction  The agent transaction, coming from the instrumentation
 * @param {Exception}   exception    An custom Exception object with the error and other information
 * @param {object}      config       The configuration to use when creating the object
 * @returns {Array} an Array of Error information, [0] -> placeholder,
 *                                                 [1] -> name extracted from error info,
 *                                                 [2] -> extracted error message,
 *                                                 [3] -> extracted error type,
 *                                                 [4] -> attributes,
 *                                                 [5] -> transaction id
 */
function createError(transaction, exception, config) {
  const error = exception.error
  const { name, message, type } = errorHelper.extractErrorInformation(
    transaction,
    error,
    config,
    urltils
  )

  const params = {
    userAttributes: Object.create(null),
    agentAttributes: Object.create(null),
    intrinsics: Object.create(null)
  }

  if (transaction) {
    // Copy all of the parameters off of the transaction.
    params.intrinsics = transaction.getIntrinsicAttributes()
    const transactionAgentAttributes =
      transaction.trace.attributes.get(DESTINATIONS.ERROR_EVENT) || {}

    // Merge the agent attributes specific to this error event with the transaction attributes
    params.agentAttributes = Object.assign(exception.agentAttributes, transactionAgentAttributes)

    // There should be no attributes to copy in HSM, but check status anyway
    if (!config.high_security) {
      urltils.overwriteParameters(
        transaction.trace.custom.get(DESTINATIONS.ERROR_EVENT),
        params.userAttributes
      )
    }
  }

  maybeAddUserAttributes(params.userAttributes, exception, config)

  params.stack_trace = maybeSanitizeStackTrace(exception, config)

  params.intrinsics[ERROR_EXPECTED_PATH] =
    exception._expected || errorHelper.isExpected(type, message, transaction, config, urltils)

  maybeAddAgentAttributes(params, exception)

  // We need to detect error causes and do something with them. We don't have
  // a spec, or ui expectation, for them. So we are opting to embed them as
  // agent attributes. This does not account for `AggregateError` instances.
  if (Object.hasOwn(error ?? {}, 'cause') === true) {
    // We have to stringify the data in order for it to show up correctly
    // in the errors inbox's list of attributes. If we rely on our aggregator
    // to stringify it, then the backend will decode it to an array of objects
    // and the attribute will not be presented in the UI. By doubly encoding
    // it, the back end will decode it to a JSON _string_ and show the
    // attribute in the UI as desired.
    params.agentAttributes['error.cause'] = JSON.stringify(
      serializeCauses({ error: error.cause, agentConfig: config })
    )
  }

  return [0, name, message, type, params, transaction?.id]
}

function isValidErrorGroupOutput(output) {
  return (typeof output === 'string' || output instanceof String) && output !== ''
}

function maybeAddAgentAttributes(attributes, exception) {
  if (typeof exception.errorGroupCallback !== 'function') {
    return
  }

  const callbackInput = {
    error: exception.error,
    customAttributes: Object.assign({}, attributes.userAttributes),
    'request.uri': attributes.agentAttributes['request.uri'],
    'http.statusCode': attributes.agentAttributes['http.statusCode'],
    'http.method': attributes.agentAttributes['request.method'],
    'error.expected': attributes.intrinsics[ERROR_EXPECTED_PATH]
  }

  try {
    const callbackOutput = exception.errorGroupCallback(callbackInput)

    if (!isValidErrorGroupOutput(callbackOutput)) {
      logger.warn('Function provided via setErrorGroupCallback return value malformed')
      return
    }

    attributes.agentAttributes['error.group.name'] = callbackOutput
  } catch (err) {
    logger.warn(
      err,
      'Function provided via setErrorGroupCallback failed, not generating `error.group.name`'
    )
  }
}

function maybeAddUserAttributes(userAttributes, exception, config) {
  const customAttributes = exception.customAttributes
  if (!config.high_security && config.api.custom_attributes_enabled && customAttributes) {
    for (const key in customAttributes) {
      if (props.hasOwn(customAttributes, key)) {
        const dest = config.attributeFilter.filterTransaction(DESTINATIONS.ERROR_EVENT, key)
        // eslint-disable-next-line sonarjs/bitwise-operators
        if (dest & DESTINATIONS.ERROR_EVENT) {
          userAttributes[key] = customAttributes[key]
        }
      }
    }
  }
}

/**
 * Determines if the provided exception includes a stack trace. If it does,
 * and the agent is configured to sanitize errors, the stack trace will be
 * sanitized and returned.
 *
 * @param {Exception|Error} exception The error to inspect for a stack trace
 * to sanitize.
 * @param {AgentConfig} config The agent's current configuration.
 *
 * @returns {string[]} The potentially sanitized stack trace.
 */
function maybeSanitizeStackTrace(exception, config) {
  const stack = exception.error?.stack || exception?.stack
  return sanitizeStack(stack, exception?.error?.name ?? exception?.name, config)
}

/**
 * Splits a stack trace into lines and, when the agent is configured to strip
 * exception messages, redacts the first line.
 *
 * @param {string|undefined} stack The stack trace to split.
 * @param {string|undefined} name The name of the error the stack belongs to.
 * @param {AgentConfig} config The agent's current configuration.
 * @returns {string[]|undefined} The potentially sanitized stack trace.
 */
function sanitizeStack(stack, name, config) {
  if (!stack) return undefined

  const parsedStack = ('' + stack).split(/[\n\r]/g)
  if (config.high_security || config.strip_exception_messages.enabled) {
    parsedStack[0] = (name ?? 'Error') + ': <redacted>'
  }
  return parsedStack
}

/**
 * Creates a structure for error event that is sent to the collector.
 * The error parameter is an output of the createError() function for a given exception.
 *
 * @param {Transaction} transaction the current transaction
 * @param {Array} error createError() output
 * @param {string} timestamp the timestamp of the error event
 * @param {object} config agent configuration object
 * @returns {Array} an Array of different types of attributes [0] -> intrinsic, [1] -> user/custom, [2] -> agent
 */
function createEvent(transaction, error, timestamp, config) {
  const message = error[2]
  const errorClass = error[3]
  const errorParams = error[4]

  const intrinsicAttributes = _getErrorEventIntrinsicAttrs(
    transaction,
    errorClass,
    message,
    errorParams.intrinsics[ERROR_EXPECTED_PATH],
    timestamp,
    config
  )

  // the error structure created by createError() already performs filtering of custom
  // and agent attributes, so it is ok to just copy them
  const userAttributes = Object.assign(Object.create(null), errorParams.userAttributes)
  const agentAttributes = Object.assign(Object.create(null), errorParams.agentAttributes)

  return [intrinsicAttributes, userAttributes, agentAttributes]
}

function _getErrorEventIntrinsicAttrs(transaction, errorClass, message, expected, timestamp, conf) {
  // the server expects seconds instead of milliseconds
  if (timestamp) {
    timestamp = timestamp / 1000
  }

  const attributes = {
    type: 'TransactionError',
    'error.class': errorClass,
    'error.message': conf.high_security ? '' : message,
    timestamp,
    'error.expected': expected
  }

  if (transaction) {
    attributes.transactionName = transaction.getFullName()
    attributes.duration = transaction.timer.getDurationInMillis() / 1000

    maybeAddQueueAttributes(transaction, attributes)
    maybeAddExternalAttributes(transaction, attributes)
    maybeAddDatabaseAttributes(transaction, attributes)
    synthetics.assignTransactionAttrs(transaction, attributes)

    if (transaction.agent.config.distributed_tracing.enabled) {
      transaction.addDistributedTraceIntrinsics(attributes)
    }

    attributes['nr.transactionGuid'] = transaction.id
    attributes.guid = transaction.id

    if (transaction.port) {
      attributes.port = transaction.port
    }
  } else {
    attributes.transactionName = 'Unknown'
  }

  return attributes
}

module.exports.createError = createError
module.exports.createEvent = createEvent
module.exports.Exception = Exception
