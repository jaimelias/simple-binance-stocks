import { getSignature } from './nodeCrypto.js'
import { requestParams, requestParts, parseResponse } from '../utilities/rest.js'

/** Send one request using Web Crypto and fetch in Workers or Node. */
export const nodeFetch = async (main, endpoint, payload) => {
  const { signed, query } = requestParams(endpoint, payload)
  const signature = signed ? await getSignature(query, main.API_SECRET) : undefined
  const { url, headers, body } = requestParts(main, endpoint, query, signature)
  const response = await fetch(url, { method: endpoint.method, headers, body })
  return parseResponse(endpoint, response.status, response.statusText, await response.text())
}
