import { validate } from 'zod/mini'
import { quoteConcurrency as concurrency } from './schemas/inputs.js'
import { getNyMarketSession } from './utilities/getNyMarketSession.js'
import { getExchangeInfo } from './getters/getExchangeInfo.js'
import { getSymbolInfo } from './getters/getSymbolInfo.js'
import { createLimitOrder } from './actions/createLimitOrder.js'
import { createMarketOrder } from './actions/createMarketOrder.js'
import { placeOrder } from './actions/placeOrder.js'
import { sellPositions } from './actions/sellPositions.js'
import { cancelOrder } from './actions/cancelOrder.js'
import { cancelAllOrders } from './actions/cancelAllOrders.js'
import { getOrder } from './getters/getOrder.js'
import { getOpenOrders } from './getters/getOpenOrders.js'
import { getOrderHistory } from './getters/getOrderHistory.js'
import { getTradeHistory } from './getters/getTradeHistory.js'
import { getEquityWallet } from './getters/getEquityWallet.js'
import { getFundingWallet } from './getters/getFundingWallet.js'
import { getPortfolio } from './getters/getPortfolio.js'
import { estimatedExitBufferValue } from './utilities/prepareSellQuantity.js'

/** @typedef {import('./schemas/inputs.js').UserParams} UserParams */
/** @typedef {import('./schemas/responses.js').OrderAck} OrderAck */

export default class BinanceStocksCore {

  /** Limit independent valuation reads per snapshot. Order quotes always use a separate request. */
  constructor(options = {}) {
    const { quoteConcurrency = 2 } = options
    if (!validate(concurrency, quoteConcurrency)) {
      throw new RangeError('quoteConcurrency must be an integer from 1 to 4')
    }
    Object.defineProperty(this, 'quoteConcurrency', { value: quoteConcurrency })
    this.estimatedExitBuffer = estimatedExitBufferValue(options.estimatedExitBuffer)
    this.errorLogger = typeof options.errorLogger === 'function' ? options.errorLogger : error => console.error(error)
    const baseUrl = options.baseUrl ?? 'https://api.binance.com'
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.API_KEY = options.API_KEY
    this.API_SECRET = options.API_SECRET
    this.exchangeInfo = null
  }

  static getNyMarketSession(date) {
    return getNyMarketSession(date);
  }

  /** Preserve the exchange's decimal price strings, including trailing zeros and sub-cent precision.
   * @param {import('./schemas/requests.js').RequestParams['quote']['symbol']} symbol
   */
  getQuote(symbol) { return this.apiClient('quote', { symbol }) }

  /** Drain the current group even on synchronous failures, then report the first error in symbol order. */
  async fetchValuationQuotes(symbols) {
    const results = await Promise.allSettled(symbols.map(async symbol => this.getQuote(symbol)))
    return results.map(result => {
      if (result.status === 'rejected') throw result.reason
      return result.value
    })
  }

  /** Preload or reuse the single immutable rule snapshot for this client. */
  getExchangeInfo() { return getExchangeInfo(this) }

  /** Look up the exact ticker in the cached exchange rules. */
  getSymbolInfo(symbol) { return getSymbolInfo(this, symbol) }

  /** Size a LIMIT order with a default 2% spread limit and optional rejectMarketable.
   * @param {UserParams['createLimitOrder']} options
   * @returns {Promise<OrderAck>}
   */
  createLimitOrder(options) { return createLimitOrder(this, options) }

  /** Submit a MARKET buy by notional or size a sell using the bid, with a default 2% spread limit.
   * @param {UserParams['createMarketOrder']} options
   * @returns {Promise<OrderAck>}
   */
  createMarketOrder(options) { return createMarketOrder(this, options) }

  /** Validate and submit an explicit Binance order with optional SELL sizing.
   * @param {UserParams['placeOrder']} params
   * @returns {Promise<OrderAck>}
   */
  placeOrder(params) { return placeOrder(this, params) }

  /** Submit MARKET sells for all or selected positions from getEquityWallet.
   * @param {UserParams['position'][] | null} positions
   * @param {UserParams['sellPositions']} [options]
   */
  sellPositions(positions, options = {}) { return sellPositions(this, positions, options) }

  /** Request cancellation and return Binance's acknowledgement.
   * @param {UserParams['cancelOrder']} options
   * @returns {Promise<OrderAck>}
   */
  cancelOrder(options) { return cancelOrder(this, options) }

  /** Request cancellation of all open orders in one call.
   * @param {UserParams['cancelAllOrders']} [options]
   * @returns {Promise<import('./schemas/responses.js').SuccessAck>}
   */
  cancelAllOrders(options = {}) { return cancelAllOrders(this, options) }

  /** Return raw order detail by orderId, clientOrderId, or both.
   * @param {UserParams['getOrder']} options
   */
  getOrder(options) { return getOrder(this, options) }

  /** Return the raw array of open orders.
   * @param {UserParams['getOpenOrders']} [options]
   */
  getOpenOrders(options = {}) { return getOpenOrders(this, options) }

  /** Return one raw page of order history for the required time window.
   * @param {UserParams['getOrderHistory']} options
   */
  getOrderHistory(options) { return getOrderHistory(this, options) }

  /** Return one raw page of fills for the required time window.
   * @param {UserParams['getTradeHistory']} options
   */
  getTradeHistory(options) { return getTradeHistory(this, options) }

  /** Return exact share strings and cost basis. Set includeQuotes to false for a history-only read.
   * @param {UserParams['getEquityWallet']} [options]
   */
  getEquityWallet(options = {}) { return getEquityWallet(this, options) }

  /** Read the USDC Funding Wallet, including locked funds.
   * @param {UserParams['getFundingWallet']} [options]
   */
  getFundingWallet(options = {}) { return getFundingWallet(this, options) }

  /** Return numeric valuations, unbuffered amountExact share caps and a fresh USDC breakdown.
   * @param {UserParams['getPortfolio']} [options]
   */
  getPortfolio(options = {}) { return getPortfolio(this, options) }
}
