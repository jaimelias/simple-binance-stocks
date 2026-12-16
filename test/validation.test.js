import test from 'node:test'
import assert from 'node:assert/strict'
import * as validate from '../src/utilities/endpointAsserts.js'
import { endpoints } from '../src/utilities/endpointsMaster.js'
import { parseResponse, requestParams } from '../src/utilities/rest.js'
import GasClient from '../src/BinanceStocksGas.js'

const id = 'a_-1'.repeat(8)
const range = { startTime: 0, endTime: 0, size: 100, current: 1 }
const buy = { symbol: 'AAPL', side: 'BUY', orderType: 'MARKET', notional: '000.010' }
const nonblank = 'must be a non-empty string'
const integer = 'must be a safe integer between 0 and 9007199254740991'
const windowError = 'recvWindow must be a safe integer between 1 and 60000'
const cases = {
  exchangeInfo: [{ symbol: ' x ' }, { symbol: '' }, `symbol ${nonblank}`],
  tokenizedAssets: [{}, { symbol: null }, 'symbol is not allowed'],
  quote: [{ symbol: ' x ' }, { symbol: undefined }, 'symbol is required'],
  placeOrder: [{ ...buy, clientOrderId: id, tokenize: false }, { ...buy, side: 'buy' }, 'side must be one of: BUY, SELL'],
  cancelOrder: [{ orderId: ' 0 ' }, { orderId: 0 }, `orderId ${nonblank}`],
  cancelAllOrders: [{}, { timestamp: -1 }, `timestamp ${integer}`],
  openOrders: [{}, { orderId: '' }, 'orderId is not allowed'],
  orderHistory: [{ ...range, orderStatus: 'FILLED,FILLED' }, { ...range, orderStatus: 'FILLED, EXPIRED' },
    'orderStatus must be a comma-separated list of: FILLED, PARTIALLY_FILLED, CANCELED, EXPIRED, REJECTED'],
  orderDetail: [{ clientOrderId: 'x', orderId: '1' }, { orderId: null }, `orderId ${nonblank}`],
  tradeHistory: [{ ...range, side: 'SELL', orderId: 'x' }, { ...range, startTime: 1 }, 'startTime must not exceed endTime'],
  mint: [{ underlyingAsset: 'a', underlyingAssetAmount: '1', clientOrderId: id },
    { underlyingAsset: 'a', underlyingAssetAmount: '0.00' }, 'underlyingAssetAmount must be a positive decimal string'],
  redeem: [{ tokenizedAsset: 'a', tokenizedAssetAmount: '0.001' },
    { tokenizedAsset: null }, 'tokenizedAssetAmount is required'],
  conversionStatus: [{ issuerRequestId: 'a', convertType: 'REDEEM' },
    { issuerRequestId: 'a', convertType: 'mint' }, 'convertType must be one of: MINT, REDEEM'],
  conversionHistory: [{ lastId: 0, endTime: 1 }, { size: 101 }, 'size must be a safe integer between 1 and 100'],
  disclaimer: [{}, { timestamp: Number.MAX_SAFE_INTEGER + 1 }, `timestamp ${integer}`],
  listenKey: [{}, { recvWindow: null }, windowError],
  fundingWallet: [{ asset: 'USDC', needBtcValuation: false }, { needBtcValuation: 1 }, 'needBtcValuation must be a boolean']
}

test('each endpoint preserves payload identity, key order, omission and exact input failures', () => {
  assert.deepEqual(Object.keys(cases), Object.keys(endpoints))
  for (const [name, [valid, invalid, message]] of Object.entries(cases)) {
    const check = validate[name]
    const payload = Object.freeze({ __proto__: null, timestamp: 0, extra: undefined, ...valid, recvWindow: 60000 })
    assert.equal(check(payload), payload)
    assert.throws(() => check(invalid), { name: 'TypeError', message: name + '.' + message })
    for (const wrong of [null, [], 1, '', Object.create({})]) {
      assert.throws(() => check(wrong), { name: 'TypeError', message: name + ': payload must be a plain object' })
    }
    for (const key of ['constructor', '__proto__', 'unexpected']) {
      assert.throws(() => check({ ...valid, [key]: null }), { name: 'TypeError', message: name + '.' + key + ' is not allowed' })
    }
    assert.throws(() => check({ recvWindow: '1', ...valid, bad: true }), { name: 'TypeError', message: name + '.' + windowError })
  }
  const params = { size: 1, orderId: ' a/b ', current: 1, endTime: 9, startTime: 0, skip: undefined }
  assert.equal(requestParams(endpoints.tradeHistory, validate.tradeHistory(params)).query.split('&timestamp=')[0],
    'size=1&orderId=%20a%2Fb%20&current=1&endTime=9&startTime=0')
})

test('missing keys precede field errors, then order combinations are checked in their original order', () => {
  const limit = { ...buy, orderType: 'LIMIT', price: '1', quantity: '1.00', tradingSession: 'RTH', notional: undefined }
  for (const [value, message] of [
    [{ bad: 1, side: null }, 'placeOrder.symbol is required'],
    [{ symbol: '', orderType: 'X' }, 'placeOrder.side is required'],
    [{ ...buy, clientOrderId: id + ' ' }, 'placeOrder.clientOrderId must contain 32 to 36 letters, digits, underscores, or hyphens'],
    [{ ...buy, side: 'SELL', walletType: 'MAIN' }, 'placeOrder: SELL orders settle to CARD; walletType MAIN is not allowed'],
    [{ ...buy, quantity: '1', price: '1', timeInForce: 'GTC' }, 'placeOrder.price is forbidden for this order type and side'],
    [{ ...buy, side: 'SELL' }, 'placeOrder.quantity is required for SELL MARKET orders'],
    [{ ...limit, price: '1.000' }, 'placeOrder.price must be a positive decimal string with at most 2 decimal places'],
    [{ ...limit, quantity: '1.000000000000000001', timeInForce: 'GTC' },
      'placeOrder: fractional GTC orders require tradingSession EXTENDED or 24H']
  ]) assert.throws(() => validate.placeOrder(value), { name: 'TypeError', message })
  const whole = { ...limit, timeInForce: 'GTC' }
  assert.equal(validate.placeOrder(whole), whole)
  assert.throws(() => validate.orderDetail({}), { message: 'orderDetail: orderId or clientOrderId is required' })
  assert.throws(() => validate.quote({ extra: 1, symbol: null }), { message: 'quote.extra is not allowed' })
  assert.throws(() => validate.quote({ symbol: null, extra: 1 }), { message: 'quote.symbol ' + nonblank })
})

const read = (name, data) => parseResponse(endpoints[name], 200, 'OK', JSON.stringify(data))
const invalidResponse = { name: 'Error', message: 'Binance returned an invalid response' }
test('response checks preserve extra fields, conditional identifiers, empty bodies and HTTP errors', () => {
  const checks = {
    placeOrder: [{ status: 'S', orderId: ' x ' }, { status: 'S', orderId: ' ' }],
    cancelOrder: [{ status: 'F', orderId: null }, { status: 'P', orderId: 'x' }],
    cancelAllOrders: [{ success: false }, { success: 0 }],
    mint: [{ status: 'P', issuerRequestId: 'x' }, { status: 'P' }],
    redeem: [{ status: 'F', issuerRequestId: 0 }, { status: 'S', issuerRequestId: '' }],
    disclaimer: [{ success: true }, { success: 'true' }],
    listenKey: [{ listenKey: ' x ' }, { listenKey: '\t' }]
  }
  for (const [name, endpoint] of Object.entries(endpoints)) {
    if (name === 'quote') assert.equal(parseResponse(endpoint, 204, '', '  '), null)
    else assert.throws(() => parseResponse(endpoint, 204, '', '  '),
      { name: 'Error', message: 'Request succeeded with status 204, but returned an empty body' })
    if (name === 'fundingWallet') {
      assert.deepEqual(read(name, [null]), [null])
      assert.throws(() => read(name, {}), invalidResponse)
    } else if (checks[name]) {
      const [valid, invalid] = checks[name]
      const body = { ...valid, future: { raw: '12.3000' }, ['__proto__']: 1 }
      assert.deepEqual(read(name, body), body)
      for (const bad of [null, [], 0, {}, invalid]) assert.throws(() => read(name, bad), invalidResponse)
    } else {
      for (const raw of [null, 0, 'x', [false], { bidPrice: 3, extra: null }]) assert.deepEqual(read(name, raw), raw)
    }
    assert.throws(() => parseResponse(endpoint, 429, 'Too Many Requests', 'wait'),
      { name: 'Error', message: 'Request failed with status 429 (Too Many Requests). Body: wait' })
    assert.throws(() => parseResponse(endpoint, 200, '', '{'), SyntaxError)
  }
})

test('acknowledgement getters check status before deciding whether to read the identifier', () => {
  for (const [name, field] of [['placeOrder', 'orderId'], ['cancelOrder', 'orderId'],
    ['mint', 'issuerRequestId'], ['redeem', 'issuerRequestId']]) {
    const { validateResponse } = endpoints[name]
    for (const [statuses, valid, expected] of [
      [['?'], false, ['status']],
      [['F', 'S'], false, ['status', 'status', field]],
      [['S', 'F'], true, ['status', 'status']]
    ]) {
      const reads = []
      const response = {
        get status() { reads.push('status'); return statuses.shift() },
        get [field]() { reads.push(field); return '' }
      }
      assert.equal(validateResponse(response), valid)
      assert.deepEqual(reads, expected)
    }
  }
})

test('response validators accept fields supplied by a custom getter without a property descriptor', () => {
  for (const [name, fields] of Object.entries({
    cancelOrder: { status: 'S', orderId: 'id' }, mint: { status: 'P', issuerRequestId: 'id' },
    cancelAllOrders: { success: false }, listenKey: { listenKey: 'key' }
  })) {
    const response = new Proxy({}, { get: (_, key) => fields[key] })
    assert.equal(endpoints[name].validateResponse(response), true, name)
  }
})

test('public option filtering, normalization and errors precede dispatch', async () => {
  const client = new GasClient()
  const calls = []
  client.apiClient = async (key, payload) => { calls.push(key); return payload }
  for (const [method, options, message] of [
    ['getOrder', undefined, 'Options must be a plain object'],
    ['getOpenOrders', { symbol: null, recvWindow: 0 }, 'symbol is not allowed'],
    ['getPortfolio', { includeQuotes: false }, 'includeQuotes is not allowed'],
    ['getEquityWallet', { includeQuotes: null }, 'includeQuotes must be a boolean'],
    ['createLimitOrder', { rejectMarketable: 0 }, 'rejectMarketable must be a boolean'],
    ['createMarketOrder', { amountInUSD: '10' }, 'amountInUSD must be a finite number greater than zero'],
    ['placeOrder', { ...buy, maxSpreadPercent: NaN }, 'maxSpreadPercent must be a finite number greater than 0 and at most 2'],
    ['placeOrder', { ...buy, quoteAsset: null }, 'quoteAsset cannot be null'],
    ['placeOrder', { ...buy, beforeSubmit: null }, 'beforeSubmit must be a function'],
    ['sellPositions', [null], 'Options must be a plain object']
  ]) await assert.rejects(client[method](options), { name: 'TypeError', message })
  assert.deepEqual(calls, [])
  assert.deepEqual(await client.getTradeHistory({ __proto__: null, startTime: 0, endTime: 1, symbol: ' abc ', foo: undefined }),
    { current: 1, size: 20, startTime: 0, endTime: 1, symbol: 'ABC' })
  assert.deepEqual(await client.getQuote(' abc '), { symbol: ' abc ' })
})
