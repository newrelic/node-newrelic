/*
 * Copyright 2026 New Relic Corporation. All rights reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

'use strict'

/**
 * Locates a section of the Angler file. A section starts at its exact header
 * comment line and runs until the next blank line.
 *
 * @param {string[]} lines The file split on `\n`.
 * @param {string} header The exact header line.
 * @returns {{ start: number, end: number }} Index of the header line and the exclusive end of the body.
 */
function findSection(lines, header) {
  const hits = []
  lines.forEach((line, i) => {
    if (line === header) {
      hits.push(i)
    }
  })
  if (hits.length === 0) {
    throw new Error(`Angler section header not found: ${header}`)
  }
  if (hits.length > 1) {
    throw new Error(`Angler section header appears ${hits.length} times: ${header}`)
  }
  const start = hits[0]
  let end = start + 1
  while (end < lines.length && lines[end].trim() !== '') {
    end++
  }
  return { start, end }
}

/**
 * Returns the body lines of a section, without the header.
 *
 * @param {string} text The whole Angler file.
 * @param {string} header The exact header line.
 * @returns {string[]} The section body.
 */
function readSection(text, header) {
  const lines = text.split('\n')
  const { start, end } = findSection(lines, header)
  return lines.slice(start + 1, end)
}

/**
 * Replaces the body of a section, leaving every other byte of the file untouched.
 *
 * @param {string} text The whole Angler file.
 * @param {string} header The exact header line.
 * @param {string[]} body The new body lines.
 * @returns {string} The updated file.
 */
function replaceSection(text, header, body) {
  for (const line of body) {
    if (line.trim() === '') {
      throw new Error(`Generated section "${header}" contains a blank line, which would end the section early`)
    }
    if (line !== line.trimEnd() || line !== line.trimStart()) {
      throw new Error(`Generated line has surrounding whitespace, Angler would not match it: ${JSON.stringify(line)}`)
    }
  }
  const lines = text.split('\n')
  const { start, end } = findSection(lines, header)
  return [...lines.slice(0, start + 1), ...body, ...lines.slice(end)].join('\n')
}

/**
 * Splits a section body into metric entries. Comment lines (`//`) are
 * attached to the metric that follows them. Lines that are neither metrics
 * nor `//` comments (e.g. `# deprecated`) are reported as invalid, because
 * Angler loads them as metric names.
 *
 * @param {string[]} body The section body.
 * @param {string} prefix The metric prefix every entry is expected to start with.
 * @returns {{ entries: Array<{ name: string, comments: string[] }>, trailingComments: string[], invalid: string[], foreign: string[] }} The parsed body.
 */
function parseSection(body, prefix) {
  const entries = []
  const invalid = []
  const foreign = []
  let pending = []
  for (const line of body) {
    if (line.startsWith('//')) {
      pending.push(line)
    } else if (line.startsWith(prefix)) {
      entries.push({ name: line, comments: pending })
      pending = []
    } else if (/^[A-Z]\w*\//.test(line)) {
      foreign.push(line)
    } else {
      invalid.push(line)
      // Carry the text forward as a comment so the intent is not lost.
      pending.push(`// ${line.replace(/^#\s*/, '')}`)
    }
  }
  return { entries, trailingComments: pending, invalid, foreign }
}

module.exports = { findSection, parseSection, readSection, replaceSection }
