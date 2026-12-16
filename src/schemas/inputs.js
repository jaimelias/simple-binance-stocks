import * as z from 'zod/mini'
import { boolean, choice, decimal, integer, nonnegativeInt, price, recvWindow, side, text, tradingSession } from './fields.js'
import { placement, requests } from './requests.js'

export const quoteConcurrency = integer(1, 4)
const amountError = 'amountInUSD must be a finite number greater than zero'
const spreadError = 'maxSpreadPercent must be a finite number greater than 0 and at most 2'
export const amountInUSD = z.number(amountError).check(z.gt(0, amountError))
export const maxSpreadPercent = z.number(spreadError).check(z.gt(0, spreadError), z.lte(2, spreadError))
export const bufferSteps = nonnegativeInt
/** @typedef {Readonly<import('./requests.js').RequestParams['placeOrder'] & {clientOrderId: string, quantityMode: 'EXACT', maxSpreadPercent: number}>} FinalOrder */
/** @type {z.ZodMiniCustom<(finalOrder: FinalOrder) => unknown>} */
export const beforeSubmit = z.custom(value => typeof value === 'function', 'beforeSubmit must be a function')
const quantityMode = choice('EXACT', 'ESTIMATED_EXIT')
export const positions = z.nullable(z.custom(Array.isArray, 'positions must be null or an array of { symbol } objects'))

const optional = z.optional
const numeric = z.union([decimal, amountInUSD])
const entryPrice = z.union([price, amountInUSD])
const window = {
  startTime: optional(nonnegativeInt), endTime: optional(nonnegativeInt), recvWindow: optional(recvWindow)
}
const sell = { bufferSteps: optional(bufferSteps), beforeSubmit: optional(beforeSubmit) }
const sizing = { ...sell, maxSellQuantity: optional(decimal), maxSpreadPercent: optional(maxSpreadPercent) }
const order = z.strictObject({
  ...placement, side: optional(side), recvWindow: optional(recvWindow),
  price: optional(entryPrice), quantity: optional(numeric), notional: optional(numeric)
})
const monetary = z.omit(order, { orderType: true, price: true, quantity: true, notional: true, tradingSession: true })

// Public methods accept fewer fields than the REST adapter. Derive the key sets and
// the input types here. Values are checked in stages so defaults and error order stay intact.
export const inputs = {
  cancelOrder: z.omit(requests.cancelOrder, { timestamp: true }),
  cancelAllOrders: z.omit(requests.cancelAllOrders, { timestamp: true }),
  getOpenOrders: z.omit(requests.openOrders, { timestamp: true }),
  getOrder: z.omit(requests.orderDetail, { timestamp: true }),
  getOrderHistory: z.omit(requests.orderHistory, { timestamp: true }),
  getTradeHistory: z.omit(requests.tradeHistory, { timestamp: true }),
  getFundingWallet: z.pick(requests.fundingWallet, { recvWindow: true }),
  getEquityWallet: z.strictObject({ ...window, includeQuotes: optional(boolean) }),
  getPortfolio: z.strictObject(window),
  createMarketOrder: z.extend(monetary, { ...sizing, amountInUSD }),
  createLimitOrder: z.extend(monetary, {
    ...sizing, amountInUSD, entryPrice, tradingSession, rejectMarketable: optional(boolean)
  }),
  placeOrder: z.extend(order, { ...sizing, quantityMode: optional(quantityMode) }),
  sellPositions: z.strictObject(sell),
  position: z.strictObject({ symbol: text }),
  prepareSellQuantity: z.strictObject({ quantity: decimal, stepSize: decimal, bufferSteps }),
  order
}

/** @typedef {{[K in keyof typeof inputs]: z.infer<(typeof inputs)[K]>}} UserParams */

// Check the cap and buffer values before checking whether the side and mode allow them.
export const sellOptions = z.any().check(z.superRefine(({ side, bufferSteps, maxSellQuantity, quantityMode: mode }, ctx) => {
  const adjusted = bufferSteps !== undefined || maxSellQuantity !== undefined
  if (adjusted && side !== 'SELL') return ctx.addIssue('bufferSteps and maxSellQuantity are only supported for SELL orders')
  if (mode !== undefined && !z.validate(quantityMode, mode)) return ctx.addIssue('quantityMode must be EXACT or ESTIMATED_EXIT')
  if (adjusted && mode === 'EXACT') return ctx.addIssue('EXACT quantityMode forbids bufferSteps and maxSellQuantity')
  if (mode === 'ESTIMATED_EXIT' && side !== 'SELL') ctx.addIssue('ESTIMATED_EXIT quantityMode is only supported for SELL orders')
}))
