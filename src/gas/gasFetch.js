import { getSignature } from './gasCrypto.js'
import { requestParams, requestParts, parseResponse } from '../utilities/rest.js'
import { endpoints } from '../utilities/endpointsMaster.js'
import { quote } from '../utilities/endpointAsserts.js'
import { logAndRethrow } from '../utilities/logError.js'

const statusText = {
  400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
  418: 'IP Banned', 429: 'Too Many Requests', 500: 'Internal Server Error'
}

/** Use the same encoding and response handling for UrlFetchApp.fetch and fetchAll. */
const request = (main, endpoint, payload) => {
  const { signed, query } = requestParams(endpoint, payload)
  const signature = signed ? getSignature(query, main.API_SECRET) : undefined
  const { url, headers, body } = requestParts(main, endpoint, query, signature)
  return {
    url, method: endpoint.method.toLowerCase(), headers, muteHttpExceptions: true, escaping: false,
    ...(body !== undefined && { payload: body })
  }
}

const parse = (endpoint, response) => {
  const status = response.getResponseCode()
  return parseResponse(endpoint, status, statusText[status] ?? 'Unknown Status', response.getContentText())
}

/** Send one request, including every order and its independent spread check. */
export const gasFetch = (main, endpoint, payload) => {
  const { url, ...options } = request(main, endpoint, payload)
  return parse(endpoint, UrlFetchApp.fetch(url, options))
}

/** Apps Script fetch is synchronous. Batch only validated reads for independent valuations. */
export const gasValuationQuotes = async (main, symbols) => {
  try {
    if (!Array.isArray(symbols) || !symbols.length || symbols.length > main.quoteConcurrency) {
      throw new RangeError('Invalid valuation batch size')
    }
    const requests = symbols.map(symbol => request(main, endpoints.quote, quote({ symbol })))
    const responses = UrlFetchApp.fetchAll(requests)
    if (!Array.isArray(responses) || responses.length !== requests.length) {
      throw new Error('Incomplete valuation quote batch')
    }
    return responses.map(response => parse(endpoints.quote, response))
  } catch (error) {
    return await logAndRethrow(main, error)
  }
}
