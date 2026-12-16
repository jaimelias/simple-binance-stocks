import { validate } from 'zod/mini'
import { decimalString, plainObject, text } from '../schemas/fields.js'
import { amountInUSD, maxSpreadPercent, optionKeys } from '../schemas/inputs.js'
import Decimal from './decimal.js'

/**
 * Check the keys first. Method-specific value checks run after undefined entries are omitted.
 * @template {keyof import('../schemas/inputs.js').UserParams} K
 * @param {unknown} value
 * @param {K} method
 * @returns {import('../schemas/inputs.js').UserParams[K]}
 */
export const publicOptions = (value, method) => {
  if (!validate(plainObject, value)) throw new TypeError('Options must be a plain object')
  const result = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue
    if (!validate(optionKeys[method], key)) throw new TypeError(`${key} is not allowed`)
    result[key] = entry
  }
  return /** @type {import('../schemas/inputs.js').UserParams[K]} */ (result)
}

/** Normalize a ticker without relying on client state. */
export const normalizeSymbol = (value) => {
  if (!validate(text, value)) {
    throw new TypeError('symbol must be a non-empty string')
  }
  return value.trim().toUpperCase()
}

/** Parse public decimal inputs; response fields may require strings only. */
export const decimalValue = (value, field, { positive = true, stringOnly = false } = {}) => {
  if (stringOnly && !validate(decimalString, value)) throw new TypeError(`${field} must be a decimal string`)
  let decimal
  try {
    decimal = new Decimal(value)
  } catch {
    throw new TypeError(`${field} must be a ${positive ? 'positive' : 'nonnegative'} decimal`)
  }
  if (positive && decimal.isZero()) throw new RangeError(`${field} must be greater than zero`)
  return decimal
}

/** Validate monetary convenience sizing before converting it to exact decimals. */
export const orderAmount = (value) => {
  if (!validate(amountInUSD, value)) {
    throw new TypeError('amountInUSD must be a finite number greater than zero')
  }
  return new Decimal(value)
}

/** Validate the effective spread threshold in percentage points. */
export const validateMaxSpreadPercent = (value) => {
  if (!validate(maxSpreadPercent, value)) {
    throw new TypeError('maxSpreadPercent must be a finite number greater than 0 and at most 2')
  }
}

/** Convert a decimal for a report, rejecting overflow and loss of nonzero magnitude. */
export const reportNumber = (value) => {
  const number = Number(value.toString())
  if (!Number.isFinite(number) || (number === 0 && !value.isZero())) {
    throw new RangeError('Value is outside the representable numeric range')
  }
  return number
}

/** Validate a wire price without rounding its significant digits before sizing or valuation. */
export const quotePrice = (quote, field) => {
  const decimal = decimalValue(quote?.[field], 'quote.' + field, { stringOnly: true })
  // Preserve the range guard for overflow and positive prices that would underflow to zero.
  reportNumber(decimal)
  return decimal
}
