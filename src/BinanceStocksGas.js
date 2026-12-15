import BinanceStocksCore from './BinanceStocksCore.js'
import { apiClient } from './utilities/rest.js'
import { gasFetch, gasValuationQuotes } from './gas/gasFetch.js'
import { createClientOrderId } from './gas/gasOrderId.js'

export default class BinanceStocks extends BinanceStocksCore {
  createClientOrderId() { return createClientOrderId() }

  apiClient(key, payload = {}) { return apiClient(this, key, payload, gasFetch) }

  /** Use the native batch transport for a bounded group of valuation quotes. */
  fetchValuationQuotes(symbols) { return gasValuationQuotes(this, symbols) }
}
