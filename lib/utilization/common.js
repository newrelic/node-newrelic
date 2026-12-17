/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const concat = require('concat-stream')
const http = require('http')
const logger = require('../logger').child({ component: 'utilization-request' })
const fs = require('../util/unwrapped-core').fs
const properties = require('../util/properties')

/**
 * Link-local address of the instance metadata service shared by AWS, Azure
 * and GCP.
 */
// eslint-disable-next-line sonarjs/no-hardcoded-ip
exports.METADATA_IP = '169.254.169.254'

/**
 * Resolves the host (and optional port) to use for a cloud-provider
 * instance-metadata request. This is an isolated, exported function purely
 * so that tests can `proxyquire` it to point these requests at a local
 * server instead of a real metadata endpoint, without touching the real
 * network or defining environment variables.
 *
 * @param {string} defaultHost The host to request, e.g. `'169.254.169.254'`.
 * @returns {{host: string, port: (string|undefined)}}
 */
exports.resolveMetadataHost = function resolveMetadataHost(defaultHost) {
  return { host: defaultHost, port: undefined }
}

exports.checkValueString = checkValueString
function checkValueString(str) {
  if (!str || !str.length || Buffer.byteLength(str) > 255) {
    return false
  }

  const len = str.length
  const validCharacters = /[0-9a-zA-Z_ ./-]/
  for (let i = 0; i < len; ++i) {
    if (str.charCodeAt(i) < 128 && !validCharacters.test(str[i])) {
      return false
    }
  }
  return true
}

exports.getKeys = function getKeys(data, keys, allValuesMustBeValid = true) {
  if (!data) {
    return null
  }

  const results = Object.create(null)
  for (let i = 0; i < keys.length; ++i) {
    const key = keys[i]
    if (!properties.hasOwn(data, key) || !data[key]) {
      logger.debug('Key %s missing from metadata', key)
      if (allValuesMustBeValid) {
        return null
      }
      continue
    }

    let value = data[key]
    if (typeof value === 'number') {
      value = value.toString()
    }

    if (!checkValueString(value)) {
      logger.debug('Invalid metadata value found: %s -> %s', key, value)
      if (allValuesMustBeValid) {
        return null
      }
      continue
    }

    results[key] = value
  }

  return results
}

exports.request = function request(opts, agent, cb) {
  // Add default timeout of a second to the request
  opts.timeout = opts.timeout || 1000

  // This can make more that GET requests if you pass in an object
  // Node.js just pass this method into ClientRequest which accepts
  // any valid HTTP Method
  // see: https://github.com/nodejs/node/blob/master/lib/http.js#L106
  // Technically this wouldn't work for a PUT/POST with a body
  // but works fine in all cases where this is being used.
  const req = http.get(opts, function awsRequest(res) {
    res.pipe(concat(respond))
    function respond(data) {
      agent.removeListener('errored', abortRequest)
      agent.removeListener('stopped', abortRequest)
      agent.removeListener('disconnected', abortRequest)

      if (res.statusCode !== 200) {
        logger.debug(
          'Got %d %s from metadata request %j',
          res.statusCode,
          res.statusMessage || '<n/a>',
          opts
        )
        return cb(new Error('Request for metadata failed.'))
      } else if (!data) {
        logger.debug('Got no response data?')
        return cb(new Error('No response data received.'))
      }

      cb(null, data.toString('utf8'))
    }
  })

  req.on('timeout', abortRequest)

  req.on('error', function requestError(err) {
    if (err.code === 'ECONNRESET') {
      logger.debug('Request for metadata %j timed out', opts)
      return cb(err)
    }

    logger.debug('Message for metadata %j: %s', opts, err.message)
    cb(err)
  })
  agent.once('errored', abortRequest)
  agent.once('stopped', abortRequest)
  agent.once('disconnected', abortRequest)

  function abortRequest() {
    logger.debug('Aborting request for metadata at %j', opts)
    req.abort()
    agent.removeListener('errored', abortRequest)
    agent.removeListener('stopped', abortRequest)
    agent.removeListener('disconnected', abortRequest)
  }
}

exports.readProc = readProc
function readProc(path, callback) {
  fs.readFile(path, function readProcFile(err, data) {
    if (err) {
      logger.error(err, 'Error when trying to read %s', path)
      callback(err, null)
    } else {
      callback(null, data.toString())
    }
  })
}
