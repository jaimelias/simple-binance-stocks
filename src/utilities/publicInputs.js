import { validate } from 'zod/mini'
import { assertInput, decimalString, plainObject, text } from '../schemas/fields.js'
import { amountInUSD, inputs, maxSpreadPercent } from '../schemas/inputs.js'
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
    if (!Object.hasOwn(inputs[method].shape, key)) throw new TypeError(`${key} is not allowed`)
    result[key] = entry
  }
  return /** @type {import('../schemas/inputs.js').UserParams[K]} */ (result)
}

/** Normalize a ticker without relying on client state.
 * @returns {string}
 */
export const normalizeSymbol = (value) => {
  assertInput(text, value, 'symbol ')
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
  assertInput(amountInUSD, value)
  return new Decimal(value)
}

/** Validate the effective spread threshold in percentage points. */
export const validateMaxSpreadPercent = value => assertInput(maxSpreadPercent, value)

/** Convert a decimal for a report, rejecting overflow and loss of nonzero magnitude. */
export const reportNumber = (value) => {
  const number = Number(value.toString())
  if (!Number.isFinite(number) || (number === 0 && !value.isZero())) {
    throw new RangeError('Value is outside the representable numeric range')
  }
  return number
}

/** Validate a wire price without rounding its significant digits before sizing or valuation. */
export const quotePrice = (value, field) => {
  const decimal = decimalValue(value, 'quote.' + field, { stringOnly: true })
  // Preserve the range guard for overflow and positive prices that would underflow to zero.
  reportNumber(decimal)
  return decimal
}
