import { endpoints } from './endpointsMaster.js'
import * as asserts from './endpointAsserts.js'
import { consumeOrderGuard } from './orderPreparation.js'
import { logAndRethrow } from './logError.js'

/** Validate once at the transport boundary and preserve the original failure for reconciliation. */
export const apiClient = async (main, key, payload, send) => {
  try {
    if (typeof key !== 'string' || !Object.hasOwn(endpoints, key)) throw new Error('Invalid core request.')
    if (key === 'placeOrder' && !consumeOrderGuard(main, payload)) {
      throw new TypeError('Use placeOrder, createLimitOrder or createMarketOrder to submit guarded orders')
    }
    asserts[key](payload)
    return await send(main, endpoints[key], payload)
  } catch (error) {
    return await logAndRethrow(main, error, key, payload)
  }
}

/** Encode the exact bytes to sign, with a new timestamp for each authenticated request. */
export const requestParams = ({ security }, payload) => {
  const signed = security === 'TRADE' || security === 'USER_DATA'
  const params = { ...payload }
  if (signed || security === 'USER_STREAM') {
    params.timestamp = Date.now()
    params.recvWindow = payload.recvWindow ?? 5000
  } else {
    delete params.timestamp
    delete params.recvWindow
  }
  const query = Object.entries(params)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => encodeURIComponent(key) + '=' + encodeURIComponent(value))
    .join('&')
  return { signed, query }
}

/** Build the same URL, form body and headers in both runtimes. */
export const requestParts = (main, { path, method }, query, signature) => {
  const data = signature === undefined ? query : query + '&signature=' + signature
  const headers = { 'X-MBX-APIKEY': main.API_KEY }
  let url = main.baseUrl + path
  if (method === 'GET' || method === 'DELETE') {
    if (data) url += '?' + data
  } else if (data) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
    return { url, headers, body: data }
  }
  return { url, headers }
}

/** Decode both single and batched responses with the same empty-body and validation rules. */
export const parseResponse = (endpoint, status, statusText, text) => {
  if (!(status >= 200 && status < 300)) {
    const label = statusText ? status + ' (' + statusText + ')' : status
    throw new Error('Request failed with status ' + label + '. Body: ' + text)
  }
  if (!text.trim()) {
    if (endpoint.allowEmpty) return null
    throw new Error('Request succeeded with status ' + status + ', but returned an empty body')
  }
  const data = JSON.parse(text)
  if (endpoint.validateResponse && !endpoint.validateResponse(data)) throw new Error('Binance returned an invalid response')
  return data
}
