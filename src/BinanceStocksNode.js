import BinanceStocksCore from './BinanceStocksCore.js'
import { apiClient } from './utilities/rest.js'
import { nodeFetch } from './node/nodeFetch.js'
import { createClientOrderId } from './node/nodeOrderId.js'

export default class BinanceStocks extends BinanceStocksCore {
  createClientOrderId() { return createClientOrderId() }

  apiClient(key, payload = {}) { return apiClient(this, key, payload, nodeFetch) }
}
