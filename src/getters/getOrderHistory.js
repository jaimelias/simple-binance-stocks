import { publicOptions, normalizeSymbol } from '../utilities/publicInputs.js'
import { orderHistory } from '../utilities/endpointAsserts.js'

/** Fetch exactly one requested page of raw order history. */
export const getOrderHistory = async (main, options) => {
  const payload = { current: 1, size: 20, ...publicOptions(options, 'getOrderHistory') }
  if (payload.symbol !== undefined) payload.symbol = normalizeSymbol(payload.symbol)
  orderHistory(payload)
  return main.apiClient('orderHistory', payload)
}
