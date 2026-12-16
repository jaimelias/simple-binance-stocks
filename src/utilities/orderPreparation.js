import { validate } from 'zod/mini'
import { assertInput, boolean, price } from '../schemas/fields.js'
import { beforeSubmit as callback, sellOptions } from '../schemas/inputs.js'
import { combinations, placement } from '../schemas/requests.js'
import { tradability } from '../schemas/responses.js'
import { placeOrder as assertOrder } from './endpointAsserts.js'
import { decimalValue, normalizeSymbol, quotePrice } from './publicInputs.js'
import { logAndRethrow } from './logError.js'
import { automaticSellQuantity, bufferSellQuantity, validateBufferSteps } from './prepareSellQuantity.js'

const guardedOrders = new WeakMap()

/** Let an adapter consume a single submission authorized by the shared order guard. */
export const consumeOrderGuard = (main, payload) => {
  if (guardedOrders.get(payload) !== main) return false
  guardedOrders.delete(payload)
  return true
}

/** @typedef {Pick<import('../schemas/inputs.js').UserParams['placeOrder'], 'bufferSteps' | 'maxSellQuantity' | 'beforeSubmit' | 'quantityMode'>} Sizing */

/** @param {Sizing} options */
export const validatePlacementOptions = (side, options) => {
  const { bufferSteps, maxSellQuantity, beforeSubmit, quantityMode } = options
  if (beforeSubmit !== undefined) assertInput(callback, beforeSubmit)
  if (bufferSteps !== undefined) validateBufferSteps(bufferSteps)
  const cap = maxSellQuantity === undefined ? undefined : decimalValue(maxSellQuantity, 'maxSellQuantity', { stringOnly: true })
  assertInput(sellOptions, { side, bufferSteps, maxSellQuantity, quantityMode })
  return { bufferSteps, cap, maxSellQuantity, quantityMode }
}

export const hasSellSizing = (main, payload, { bufferSteps, cap, quantityMode }) => {
  if (quantityMode === 'EXACT') return false
  const reserve = payload.side === 'SELL' ? main.estimatedExitBuffer : undefined
  if (quantityMode === 'ESTIMATED_EXIT' && bufferSteps === undefined && reserve === undefined) {
    throw new TypeError('ESTIMATED_EXIT requires estimatedExitBuffer or explicit bufferSteps')
  }
  return bufferSteps !== undefined || cap !== undefined || reserve !== undefined
}

/** @typedef {import('./decimal.js').default} Decimal */
/** @typedef {{price?: Decimal, quantity?: Decimal, notional?: Decimal}} OrderValues */

/** Keep parsed decimals separate from the original strings used for signing.
 * @param {Decimal} [amount] Validated amount for monetary orders.
 */
export const preparePlacement = (payload, amount) => {
  /** @type {OrderValues} */
  const values = {}
  payload.symbol = normalizeSymbol(payload.symbol)
  // Insert the monetary field before defaults to preserve the signed parameter order.
  if (amount) {
    if (payload.orderType === 'MARKET' && payload.side !== 'SELL') {
      values.notional = amount
      payload.notional = amount.toString()
    } else payload.quantity = '1'
  }
  for (const [field, fallback] of Object.entries({ side: 'BUY', timeInForce: 'DAY', quoteAsset: 'USDC' })) {
    if (payload[field] === null) throw new TypeError(`${field} cannot be null`)
    if (payload[field] === undefined) payload[field] = fallback
  }
  for (const field of amount ? ['price'] : ['price', 'quantity', 'notional']) {
    if (payload[field] === undefined) continue
    const decimal = decimalValue(payload[field], field)
    values[field] = decimal
    if (typeof payload[field] === 'number') payload[field] = decimal.toString()
    if (field === 'price' && !validate(price, typeof payload.price === 'string' ? payload.price : decimal.toString())) {
      throw new TypeError('price must have at most 2 decimal places')
    }
  }
  return { payload, values, amount }
}

/** Check the order before any lookup. Only the quantity can change during sizing. */
export const loadPlacementRules = (main, order, adjustQuantity = false) => {
  const { payload } = order
  // Numbers are already strings here. A caller's Decimal can override isZero().
  if (adjustQuantity && typeof payload.quantity !== 'string') decimalValue(payload.quantity, 'quantity')
  order.checkedQuantity = assertOrder(adjustQuantity ? { ...payload, quantity: '1' } : payload).quantity
  return loadOrderRules(main, payload.symbol)
}

/** Size once, cap before buffering, and leave unsized order strings untouched.
 * @param {{ bid?: Decimal, round?: boolean }} options
 */
export const sizeOrder = (main, { payload, values, amount }, { stepSize }, sizing, options = {}) => {
  const { bufferSteps, cap, quantityMode } = sizing
  if (quantityMode === 'EXACT') return
  let quantity = values.quantity
  const { bid, round } = options
  if (amount) {
    const reference = bid ?? values.price
    quantity = amount.divToInt(reference.times(stepSize)).times(stepSize)
  }
  const reserve = payload.side === 'SELL' ? main.estimatedExitBuffer : undefined
  const roundDown = bufferSteps !== undefined || cap !== undefined || round
  const adjust = roundDown || reserve !== undefined
  if (!amount && !adjust) return

  // Unadjusted LIMITs report a rounded zero through the endpoint schema.
  const custom = typeof payload.quantity !== 'string'
  if (custom || (amount && (bid || adjust))) quantity = decimalValue(quantity, 'quantity')

  // Custom Decimals observe both cap comparisons before serialization.
  if (cap && quantity.gt(custom ? sizing.maxSellQuantity : cap)) quantity = cap
  const automatic = bufferSteps === undefined && reserve !== undefined
  const fullCap = cap && (custom || (amount && automatic)) && quantity.gte(cap.divToInt(stepSize).times(stepSize))
  if (custom && quantity !== cap) {
    quantity = decimalValue(quantity.toString(), 'quantity', { stringOnly: true })
    // An overridden comparison or serializer can leave the parsed quantity above the cap.
    if (cap && quantity.gt(cap)) quantity = cap
  }
  if (automatic && (!amount || fullCap)) {
    quantity = automaticSellQuantity(quantity, stepSize, reserve)
  } else if (roundDown) {
    quantity = bufferSellQuantity(quantity, stepSize, bufferSteps ?? 0)
  }
  values.quantity = quantity
  payload.quantity = quantity.toString()
}

/** Validate a separate rule snapshot from the client cache for each placement. */
export const loadOrderRules = async (main, symbol) => {
  const rules = await main.getSymbolInfo(symbol)
  if (!rules || rules.symbol !== symbol || !validate(tradability, rules.tradability)) {
    throw new TypeError(`Missing or malformed symbol rules for ${symbol}`)
  }
  const parsed = { ...rules }
  for (const field of ['stepSize', 'minQty', 'maxQty', 'minNotional', 'maxNotional']) {
    if (field === 'minQty' && rules[field] === undefined) continue
    parsed[field] = decimalValue(rules[field], `symbol.${field}`, {
      positive: field !== 'minQty' && field !== 'minNotional', stringOnly: true
    })
  }
  if ((parsed.minQty !== undefined && parsed.minQty.gt(parsed.maxQty)) || parsed.minNotional.gt(parsed.maxNotional)) {
    throw new TypeError('Symbol minimum exceeds maximum')
  }
  return parsed
}

/** Reject sizes and sessions that violate the fetched symbol rules.
 * @param {OrderValues} [values] Parsed operands when available.
 */
export const validateOrderRules = (payload, rules, estimatedNotional, values = {}) => {
  if (rules.tradability !== 'BUY_SELL' && rules.tradability !== payload.side) {
    throw new RangeError(`${payload.symbol} does not allow ${payload.side} orders`)
  }
  let quantity
  if (payload.quantity !== undefined) {
    quantity = values.quantity ?? decimalValue(payload.quantity, 'quantity')
    if (!quantity.mod(rules.stepSize).isZero()) throw new RangeError('quantity must be an exact stepSize increment')
    if ((rules.minQty !== undefined && quantity.lt(rules.minQty)) || quantity.gt(rules.maxQty)) {
      throw new RangeError('quantity is outside symbol bounds')
    }
  }
  if (payload.orderType === 'LIMIT') {
    const requireFlag = field => {
      if (!validate(boolean, rules[field])) throw new TypeError(`Missing or malformed symbol.${field}`)
      if (!rules[field]) throw new RangeError(`${payload.symbol} does not support ${field}`)
    }
    if (payload.tradingSession !== 'RTH') requireFlag('extendedSession')
    if (payload.tradingSession === '24H') requireFlag('overnightSupported')
    if (!quantity.isInteger()) {
      requireFlag(payload.tradingSession === 'RTH' ? 'fractionable' : 'fractionableEh')
    }
  }
  const notional = payload.notional !== undefined ? values.notional ?? decimalValue(payload.notional, 'notional')
    : payload.price !== undefined ? quantity.times(values.price ?? payload.price) : estimatedNotional
  validateNotional(notional, rules)
}

const validateNotional = (notional, rules) => {
  if (notional && (notional.lt(rules.minNotional) || notional.gt(rules.maxNotional))) {
    throw new RangeError('notional is outside symbol bounds')
  }
}

/** Check the opposing quote with exact decimals; this cannot guarantee a resting order. */
const assertNonMarketable = (payload, price, reference) => {
  const field = payload.side === 'BUY' ? 'askPrice' : 'bidPrice'
  const marketable = payload.side === 'BUY' ? price.gte(reference) : price.lte(reference)
  if (marketable) {
    throw new RangeError(`rejectMarketable: ${payload.side} limit price ${payload.price} is marketable against ${field} ${reference}`)
  }
}

/** Compare midpoint spread percentages without rounding or division. */
const assertMaxSpread = (bid, ask, maxSpreadPercent) => {
  if (ask.lt(bid)) throw new RangeError('quote.askPrice must be greater than or equal to quote.bidPrice')
  if (ask.minus(bid).times(200).gt(ask.plus(bid).times(maxSpreadPercent))) {
    throw new RangeError(`maxSpreadPercent: quote spread exceeds ${maxSpreadPercent}% (bid ${bid}, ask ${ask})`)
  }
}

// Reread both getters for the spread. Reuse the parsed bid only for an identical wire value.
export const orderBid = (quote, symbol, previous) => {
  if (quote?.symbol !== undefined && normalizeSymbol(quote.symbol) !== symbol) {
    throw new TypeError('quote.symbol does not match the order symbol')
  }
  const raw = quote?.bidPrice
  return previous && previous.raw === raw ? previous : { quote, raw, bid: quotePrice(raw, 'bidPrice') }
}

const prepareOrder = async (main, order, rules, options) => {
  const { payload, values, checkedQuantity } = order
  const { estimatedNotional, estimateMarketSellNotional, rejectMarketable, maxSpreadPercent = 2, sizingQuote } = options
  if (!Object.hasOwn(order, 'checkedQuantity')) {
    // sellPositions builds its first complete order after sizing.
    assertOrder(payload)
  } else if (payload.quantity !== checkedQuantity) {
    assertInput(placement.quantity, payload.quantity, 'placeOrder.quantity ')
    assertInput(combinations.placeOrder, payload, 'placeOrder')
  }
  validateOrderRules(payload, rules, estimatedNotional, values)
  const quote = sizingQuote ? sizingQuote.quote : await main.getQuote(payload.symbol)
  let bid
  try {
    bid = orderBid(quote, payload.symbol, sizingQuote).bid
    const ask = quotePrice(quote?.askPrice, 'askPrice')
    assertMaxSpread(bid, ask, maxSpreadPercent)
    if (rejectMarketable) assertNonMarketable(payload, values.price, payload.side === 'BUY' ? ask : bid)
  } catch (error) {
    return await logAndRethrow(main, error)
  }
  if (estimateMarketSellNotional) validateNotional(values.quantity.times(bid), rules)
  if (payload.clientOrderId === undefined) {
    payload.clientOrderId = main.createClientOrderId()
    assertInput(placement.clientOrderId, payload.clientOrderId, 'placeOrder.clientOrderId ')
  }
}

/** Validate, check the spread against one quote, and submit once with a reconciliation ID. */
export const submitOrder = async (main, order, rules, options = {}) => {
  const { payload } = order
  await prepareOrder(main, order, rules, options)
  if (options.beforeSubmit !== undefined) {
    try {
      await options.beforeSubmit(Object.freeze({ ...payload, maxSpreadPercent: options.maxSpreadPercent ?? 2, quantityMode: 'EXACT' }))
    } catch (error) {
      return await logAndRethrow(main, error, 'placeOrder', payload)
    }
  }
  guardedOrders.set(payload, main)
  try {
    return await main.apiClient('placeOrder', payload)
  } finally {
    guardedOrders.delete(payload)
  }
}
