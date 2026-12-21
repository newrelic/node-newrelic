/*
 * Copyright 2025 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const logger = require('../logger.js').child({ component: 'gcp-info' })
const common = require('./common')
const NAMES = require('../metrics/names.js')
let resultDict = null

module.exports = fetchGCPInfo
module.exports.clearCache = function clearGCPCache() {
  resultDict = null
}

function fetchGCPInfo(agent, callback) {
  if (!agent.config.utilization || !agent.config.utilization.detect_gcp) {
    logger.trace({ utilization: 'gcp' }, 'Skipping GCP due to being disabled via config.')
    return setImmediate(callback, null)
  }
  if (resultDict) {
    logger.trace({ utilization: 'gcp' }, 'Returning previously found results.')
    return setImmediate(callback, null, resultDict)
  }

  const { host, port } = common.resolveMetadataHost(common.METADATA_IP)
  common.request(
    {
      host,
      port,
      path: '/computeMetadata/v1/instance/?recursive=true',
      headers: {
        'Metadata-Flavor': 'Google'
      }
    },
    agent,
    function getMetadata(err, data) {
      if (err) {
        logger.trace({ utilization: 'gcp', error: err }, 'Failed to communicate with metadata endpoint.')
        return callback(err)
      }
      try {
        // GCP instance ids are 64-bit integers that exceed Number.MAX_SAFE_INTEGER.
        // Use the original source text of numeric ids to avoid losing precision.
        data = JSON.parse(data, (key, value, { source }) => (key === 'id' && typeof value === 'number' ? source : value))
        if (typeof data.id !== 'string') {
          data.id = data.id.toString()
        }
      } catch (e) {
        logger.debug({ utilization: 'gcp', error: e }, 'Failed to parse GCP metadata.')
        data = null
      }

      // Most GCP services have id, zone, machineType, and name,
      // but GCP Cloud Run only has id and zone.
      // If K_SERVICE is set, we are in a Cloud Run service;
      // if CLOUD_RUN_JOB is set, we are in a Cloud Run job;
      // if CLOUD_RUN_WORKER_POOL, we are in a Cloud Run worker pool.
      const needAllKeys = !(process.env.K_SERVICE || process.env.CLOUD_RUN_JOB || process.env.CLOUD_RUN_WORKER_POOL)
      const results = common.getKeys(data, ['id', 'zone', 'machineType', 'name'], needAllKeys)
      if (!results?.id || !results?.zone) {
        // id and zone are required
        logger.debug({ utilization: 'gcp' }, 'GCP metadata was invalid.')
        agent.metrics.getOrCreateMetric(NAMES.UTILIZATION.GCP_ERROR).incrementCallCount()
        return callback(null, null)
      } else {
        if (results.machineType) {
          results.machineType = results.machineType.split('/').pop()
        }
        results.zone = results.zone.split('/').pop()

        resultDict = results
      }
      callback(null, results)
    }
  )
}
