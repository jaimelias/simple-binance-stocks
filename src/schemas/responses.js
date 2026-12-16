import * as z from 'zod/mini'
import { boolean, choice, side, text } from './fields.js'

// Custom adapters can supply getters. Preserve repeated reads and short-circuiting
// without checking property presence or visiting unrelated fields.
/**
 * @template {Record<string, unknown>} T
 * @param {(value: Record<string, unknown>) => boolean} check
 * @returns {z.ZodMiniCustom<T>}
 */
const response = check => z.custom(value =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && check(value))

/**
 * @template {string} S
 * @template {string} K
 * @param {z.core.$ZodType<S>} status
 * @param {K} id
 * @returns {z.ZodMiniCustom<{ status: 'F' } | ({ status: Exclude<S, 'F'> } & Record<K, string>)>}
 */
const acknowledgement = (status, id) => response(value => z.validate(status, value.status) &&
  (value.status === 'F' || z.validate(text, value[id])))

export const orderAck = acknowledgement(choice('S', 'F'), 'orderId')
export const conversionAck = acknowledgement(choice('P', 'S', 'F'), 'issuerRequestId')
/** @type {z.ZodMiniCustom<{ success: boolean }>} */
export const successAck = response(value => z.validate(boolean, value.success))
/** @type {z.ZodMiniCustom<{ listenKey: string }>} */
export const listenAck = response(value => z.validate(text, value.listenKey))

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
export const safeInteger = z.int()
export const tradability = choice('BUY_SELL', 'BUY', 'SELL', 'NONE')
/** @type {z.ZodMiniCustom<{ symbol: string }>} */
export const symbolRow = response(row => typeof row.symbol === 'string' && !!row.symbol.trim())
/** @type {z.ZodMiniCustom<{ asset: string }>} */
export const fundingRow = response(row => typeof row.asset === 'string' && !!row.asset.trim())
/** @type {z.ZodMiniCustom<{ executionId: string, side: z.infer<typeof side>, quote?: 'USDC' }>} */
export const tradeRow = response(row => typeof row.executionId === 'string' && !!row.executionId.trim() &&
  z.validate(side, row.side) && (row.quote === undefined || row.quote === 'USDC'))
