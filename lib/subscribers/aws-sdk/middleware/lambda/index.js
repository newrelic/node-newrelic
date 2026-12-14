/*
 * Copyright 2021 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

const { buildAwsArn } = require('#agentlib/util/aws-arn.js')

/**
 * Defines a deserialize middleware to add the
 * cloud.resource_id segment attributes for the AWS command
 *
 * @type {AwsSdkBoundMiddlewareFunction}
 */
function resourceIdMiddleware(subscriber, config, next) {
  const { logger } = subscriber
  // We can't derive account ID, so we have to consume it from config
  const accountId = subscriber.config.cloud.aws.account_id
  return async function wrappedResourceIdMiddleware(args) {
    let result
    let region
    let response

    try {
      region = await config.region()
      result = await next(args)
      response = result.response
    } catch (error) {
      logger.debug(error, 'Failed to add AWS cloud resource id to segment')
      // The SDK expects errors to be thrown from these middleware functions.
      // So we must re-throw whatever is causing the middleware to fail.
      throw error
    }

    const segment = subscriber.getSegment(response.body.req)
    if (!segment) return result

    const functionName = args?.input?.FunctionName // have to get function from params
    const resourceId = buildAwsArn({
      accountId,
      service: 'lambda',
      region,
      resourcePrefix: 'function:',
      resource: functionName
    })
    if (resourceId) {
      segment.addAttribute('cloud.resource_id', resourceId)
      segment.addAttribute('cloud.platform', 'aws_lambda')
    }

    return result
  }
}

module.exports = {
  fn: resourceIdMiddleware,
  config: {
    name: 'NewRelicGetResourceId',
    step: 'deserialize',
    priority: 'low',
    override: true
  }
}
