import * as z from 'zod/mini'
import { boolean, choice, clientOrderId, decimal, integer, nonnegativeInt, orderType, price, recvWindow, side, text, tradingSession } from './fields.js'

const optional = z.optional
const statuses = ['FILLED', 'PARTIALLY_FILLED', 'CANCELED', 'EXPIRED', 'REJECTED']
const statusMessage = `must be a comma-separated list of: ${statuses.join(', ')}`
const orderStatus = z.string(statusMessage).check(
  z.refine(value => value.split(',').every(status => statuses.includes(status)), statusMessage))
const size = optional(integer(1, 100))
const history = {
  startTime: nonnegativeInt, endTime: nonnegativeInt, current: optional(integer(1)), size,
  symbol: optional(text), side: optional(side)
}
const transport = { timestamp: optional(nonnegativeInt), recvWindow: optional(recvWindow) }
const empty = z.strictObject(transport)
export const placement = {
  symbol: text, quoteAsset: optional(choice('USDC')), side, orderType,
  price: optional(price), quantity: optional(decimal), notional: optional(decimal),
  timeInForce: optional(choice('DAY', 'GTC')), tradingSession: optional(tradingSession),
  walletType: optional(choice('CARD', 'MAIN')), clientOrderId: optional(clientOrderId), tokenize: optional(boolean)
}

export const requests = {
  exchangeInfo: z.strictObject({ ...transport, symbol: optional(text) }),
  tokenizedAssets: empty,
  quote: z.strictObject({ ...transport, symbol: text }),
  placeOrder: z.strictObject({ ...transport, ...placement }),
  cancelOrder: z.strictObject({ ...transport, orderId: text }),
  cancelAllOrders: empty,
  openOrders: empty,
  orderHistory: z.strictObject({ ...transport, ...history, orderType: optional(orderType), orderStatus: optional(orderStatus) }),
  orderDetail: z.strictObject({ ...transport, orderId: optional(text), clientOrderId: optional(text) }),
  tradeHistory: z.strictObject({ ...transport, ...history, orderId: optional(text) }),
  mint: z.strictObject({ ...transport, underlyingAsset: text, underlyingAssetAmount: decimal, clientOrderId: optional(clientOrderId) }),
  redeem: z.strictObject({ ...transport, tokenizedAsset: text, tokenizedAssetAmount: decimal, clientOrderId: optional(clientOrderId) }),
  conversionStatus: z.strictObject({ ...transport, issuerRequestId: text, convertType: choice('MINT', 'REDEEM') }),
  conversionHistory: z.strictObject({ ...transport, startTime: optional(nonnegativeInt), endTime: optional(nonnegativeInt), lastId: optional(nonnegativeInt), size }),
  disclaimer: empty,
  listenKey: empty,
  fundingWallet: z.strictObject({ ...transport, asset: optional(text), needBtcValuation: optional(boolean) })
}

/** @typedef {{[K in keyof typeof requests]: z.infer<(typeof requests)[K]>}} RequestParams */

// Run relational checks only after individual fields pass, on the original payload.
const timeRange = z.custom(
  /** @param {RequestParams['conversionHistory']} p */
  p => p.startTime === undefined || p.endTime === undefined || p.startTime <= p.endTime,
  '.startTime must not exceed endTime')
const forbidden = field => `.${field} is forbidden for this order type and side`
/** @param {RequestParams['placeOrder']} p */
const checkOrder = (p, ctx) => {
  if (p.side === 'SELL' && p.walletType === 'MAIN') {
    return ctx.addIssue(': SELL orders settle to CARD; walletType MAIN is not allowed')
  }
  if (p.orderType === 'LIMIT') {
    for (const field of ['price', 'quantity', 'tradingSession']) {
      if (p[field] === undefined) return ctx.addIssue(`.${field} is required for LIMIT orders`)
    }
    if (p.notional !== undefined) return ctx.addIssue(forbidden('notional'))
    const fractional = /[1-9]/.test(p.quantity.split('.')[1] || '')
    if (fractional && p.timeInForce === 'GTC' && !['EXTENDED', '24H'].includes(p.tradingSession)) {
      ctx.addIssue(': fractional GTC orders require tradingSession EXTENDED or 24H')
    }
    return
  }
  if (p.price !== undefined) return ctx.addIssue(forbidden('price'))
  if (p.tradingSession !== undefined) return ctx.addIssue(forbidden('tradingSession'))
  if (p.timeInForce === 'GTC') return ctx.addIssue(': GTC requires a LIMIT order')
  const required = p.side === 'BUY' ? 'notional' : 'quantity'
  const excluded = p.side === 'BUY' ? 'quantity' : 'notional'
  if (p[required] === undefined) return ctx.addIssue(`.${required} is required for ${p.side} MARKET orders`)
  if (p[excluded] !== undefined) ctx.addIssue(forbidden(excluded))
}

/** @type {Partial<Record<keyof RequestParams, z.core.$ZodType>>} */
export const combinations = {
  placeOrder: z.any().check(z.superRefine(checkOrder)),
  orderDetail: z.custom(
    /** @param {RequestParams['orderDetail']} p */
    p => p.orderId !== undefined || p.clientOrderId !== undefined, ': orderId or clientOrderId is required'),
  tradeHistory: timeRange,
  orderHistory: timeRange,
  conversionHistory: timeRange
}
