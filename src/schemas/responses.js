import * as z from 'zod/mini'
import { boolean, choice, side, text } from './fields.js'

// Check only known fields. Parsing a loose object would also read unknown getters.
// The REST adapter returns the original object, so all extra fields remain available.
const failed = z.object({ status: z.literal('F') })
export const orderAck = z.union([failed, z.object({ status: z.literal('S'), orderId: text })])
export const conversionAck = z.union([failed, z.object({ status: choice('P', 'S'), issuerRequestId: text })])
export const successAck = z.object({ success: boolean })
export const listenAck = z.object({ listenKey: text })

/** @typedef {z.infer<typeof orderAck> & Record<string, unknown>} OrderAck */
/** @typedef {z.infer<typeof successAck> & Record<string, unknown>} SuccessAck */
/**
 * @template {z.core.$ZodType} T
 * @param {T} schema
 * @returns {(value: unknown) => value is z.infer<T> & Record<string, unknown>}
 */
export const accepts = schema => value => z.validate(schema, value)

// Do not traverse rows at the transport boundary. Getters validate them in order.
export const rows = z.custom(Array.isArray)
export const symbolRow = z.object({ symbol: text })
export const tradability = choice('BUY_SELL', 'BUY', 'SELL', 'NONE')
export const fundingRow = z.object({ asset: text })
export const tradeRow = z.object({ executionId: text, side, quote: z.optional(z.literal('USDC')) })
