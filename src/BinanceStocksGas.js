import BinanceStocksCore from './BinanceStocksCore.js'
import { apiClient } from './utilities/rest.js'
import { gasFetch, gasValuationQuotes } from './gas/gasFetch.js'
import { createClientOrderId } from './gas/gasOrderId.js'

export default class BinanceStocks extends BinanceStocksCore {
  createClientOrderId() { return createClientOrderId() }

  apiClient(key, payload = {}) { return apiClient(this, key, payload, gasFetch) }

  /** Native batches bypass both methods, so honor overrides through the shared quote path. */
  fetchValuationQuotes(symbols) {
    if (this.getQuote !== defaultGetQuote || this.apiClient !== defaultApiClient) {
      return super.fetchValuationQuotes(symbols)
    }
    return gasValuationQuotes(this, symbols)
  }
}

// Capture the original methods before a caller can customize an instance, subclass or prototype.
const { getQuote: defaultGetQuote, apiClient: defaultApiClient } = BinanceStocks.prototype
