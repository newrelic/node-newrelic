/*
 * Copyright 2020 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const defaultLogger = require('../logger').child({ component: 'utilization' })

const DOCKER_ID_PATTERN = /^[0-9a-f]{64}$/

const VENDOR_METHODS = {
  aws: require('./aws-info'),
  azure: require('./azure-info'),
  azurefunction: require('./azurefunction-info'),
  docker: require('./docker-info').getVendorInfo,
  ecs: require('./ecs-info'),
  gcp: require('./gcp-info'),
  kubernetes: require('./kubernetes-info'),
  pcf: require('./pcf-info')
}

module.exports.getVendors = async function getVendors(
  agent,
  {
    logger = defaultLogger,
    vendorDataFuncs = VENDOR_METHODS
  } = {}
) {
  let vendors = null
  const toResolve = []

  for (const [vendor, resolver] of Object.entries(vendorDataFuncs)) {
    const promise = resolveVendor({ vendor, resolver, agent, logger })
    toResolve.push(promise)
  }

  const results = await Promise.all(toResolve)
  for (const [vendor, result] of results) {
    if (!vendor) continue
    vendors = vendors || Object(null)
    vendors[vendor] = result
  }

  preferEcsDockerId(vendors, logger)

  return vendors
}

/**
 * The container id can be reported by two vendors: `docker` reads it from the
 * files of the running process, and `ecs` gets it from the ECS metadata
 * endpoint. In some ECS network modes (`awsvpc`) the id read from those files
 * does not belong to this container, so a valid ECS id is the more accurate
 * source and replaces it. An ECS id never creates a docker id where none was
 * detected, and an ECS id that is not 64 lowercase hex characters is ignored.
 *
 * @param {object|null} vendors The resolved vendor results, updated in place.
 * @param {AgentLogger} logger The internal logger instance.
 */
function preferEcsDockerId(vendors, logger) {
  const ecsId = vendors?.ecs?.ecsDockerId
  if (!vendors?.docker?.id || ecsId == null) {
    return
  }

  // `RegExp.test` coerces its argument, so a one-element array would match without this check.
  if (typeof ecsId !== 'string' || DOCKER_ID_PATTERN.test(ecsId) === false) {
    logger.trace({ utilization: 'ecs' }, 'ECS DockerId is not a 64-char lowercase hex id, keeping the docker id found on disk.')
    return
  }

  logger.trace({ utilization: 'ecs' }, 'Using the ECS DockerId as the docker id.')
  // Copy instead of setting `.id`: docker-info caches its result and returns the same object.
  vendors.docker = { ...vendors.docker, id: ecsId }
}

async function resolveVendor({ vendor, resolver, agent, logger }) {
  logger.trace({ utilization: vendor }, 'Detecting utilization info for vendor %s.', vendor)
  try {
    const result = await new Promise((resolve, reject) => {
      resolver(agent, (error, data) => {
        if (error) return reject(error)
        resolve(data)
      })
    })

    if (result == null) {
      logger.trace({ utilization: vendor }, 'No information returned for vendor %s.', vendor)
      return []
    }

    logger.info({ utilization: vendor, result }, 'Information for vendor %s retrieved successfully.', vendor)
    return [vendor, result]
  } catch (error) {
    logger.error({ utilization: vendor, error }, 'Failed to get information about vendor %s.', vendor)
    return []
  } finally {
    logger.trace({ utilization: vendor }, 'Vendor %s finished.', vendor)
  }
}
