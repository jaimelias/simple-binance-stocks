import * as z from 'zod/mini'

// These checks validate without normalizing. Signed strings must keep their original bytes.
export const plainObject = z.custom(value => value !== null && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)))
const nonblank = 'must be a non-empty string'
export const text = z.string(nonblank).check(z.refine(value => value.trim().length > 0, nonblank))
export const boolean = z.boolean('must be a boolean')
export const integer = (min = 0, max = Number.MAX_SAFE_INTEGER) => {
  const message = `must be a safe integer between ${min} and ${max}`
  return z.int(message).check(z.gte(min, message), z.lte(max, message))
}

/** @template {string} T @param {...T} values */
export const choice = (...values) => z.enum(values, `must be one of: ${values.join(', ')}`)
export const side = choice('BUY', 'SELL')
export const orderType = choice('MARKET', 'LIMIT')
export const tradingSession = choice('RTH', 'EXTENDED', '24H')
export const recvWindow = integer(1, 60000)
export const nonnegativeInt = integer()
export const decimalString = z.string()

const positive = (pattern, message) => z.string(message).check(z.regex(pattern, message), z.regex(/[1-9]/, message))
export const decimal = positive(/^\d+(?:\.\d+)?$/, 'must be a positive decimal string')
export const price = positive(/^\d+(?:\.\d{1,2})?$/, 'must be a positive decimal string with at most 2 decimal places')
const idMessage = 'must contain 32 to 36 letters, digits, underscores, or hyphens'
export const clientOrderId = z.string(idMessage).check(z.regex(/^[a-zA-Z0-9_-]{32,36}$/, idMessage))

// Only use with schemas that provide the client's exact failure messages.
export const assertInput = (schema, value, prefix = '') => {
  const result = z.safeParse(schema, value)
  if (!result.success) throw new TypeError(prefix + result.error.issues[0].message)
}
