import { getNyMarketSession } from './utilities/getNyMarketSession.js'
import {getExchangeInfo} from './getters/getExchangeInfo.js'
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

const exchangeInfoRequests = new WeakMap()

const freezeExchangeInfo = value => {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(freezeExchangeInfo)
    Object.freeze(value)
  }
  return value
}

export default class BinanceStocksCore {

  constructor(options = {}) {

    this.estimatedExitBuffer = estimatedExitBufferValue(options.estimatedExitBuffer)

    this.errorLogger = typeof options.errorLogger === 'function' 
      ? options.errorLogger
      : (err) => { console.error(err) }

    const baseUrl = options.baseUrl ?? 'https://api.binance.com'

    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.API_KEY = options.API_KEY;
    this.API_SECRET = options.API_SECRET;

    this.exchangeInfo = null;

  }

  static getNyMarketSession(date) {
    return getNyMarketSession(date);
  }

  async getQuote(symbol) {
    const quote = await this.apiClient('quote', { symbol })
    if (quote === null || typeof quote !== 'object' || Array.isArray(quote)) return quote
    const result = { ...quote }
    for (const field of ['bidPrice', 'askPrice']) {
      if (typeof result[field] === 'string') {
        result[field] = /^\d+(?:\.\d+)?$/.test(result[field]) ? Number(result[field]) : NaN
      }
    }
    return result
  }

  async getExchangeInfo() {
    if (exchangeInfoRequests.has(this)) return exchangeInfoRequests.get(this)
    if (this.exchangeInfo) return this.exchangeInfo
    const request = getExchangeInfo(this)
      .then(freezeExchangeInfo)
      .finally(() => { exchangeInfoRequests.delete(this) })
    exchangeInfoRequests.set(this, request)
    return request
  }

  async getSymbolInfo(symbol) {
    return getSymbolInfo(this, symbol)
  }

  /** Size a LIMIT order with a default 2% spread limit and optional rejectMarketable. */
  async createLimitOrder(options) { return createLimitOrder(this, options) }

  /** Submit a MARKET buy by notional or size a sell using the bid, with a default 2% spread limit. */
  async createMarketOrder(options) { return createMarketOrder(this, options) }

  /** Validate and submit an explicit Binance order with optional SELL sizing. */
  async placeOrder(params) { return placeOrder(this, params) }

  /** Submit MARKET sells for all or selected positions from getEquityWallet. */
  async sellPositions(positions, options = {}) { return sellPositions(this, positions, options) }

  /** Request cancellation and return Binance's acknowledgement. */
  async cancelOrder(options) { return cancelOrder(this, options) }

  /** Request cancellation of all open orders in one call. */
  async cancelAllOrders(options = {}) { return cancelAllOrders(this, options) }

  /** Return raw order detail by orderId, clientOrderId, or both. */
  async getOrder(options) { return getOrder(this, options) }

  /** Return the raw array of open orders. */
  async getOpenOrders(options = {}) { return getOpenOrders(this, options) }

  /** Return one raw page of order history for the required time window. */
  async getOrderHistory(options) { return getOrderHistory(this, options) }

  /** Return one raw page of fills for the required time window. */
  async getTradeHistory(options) { return getTradeHistory(this, options) }

  /** Estimate equity holdings, remaining cost basis, and current bid-based PnL. */
  async getEquityWallet(options = {}) { return getEquityWallet(this, options) }

  /** Read the USDC Funding Wallet, including locked funds. */
  async getFundingWallet(options = {}) { return getFundingWallet(this, options) }

  /** Report estimated holdings at current bids and current funding cash. */
  async getPortfolio(options = {}) { return getPortfolio(this, options) }
}
