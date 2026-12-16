import * as z from 'zod/mini'
import { assertInput, plainObject } from '../schemas/fields.js'
import { requests, combinations } from '../schemas/requests.js'

// Required keys precede bad values. Validate the shape in caller order and keep the
// original payload for signing and the one-use order guard, including omitted undefineds.
/**
 * @template {keyof typeof requests} K
 * @param {K} name
 * @returns {(payload?: unknown) => import('../schemas/requests.js').RequestParams[K]}
 */
const assertion = name => {
  const { shape } = requests[name]
  const required = Object.keys(shape).filter(key => shape[key].type !== 'optional')
  const combination = combinations[name]
  return (payload = {}) => {
    if (!z.validate(plainObject, payload)) throw new TypeError(`${name}: payload must be a plain object`)
    for (const key of required) {
      if (payload[key] === undefined) throw new TypeError(`${name}.${key} is required`)
    }
    for (const [key, value] of Object.entries(payload)) {
      if (value === undefined) continue
      if (!Object.hasOwn(shape, key)) throw new TypeError(`${name}.${key} is not allowed`)
      assertInput(shape[key], value, `${name}.${key} `)
    }
    if (combination) assertInput(combination, payload, name)
    return /** @type {import('../schemas/requests.js').RequestParams[K]} */ (payload)
  }
}

export const exchangeInfo = assertion('exchangeInfo')
export const tokenizedAssets = assertion('tokenizedAssets')
export const quote = assertion('quote')
export const placeOrder = assertion('placeOrder')
export const cancelOrder = assertion('cancelOrder')
export const cancelAllOrders = assertion('cancelAllOrders')
export const openOrders = assertion('openOrders')
export const orderHistory = assertion('orderHistory')
export const orderDetail = assertion('orderDetail')
export const tradeHistory = assertion('tradeHistory')
export const mint = assertion('mint')
export const redeem = assertion('redeem')
export const conversionStatus = assertion('conversionStatus')
export const conversionHistory = assertion('conversionHistory')
export const disclaimer = assertion('disclaimer')
export const listenKey = assertion('listenKey')
export const fundingWallet = assertion('fundingWallet')
