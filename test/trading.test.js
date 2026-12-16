import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import NodeClient from '../src/BinanceStocksNode.js'
import GasClient from '../src/BinanceStocksGas.js'
import Decimal from '../src/utilities/decimal.js'
import { prepareSellQuantity } from '../src/utilities/prepareSellQuantity.js'
import { getExchangeInfo } from '../src/getters/getExchangeInfo.js'
import { getSymbolInfo } from '../src/getters/getSymbolInfo.js'
import { loadOrderRules, validateOrderRules } from '../src/utilities/orderPreparation.js'

const rules = () => ({
  symbol: 'AAPL', tradability: 'BUY_SELL', stepSize: '0.001', minQty: '0.001', maxQty: '100000',
  minNotional: '0.01', maxNotional: '1000000', fractionable: true, fractionableEh: true,
  extendedSession: true, overnightSupported: true
})
// Observed OKTA sizing fields, with valid session/fractional metadata for LIMIT tests.
const oktaRules = (extra = {}) => ({
  symbol: 'OKTA', tradability: 'BUY_SELL', stepSize: '0.000000001', maxQty: '1000000.000000000',
  minNotional: '5.00000000', maxNotional: '1000000.00000000', fractionable: true, fractionableEh: true,
  extendedSession: true, overnightSupported: true, ...extra
})
// Snapshot fixtures are test evidence only; each client validates against its cached exchange rules.
const muRules = () => oktaRules({ symbol: 'MU', minQty: '0.005000000' })
const spcxRules = () => oktaRules({ symbol: 'SPCX', maxQty: '500000.000000000' })
const nonfractionableRules = () => oktaRules({ symbol: 'AACG', fractionable: false, fractionableEh: false })
const regularOnlyRules = () => oktaRules({ symbol: 'BRCC', fractionableEh: false })
const oktaOrders = ['BUY', 'SELL'].flatMap(side => [
  ['createLimitOrder', { symbol: 'OKTA', side, amountInUSD: 12.5, entryPrice: '10.00', tradingSession: 'RTH' }],
  ['createMarketOrder', { symbol: 'OKTA', side, amountInUSD: 12.5 }],
  ['placeOrder', { symbol: 'OKTA', side, orderType: 'LIMIT', price: '10.00', quantity: '1.25', tradingSession: 'RTH' }],
  ['placeOrder', { symbol: 'OKTA', side, orderType: 'MARKET',
    ...(side === 'BUY' ? { notional: '12.5' } : { quantity: '1.25' }) }]
])
const fill = (id, extra = {}) => ({
  executionId: `fill-${id}`, orderId: 'same-order', symbol: 'AAPL', quote: 'USDC', side: 'BUY',
  qty: '0.01', price: '3', executionAt: id, ...extra
})
const opened = time => ({ positionOpenedAt: time, positionOpenedDaysAgo: time === null ? null : Math.floor((Date.now() - time) / 86400000) })
const page = (rows, current = 1, total = rows.length) => ({ total, page: current, size: 100, rows })
const limit = extra => ({ symbol: 'aapl', amountInUSD: 10, entryPrice: '3.00', tradingSession: 'RTH', ...extra })
const direct = extra => ({ symbol: 'aapl', orderType: 'LIMIT', price: '3', quantity: '1', tradingSession: 'RTH', ...extra })
const monetaryOrders = ['BUY', 'SELL'].flatMap(side => [
  ['createLimitOrder', limit({ side })],
  ['createMarketOrder', { symbol: 'aapl', amountInUSD: 10, side }]
])
const placementOrders = [...monetaryOrders, ...['BUY', 'SELL'].flatMap(side => [
  ['placeOrder', direct({ side })],
  ['placeOrder', { symbol: 'aapl', orderType: 'MARKET', side,
    ...(side === 'SELL' ? { quantity: '1' } : { notional: '10' }) }]
])]

/** A changed mock exchange environment is observed by a new client, preserving lifetime caches. */
const nextClient = client => {
  const next = new client.constructor({ API_KEY: client.API_KEY, API_SECRET: client.API_SECRET,
    baseUrl: client.baseUrl, errorLogger: client.errorLogger,
    estimatedExitBuffer: client.estimatedExitBuffer ?? false })
  if (Object.hasOwn(client, 'createClientOrderId')) next.createClientOrderId = client.createClientOrderId
  return next
}

/** Exercise the real adapters using deterministic, offline HTTP and GAS runtime substitutes. */
const harness = (t, Client, options = {}) => {
  const calls = []
  const errors = []
  const state = { rules: rules(), quote: { bidPrice: '3.00', askPrice: '3.01' },
    trades: page([]), funding: [], placement: { status: 'S', orderId: 'order-1', extra: null } }
  const original = { fetch: globalThis.fetch, UrlFetchApp: globalThis.UrlFetchApp, Utilities: globalThis.Utilities }
  const request = (url, options) => {
    const parsed = new URL(url)
    const payload = Object.fromEntries(new URLSearchParams(options.body ?? options.payload ?? parsed.search))
    const call = { path: parsed.pathname, method: options.method.toUpperCase(), payload, headers: options.headers }
    calls.push(call)
    let data
    if (state.handler) data = state.handler(call)
    if (data === undefined) {
      switch (parsed.pathname.split('/').at(-1)) {
        case 'exchangeInfo': data = { symbols: [state.rules] }; break
        case 'quote': data = state.quote; break
        case 'place': data = state.placement; break
        case 'cancel': data = { status: 'S', orderId: payload.orderId }; break
        case 'cancel-all': data = { success: true }; break
        case 'detail': data = { qty: '1.000', fee: null, trades: [], extra: 'untouched' }; break
        case 'open-orders': data = []; break
        case 'history': data = state.trades; break
        case 'get-funding-asset': data = state.funding; break
        case 'listenKey': data = { listenKey: 'dummy-listen-key' }; break
        default: throw new Error(`Unmocked route ${parsed.pathname}`)
      }
    }
    const status = data?.httpStatus ?? 200
    const body = data?.rawBody ?? JSON.stringify(data)
    return { status, body }
  }
  globalThis.fetch = async (url, options) => {
    const response = request(url, options)
    return { status: response.status, statusText: 'Mock', text: async () => response.body }
  }
  const gasFetch = (url, options) => {
    const response = request(url, options)
    return { getResponseCode: () => response.status, getContentText: () => response.body }
  }
  globalThis.UrlFetchApp = {
    fetch: gasFetch,
    fetchAll: requests => requests.map(({ url, ...options }) => gasFetch(url, options))
  }
  globalThis.Utilities = {
    getUuid: () => randomUUID(),
    computeHmacSha256Signature: (text, secret) => [...createHmac('sha256', secret).update(text).digest()]
  }
  t.after(() => Object.assign(globalThis, original))
  const client = new Client({ API_KEY: 'dummy-key', API_SECRET: 'dummy-secret', baseUrl: 'https://offline.invalid/',
    errorLogger: error => errors.push(error), ...options })
  return { client, calls, state, errors }
}

for (const Client of [NodeClient, GasClient]) {
  const runtime = Client === NodeClient ? 'Node' : 'GAS'
  const check = (name, fn) => test(`${runtime}: ${name}`, async t => fn(harness(t, Client,
    { estimatedExitBuffer: false })))
  const checkAutomatic = (name, fn) => test(`${runtime}: ${name}`, async t => fn(harness(t, Client)))

  test(`${runtime}: synchronous sell preparation fixes the exact OKTA discrepancy only with an explicit sufficient buffer`, () => {
    const input = Object.freeze({ quantity: '27.44440023', stepSize: '0.000000001', bufferSteps: 10 })
    const rounded = prepareSellQuantity({ ...input, bufferSteps: 0 })
    const oneStep = prepareSellQuantity({ ...input, bufferSteps: 1 })
    const prepared = prepareSellQuantity(input)
    assert.equal(rounded, '27.44440023')
    assert.equal(oneStep, '27.444400229')
    assert.ok(new Decimal(rounded).gt('27.44440022'))
    assert.ok(new Decimal(oneStep).gt('27.44440022'))
    assert.equal(prepared, '27.44440022')
    assert.equal(typeof prepared, 'string')
    assert.equal(input.quantity, '27.44440023')
  })

  test(`${runtime}: sell preparation floors arbitrary steps exactly, including zero buffers and large decimals`, () => {
    for (const [quantity, stepSize, bufferSteps, expected] of [
      ['1.234', '0.05', 0, '1.2'], ['1.234', '0.05', 1, '1.15'],
      ['2.9', '0.25', 2, '2.25'], ['9.9', '2.5', 1, '5'],
      ['3.000', '0.000000001', 0, '3'], ['0001.2500', '0.050', 0, '1.25'],
      ['9007199254740993.000000009', '0.000000001', 10, '9007199254740992.999999999'],
      ['1.5', '0.000000000000000001', Number.MAX_SAFE_INTEGER, '1.490992800745259009']
    ]) {
      assert.equal(prepareSellQuantity({ quantity, stepSize, bufferSteps }), expected)
    }
  })

  test(`${runtime}: sell preparation rejects invalid decimals, buffers, whole-share buffering and empty results`, () => {
    const input = { quantity: '1.5', stepSize: '0.001', bufferSteps: 0 }
    for (const field of ['quantity', 'stepSize']) {
      for (const value of [undefined, null, 1, 0.5, NaN, Infinity, true, {}, [], '', ' ', ' 1', '1 ',
        '+1', '-1', '-0', '0', '0.000', '.1', '1.', '1e-9', 'NaN', 'Infinity', '1.2.3']) {
        assert.throws(() => prepareSellQuantity({ ...input, [field]: value }), new RegExp(field))
      }
    }
    for (const bufferSteps of [undefined, null, '10', -1, 0.5, NaN, Infinity, true, {}, [], Number.MAX_SAFE_INTEGER + 1]) {
      assert.throws(() => prepareSellQuantity({ ...input, bufferSteps }), /bufferSteps/)
    }
    assert.throws(() => prepareSellQuantity({ quantity: '1.5', stepSize: '0.001' }), /bufferSteps/)
    for (const quantity of ['3', '3.000', '9007199254740993']) {
      for (const stepSize of ['0.000000001', '1']) {
        assert.throws(() => prepareSellQuantity({ quantity, stepSize, bufferSteps: 10 }), /whole-share/)
      }
    }
    for (const [quantity, stepSize, bufferSteps] of [['0.01', '0.001', 10], ['0.005', '0.001', 10]]) {
      assert.throws(() => prepareSellQuantity({ quantity, stepSize, bufferSteps }), /buffer must be less/)
    }
    for (const [quantity, bufferSteps] of [['0.0001', 0], ['0.0015', 1]]) {
      assert.throws(() => prepareSellQuantity({ quantity, stepSize: '0.001', bufferSteps }), /greater than zero/)
    }
    for (const options of [undefined, null, [], { ...input, extra: true }]) {
      assert.throws(() => prepareSellQuantity(options), TypeError)
    }
  })

  check('all thirteen public methods return Promises and preserve raw endpoint responses', async ({ client, calls }) => {
    const jobs = [
      ['createLimitOrder', limit()], ['createMarketOrder', { symbol: 'AAPL', amountInUSD: 10 }],
      ['placeOrder', direct()], ['sellPositions', null], ['cancelOrder', { orderId: 'order-1' }], ['cancelAllOrders'],
      ['getOrder', { orderId: 'order-1', clientOrderId: 'lookup-id' }], ['getOpenOrders'],
      ['getOrderHistory', { startTime: 0, endTime: 1 }], ['getTradeHistory', { startTime: 0, endTime: 1 }],
      ['getEquityWallet'], ['getFundingWallet'], ['getPortfolio']
    ]
    const results = {}
    for (const [method, options] of jobs) {
      const promise = client[method](options)
      assert.ok(promise instanceof Promise, method)
      results[method] = await promise
    }
    assert.deepEqual(results.placeOrder, { status: 'S', orderId: 'order-1', extra: null })
    assert.deepEqual(results.sellPositions, [])
    assert.deepEqual(results.cancelAllOrders, { success: true })
    assert.deepEqual(results.getOpenOrders, [])
    assert.deepEqual(results.getOrder, { qty: '1.000', fee: null, trades: [], extra: 'untouched' })
    assert.deepEqual(results.getTradeHistory, page([]))
    assert.deepEqual(results.getEquityWallet, {})
    const detail = calls.find(call => call.path.endsWith('/detail'))
    assert.equal(detail.payload.orderId, 'order-1')
    assert.equal(detail.payload.clientOrderId, 'lookup-id')
    assert.equal(calls.filter(call => call.path.endsWith('/cancel-all')).length, 1)
  })

  checkAutomatic('automatic policy defaults to one canonical global reserve and accepts explicit disable or override without requests', async ({ client, calls }) => {
    assert.equal(client.estimatedExitBuffer, '0.00000001')
    assert.equal(new Client().estimatedExitBuffer, '0.00000001')
    assert.equal(new Client({ estimatedExitBuffer: undefined }).estimatedExitBuffer, '0.00000001')
    assert.equal(new Client({ estimatedExitBuffer: false }).estimatedExitBuffer, undefined)
    const configured = new Client({ estimatedExitBuffer: '0.0000000100' })
    assert.equal(configured.estimatedExitBuffer, '0.00000001')
    assert.equal(new Client({ estimatedExitBuffer: '0.0000000200' }).estimatedExitBuffer, '0.00000002')
    for (const estimatedExitBuffer of [null, true, 10, 0.1, '', ' ', 'auto', [], new Date(), {},
      { OKTA: '0.00000001' }, { AAPL: '0.1', MSFT: '0.2' }, new String('0.00000001'),
      ' 0.1', '0.1 ', '0', '-1', '+0.1', '.1', '1.', '1e-8', 'Infinity', 'NaN', '1', '1.000000001', '2']) {
      assert.throws(() => new Client({ estimatedExitBuffer }), /estimatedExitBuffer|reserve/)
    }
    assert.equal(calls.length, 0)
  })

  checkAutomatic('default estimated exits fix the exact balance threshold without client or per-order buffer configuration', async ({ client, calls, state }) => {
    state.rules = oktaRules()
    state.quote = { symbol: 'OKTA', bidPrice: '10', askPrice: '10.01' }
    state.trades = page([fill(0, { symbol: 'OKTA', qty: '27.44440023', price: '8' })])
    state.handler = call => call.path.endsWith('/place') && new Decimal(call.payload.quantity).gt('27.44440022')
      ? { httpStatus: 400, rawBody: '{"code":486405,"msg":"Insufficient balance. Please deposit and try again."}' } : undefined
    const wallet = await client.getEquityWallet()
    const portfolio = await client.getPortfolio()
    for (const [method, options] of [
      ['placeOrder', { orderType: 'MARKET', quantity: wallet.OKTA.amount }],
      ['placeOrder', { orderType: 'LIMIT', quantity: wallet.OKTA.amount, price: '10.00', tradingSession: 'RTH' }],
      ['createLimitOrder', { amountInUSD: portfolio.positions.OKTA.usd, maxSellQuantity: portfolio.positions.OKTA.amountExact,
        entryPrice: '10.00', tradingSession: 'RTH' }],
      ['createMarketOrder', { amountInUSD: portfolio.positions.OKTA.usd, maxSellQuantity: portfolio.positions.OKTA.amountExact }]
    ]) {
      const start = calls.length
      let finalOrder
      assert.deepEqual(await client[method]({ symbol: 'OKTA', side: 'SELL', ...options,
        beforeSubmit: order => { finalOrder = order } }), state.placement)
      const submitted = calls.slice(start).filter(call => call.path.endsWith('/place'))
      assert.equal(submitted.length, 1)
      assert.equal(submitted[0].payload.quantity, '27.44440022')
      assert.equal(finalOrder.quantity, submitted[0].payload.quantity)
      assert.equal(finalOrder.quantityMode, 'EXACT')
      for (const field of ['estimatedExitBuffer', 'bufferSteps', 'quantityMode']) assert.equal(submitted[0].payload[field], undefined)
    }
    const start = calls.length
    const [result] = await client.sellPositions([{ symbol: 'OKTA' }])
    assert.equal(result.quantity, '27.44440022')
    assert.deepEqual(result.ack, state.placement)
    assert.equal(calls.slice(start).filter(call => call.path.endsWith('/place')).length, 1)
    assert.deepEqual(await client.getEquityWallet(), wallet)
    assert.deepEqual(await client.getPortfolio(), portfolio)
  })

  checkAutomatic('default global reserve covers every symbol and direct or capped monetary SELL path', async ({ client, calls, state }) => {
    for (const [row, quantity, expected] of [
      [rules(), '1.25', '1.249'],
      [oktaRules({ symbol: 'MSFT', stepSize: '0.000000003' }), '1.250000001', '1.249999989'],
      [oktaRules(), '27.44440023', '27.44440022'],
      [muRules(), '1.250000001', '1.249999991'],
      [spcxRules(), '1.250000001', '1.249999991'],
      [oktaRules({ symbol: 'NEW_LISTING', stepSize: '0.00000001' }), '1.250000001', '1.24999999']
    ]) {
      state.rules = row
      client = nextClient(client)
      state.quote = { symbol: row.symbol, bidPrice: '10', askPrice: '10.01' }
      for (const [method, options] of [
        ['placeOrder', { orderType: 'MARKET', quantity }],
        ['placeOrder', { orderType: 'LIMIT', quantity, price: '10.00', tradingSession: 'RTH' }],
        ['createMarketOrder', { amountInUSD: 1000, maxSellQuantity: quantity }],
        ['createLimitOrder', { amountInUSD: 1000, maxSellQuantity: quantity, entryPrice: '10.00', tradingSession: 'RTH' }]
      ]) {
        const start = calls.length
        const expectedRoutes = client.exchangeInfo ? ['quote', 'place'] : ['exchangeInfo', 'quote', 'place']
        await client[method]({ symbol: row.symbol, side: 'SELL', ...options })
        const requests = calls.slice(start)
        assert.deepEqual(requests.map(call => call.path.split('/').at(-1)), expectedRoutes)
        assert.equal(requests.at(-1).payload.symbol, row.symbol)
        assert.equal(requests.at(-1).payload.quantity, expected)
        assert.equal(requests.at(-1).payload.estimatedExitBuffer, undefined)
        assert.equal(requests.at(-1).payload.bufferSteps, undefined)
      }
    }
    assert.equal(calls.filter(call => call.path.endsWith('/exchangeInfo')).length, 6)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 24)
  })

  checkAutomatic('selling the entire wallet applies current steps to all fractional symbols and preserves whole shares', async ({ client, calls, state }) => {
    const positions = [
      [rules(), '1.25', '1.249'],
      [oktaRules({ symbol: 'MSFT', stepSize: '0.000000003' }), '1.250000001', '1.249999989'],
      [oktaRules(), '27.44440023', '27.44440022'],
      [muRules(), '0.00500001', '0.005'],
      [spcxRules(), '3', '3'],
      [oktaRules({ symbol: 'NEW_LISTING' }), '3.0000000001', '3']
    ]
    state.trades = page(positions.map(([row, qty], index) => fill(index, { symbol: row.symbol, qty, price: '8' })))
    state.handler = call => {
      if (call.path.endsWith('/exchangeInfo')) return { symbols: positions.map(([row]) => row) }
      if (call.path.endsWith('/quote')) {
        const price = call.payload.symbol === 'MU' ? '1000' : '10'
        return { symbol: call.payload.symbol, bidPrice: price, askPrice: price }
      }
    }
    const wallet = await client.getEquityWallet()
    const portfolio = await client.getPortfolio()
    const start = calls.length
    const results = await client.sellPositions(null)
    assert.deepEqual(results.map(result => [result.symbol, result.quantity]), positions.map(([row, , expected]) => [row.symbol, expected]))
    assert.ok(results.every(result => result.ack?.status === 'S' && result.error === undefined))
    const orders = calls.slice(start).filter(call => call.path.endsWith('/place'))
    assert.equal(orders.length, positions.length)
    assert.deepEqual(orders.map(call => [call.payload.symbol, call.payload.quantity]), results.map(result => [result.symbol, result.quantity]))
    assert.deepEqual(await client.getEquityWallet(), wallet)
    assert.deepEqual(await client.getPortfolio(), portfolio)
  })

  check('exact intents remain immutable when replayed on a client with default buffering', async ({ client, calls, state, errors }) => {
    state.rules = oktaRules({ symbol: 'MSFT' })
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    let intent
    await client.placeOrder({ symbol: 'MSFT', side: 'SELL', orderType: 'MARKET', quantity: '1.250000000',
      beforeSubmit: order => { intent = Object.freeze(JSON.parse(JSON.stringify(order))) } })
    assert.equal(intent.quantityMode, 'EXACT')
    assert.equal(intent.quantity, '1.250000000')
    let automatic = new Client({ API_KEY: 'dummy-key', API_SECRET: 'dummy-secret', baseUrl: client.baseUrl,
      errorLogger: error => errors.push(error) })
    await automatic.placeOrder(intent)
    assert.equal(calls.at(-1).payload.quantity, intent.quantity)
    assert.equal(calls.at(-1).payload.clientOrderId, intent.clientOrderId)
    await automatic.placeOrder({ symbol: 'MSFT', side: 'SELL', orderType: 'MARKET', quantity: '1.250000000' })
    assert.equal(calls.at(-1).payload.quantity, '1.24999999')
    state.rules.stepSize = '0.003'
    automatic = nextClient(automatic)
    const start = calls.length
    await assert.rejects(automatic.placeOrder(intent), /exact stepSize increment/)
    assert.equal(calls.slice(start).filter(call => call.path.endsWith('/place')).length, 0)
  })

  checkAutomatic('automatic reserve rounds up against each current arbitrary step using exact decimals', async ({ client, calls, state }) => {
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    for (const [stepSize, expected] of [
      ['0.000000001', '1.249999991'], ['0.000000003', '1.249999989'], ['0.00000001', '1.24999999']
    ]) {
      state.rules = oktaRules({ stepSize })
      client = nextClient(client)
      await client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '1.250000001' })
      assert.equal(calls.at(-1).payload.quantity, expected)
    }
    assert.equal(calls.filter(call => call.path.endsWith('/exchangeInfo')).length, 3)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 3)
  })

  check('a custom reserve replaces the default and aligns up to the current symbol step', async ({ client, calls, state }) => {
    let automatic = new Client({ API_KEY: 'dummy-key', API_SECRET: 'dummy-secret', baseUrl: client.baseUrl,
      errorLogger: client.errorLogger, estimatedExitBuffer: '0.0000000200' })
    state.rules = oktaRules()
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    await automatic.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '27.44440023' })
    assert.equal(calls.at(-1).payload.quantity, '27.44440021')
    state.rules.stepSize = '0.000000003'
    automatic = nextClient(automatic)
    await automatic.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '1.250000001' })
    assert.equal(calls.at(-1).payload.quantity, '1.24999998')
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 2)
  })

  checkAutomatic('automatic policies leave whole shares intact and reject unusable fractional reserves', async ({ client, calls, state }) => {
    state.rules = oktaRules()
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    for (const quantity of ['3', '3.000', '3.0000000001']) {
      await client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity })
      assert.equal(calls.at(-1).payload.quantity, '3')
    }
    for (const quantity of ['0.00000001', '0.000000005', '0.0000000105']) {
      const start = calls.length
      await assert.rejects(client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity }), /buffer|greater than zero/)
      assert.equal(calls.slice(start).filter(call => call.path.endsWith('/place')).length, 0)
    }
    const oversized = new Client({ API_KEY: 'dummy-key', API_SECRET: 'dummy-secret', baseUrl: client.baseUrl,
      errorLogger: client.errorLogger, estimatedExitBuffer: '0.9' })
    state.rules = oktaRules({ stepSize: '0.6' })
    const start = calls.length
    await assert.rejects(oversized.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '2.4' }), /buffer|reserve|whole.share/)
    assert.equal(calls.slice(start).filter(call => call.path.endsWith('/place')).length, 0)
  })

  checkAutomatic('wallet whole-share exits reject incompatible steps before quotes, IDs or submission', async ({ client, calls, state }) => {
    state.quote = { symbol: 'OKTA', bidPrice: '10', askPrice: '10.01' }
    let ids = 0
    let callbacks = 0
    client.createClientOrderId = () => { ids++; return randomUUID() }
    for (const [quantity, stepSize] of [['3', '0.07'], ['100', '0.003'], ['3.000', '0.000000007'], ['3', '5']]) {
      state.rules = oktaRules({ stepSize })
      client = nextClient(client)
      state.trades = page([fill(0, { symbol: 'OKTA', qty: quantity })])
      const wallet = await client.getEquityWallet()
      for (const orderType of ['MARKET', 'LIMIT']) {
        const start = calls.length
        const expectedRulesRequests = client.exchangeInfo ? [] : ['exchangeInfo']
        await assert.rejects(client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType,
          quantity: wallet.OKTA.amount, ...(orderType === 'LIMIT' ? { price: '10.00', tradingSession: 'RTH' } : {}),
          beforeSubmit: () => { callbacks++ } }), /stepSize/)
        assert.deepEqual(calls.slice(start).map(call => call.path.split('/').at(-1)), expectedRulesRequests)
      }
    }
    state.rules = oktaRules({ stepSize: '0.07' })
    client = nextClient(client)
    for (const options of [{ quantity: '3.000' }, { quantity: '3.5', maxSellQuantity: '3' }]) {
      const start = calls.length
      const expectedRulesRequests = client.exchangeInfo ? [] : ['exchangeInfo']
      await assert.rejects(client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', ...options,
        beforeSubmit: () => { callbacks++ } }), /stepSize/)
      assert.deepEqual(calls.slice(start).map(call => call.path.split('/').at(-1)), expectedRulesRequests)
    }
    assert.equal(ids, 0)
    assert.equal(callbacks, 0)
  })

  checkAutomatic('wallet selling reports incompatible whole-share steps and continues with protected whole exits', async ({ client, calls, state }) => {
    const positions = [
      [oktaRules({ symbol: 'BAD_WHOLE', stepSize: '0.07' }), '3'],
      [oktaRules({ symbol: 'WHOLE', stepSize: '0.003' }), '3.000'],
      [oktaRules({ symbol: 'ROUNDED_WHOLE' }), '3.0000000001']
    ]
    state.trades = page(positions.map(([row, qty], index) => fill(index, { symbol: row.symbol, qty })))
    state.handler = call => {
      if (call.path.endsWith('/exchangeInfo')) return { symbols: positions.map(([row]) => row) }
      if (call.path.endsWith('/quote')) return { symbol: call.payload.symbol, bidPrice: '10', askPrice: '10.01' }
    }
    let ids = 0
    const intents = []
    client.createClientOrderId = () => { ids++; return randomUUID() }
    const results = await client.sellPositions(null, { beforeSubmit: order => { intents.push(order) } })
    assert.equal(results[0].symbol, 'BAD_WHOLE')
    assert.equal(results[0].quantity, '3')
    assert.match(results[0].error.message, /stepSize/)
    assert.deepEqual(results.slice(1).map(result => [result.symbol, result.quantity, result.ack.status]), [
      ['WHOLE', '3', 'S'], ['ROUNDED_WHOLE', '3', 'S']
    ])
    const orders = calls.filter(call => call.path.endsWith('/place'))
    assert.deepEqual(orders.map(call => [call.payload.symbol, call.payload.quantity]), [['WHOLE', '3'], ['ROUNDED_WHOLE', '3']])
    assert.equal(ids, 2)
    assert.equal(intents.length, 2)
    assert.ok(intents.every(order => Object.isFrozen(order) && order.quantity === '3' && order.quantityMode === 'EXACT'))
  })

  checkAutomatic('global automatic buffering excludes BUYs and ordinary monetary targets', async ({ client, calls, state }) => {
    state.rules = rules()
    await client.placeOrder({ symbol: 'AAPL', side: 'SELL', orderType: 'MARKET', quantity: '1.25' })
    assert.equal(calls.at(-1).payload.quantity, '1.249')
    state.rules = oktaRules()
    client = nextClient(client)
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    await client.placeOrder({ symbol: 'OKTA', side: 'BUY', orderType: 'LIMIT', quantity: '1.25', price: '10.00', tradingSession: 'RTH' })
    assert.equal(calls.at(-1).payload.quantity, '1.25')
    await client.createMarketOrder({ symbol: 'OKTA', side: 'BUY', amountInUSD: 12.5 })
    assert.equal(calls.at(-1).payload.notional, '12.5')
    for (const [method, extra] of [['createLimitOrder', { entryPrice: '10.00', tradingSession: 'RTH' }], ['createMarketOrder', {}]]) {
      for (const cap of [{}, { maxSellQuantity: '27.44440023' }]) {
        await client[method]({ symbol: 'OKTA', side: 'SELL', amountInUSD: 12.5, ...extra, ...cap })
        assert.equal(calls.at(-1).payload.quantity, '1.25')
      }
    }
  })

  checkAutomatic('automatic monetary exits recognize the final tradable lot of unaligned share caps', async ({ client, calls, state }) => {
    state.rules = oktaRules()
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    for (const [method, extra] of [['createLimitOrder', { entryPrice: '10.00', tradingSession: 'RTH' }], ['createMarketOrder', {}]]) {
      await client[method]({ symbol: 'OKTA', side: 'SELL', amountInUSD: 1000, maxSellQuantity: '27.4444002305', ...extra })
      assert.equal(calls.at(-1).payload.quantity, '27.44440022')
    }
  })

  checkAutomatic('manual overrides retain explicit zero rounding and positive whole-share protection', async ({ client, calls, state }) => {
    state.rules = oktaRules()
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    for (const [bufferSteps, expected] of [[0, '27.44440023'], [1, '27.444400229'], [10, '27.44440022']]) {
      await client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '27.44440023', bufferSteps })
      assert.equal(calls.at(-1).payload.quantity, expected)
      state.trades = page([fill(0, { symbol: 'OKTA', qty: '27.44440023' })])
      const [result] = await client.sellPositions(null, { bufferSteps })
      assert.equal(result.quantity, expected)
    }
    await assert.rejects(client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '3', bufferSteps: 1 }), /whole-share/)
  })

  checkAutomatic('exact quantity mode preserves finalized quantities and rejects contradictory sizing', async ({ client, calls, state }) => {
    const options = { symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '27.444400230', quantityMode: 'EXACT' }
    state.rules = oktaRules()
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    await client.placeOrder(options)
    assert.equal(calls.at(-1).payload.quantity, '27.444400230')
    assert.equal(calls.at(-1).payload.quantityMode, undefined)
    const start = calls.length
    for (const extra of [{ bufferSteps: 0 }, { bufferSteps: 10 }, { maxSellQuantity: '27.4' }]) {
      await assert.rejects(client.placeOrder({ ...options, ...extra }), /EXACT|quantityMode|sizing/)
    }
    for (const quantityMode of [null, false, 0, '', 'AUTO', 'exact', {}, []]) {
      await assert.rejects(client.placeOrder({ ...options, quantityMode }), /quantityMode/)
    }
    await assert.rejects(client.placeOrder({ symbol: 'OKTA', side: 'BUY', orderType: 'MARKET', notional: '12.5', quantityMode: 'ESTIMATED_EXIT' }), /SELL|quantityMode/)
    assert.equal(calls.length, start)
    await assert.rejects(client.placeOrder({ ...options, quantity: '27.4444002301' }), /exact stepSize increment/)
  })

  check('disabled automatic buffering requires a manual buffer for explicit estimated-exit mode', async ({ client, calls, state }) => {
    state.rules = oktaRules()
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    const options = { symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '1.2500000001', quantityMode: 'ESTIMATED_EXIT' }
    await assert.rejects(client.placeOrder(options), /policy|estimatedExitBuffer/)
    assert.equal(calls.length, 0)
    await client.placeOrder({ ...options, bufferSteps: 0 })
    assert.equal(calls.at(-1).payload.quantity, '1.25')
  })

  checkAutomatic('persisted exact snapshots reuse cached rules and reject incompatible steps on a new client', async ({ client, calls, state }) => {
    state.rules = oktaRules()
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    const clientOrderId = randomUUID()
    let intent
    await client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '27.44440023', clientOrderId,
      beforeSubmit: order => { intent = Object.freeze(JSON.parse(JSON.stringify(order))) } })
    assert.equal(intent.quantityMode, 'EXACT')
    assert.equal(intent.quantity, '27.44440022')
    assert.equal(intent.clientOrderId, clientOrderId)
    await client.placeOrder(intent)
    assert.equal(calls.at(-1).payload.quantity, '27.44440022')
    assert.equal(calls.at(-1).payload.clientOrderId, clientOrderId)
    state.rules.stepSize = '0.0001'
    await client.placeOrder(intent)
    assert.equal(calls.at(-1).payload.quantity, intent.quantity)
    assert.equal(calls.filter(call => call.path.endsWith('/exchangeInfo')).length, 1)
    client = nextClient(client)
    const start = calls.length
    await assert.rejects(client.placeOrder(intent), /exact stepSize increment/)
    assert.equal(calls.slice(start).filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('automatic reserves preserve current minimum, maximum, notional and tradability guards', async ({ client, calls, state }) => {
    let automatic = new Client({ API_KEY: 'dummy-key', API_SECRET: 'dummy-secret', baseUrl: client.baseUrl,
      errorLogger: client.errorLogger })
    for (const [row, quantity, bidPrice, pattern] of [
      [muRules(), '0.005000009', '1000', /quantity is outside symbol bounds/],
      [spcxRules(), '500000.000000011', '1', /quantity is outside symbol bounds/],
      [oktaRules(), '0.050000009', '100', /notional is outside symbol bounds/],
      [oktaRules({ tradability: 'OFFMARKET' }), '27.44440023', '10', /symbol rules|allow/],
      [oktaRules({ tradability: 'NONE' }), '27.44440023', '10', /allow/]
    ]) {
      state.rules = row
      automatic = nextClient(automatic)
      state.quote = { bidPrice, askPrice: bidPrice }
      await assert.rejects(automatic.placeOrder({ symbol: row.symbol, side: 'SELL', orderType: 'MARKET', quantity }), pattern)
    }
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('automatic reserves preserve LIMIT fractional/session checks and MARKET field contracts', async ({ client, calls, state }) => {
    let automatic = new Client({ API_KEY: 'dummy-key', API_SECRET: 'dummy-secret', baseUrl: client.baseUrl,
      errorLogger: client.errorLogger })
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    for (const row of [nonfractionableRules(), regularOnlyRules()]) {
      state.rules = row
      automatic = nextClient(automatic)
      for (const tradingSession of ['RTH', 'EXTENDED', '24H']) {
        const options = { symbol: row.symbol, side: 'SELL', orderType: 'LIMIT', quantity: '1.25', price: '10.00', tradingSession }
        if (row.fractionable && tradingSession === 'RTH') {
          await automatic.placeOrder(options)
          assert.equal(calls.at(-1).payload.quantity, '1.24999999')
        } else await assert.rejects(automatic.placeOrder(options), /fractionable/)
      }
      await automatic.placeOrder({ symbol: row.symbol, side: 'SELL', orderType: 'MARKET', quantity: '1.25' })
      assert.equal(calls.at(-1).payload.quantity, '1.24999999')
      assert.equal(calls.at(-1).payload.tradingSession, undefined)
    }
  })

  checkAutomatic('automatic buffering retains the persistence gate and a single rejection submission', async ({ client, calls, state, errors }) => {
    state.rules = oktaRules()
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    const failure = new Error('cannot persist automatic exit')
    let finalOrder
    await assert.rejects(client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '27.44440023',
      beforeSubmit: async order => { finalOrder = order; await Promise.resolve(); throw failure } }), error => error === failure)
    assert.equal(finalOrder.quantity, '27.44440022')
    assert.equal(finalOrder.quantityMode, 'EXACT')
    assert.equal(failure.clientOrderId, finalOrder.clientOrderId)
    assert.equal(errors.at(-1), failure)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
    state.handler = call => call.path.endsWith('/place')
      ? { httpStatus: 400, rawBody: '{"code":486405,"msg":"Insufficient balance. Please deposit and try again."}' } : undefined
    await assert.rejects(client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '27.44440023' }), /486405/)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 1)
    assert.equal(calls.at(-1).payload.quantity, '27.44440022')
  })

  check('direct estimated exits reproduce the balance threshold and ten-step fix with one submission', async ({ client, calls, state, errors }) => {
    state.rules = oktaRules()
    state.quote = { symbol: 'OKTA', bidPrice: '10', askPrice: '10.01' }
    state.handler = call => call.path.endsWith('/place') && new Decimal(call.payload.quantity).gt('27.44440022')
      ? { httpStatus: 400, rawBody: '{"code":486405,"msg":"Insufficient balance. Please deposit and try again."}' } : undefined
    const flows = [
      ['placeOrder', { symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '27.44440023' }],
      ['placeOrder', { symbol: 'OKTA', side: 'SELL', orderType: 'LIMIT', quantity: '27.44440023', price: '10.00', tradingSession: 'RTH' }],
      ['createLimitOrder', { symbol: 'OKTA', side: 'SELL', amountInUSD: 274.4440023, entryPrice: '10.00', tradingSession: 'RTH' }],
      ['createMarketOrder', { symbol: 'OKTA', side: 'SELL', amountInUSD: 274.4440023 }]
    ]
    for (const [method, options] of flows) {
      for (const [bufferSteps, quantity] of [[undefined, '27.44440023'], [0, '27.44440023'], [1, '27.444400229'], [10, '27.44440022']]) {
        const start = calls.length
        const expectedRoutes = client.exchangeInfo ? ['quote', 'place'] : ['exchangeInfo', 'quote', 'place']
        let finalOrder
        const params = Object.freeze({ ...options, bufferSteps, beforeSubmit: order => { finalOrder = order } })
        if (bufferSteps === 10) assert.deepEqual(await client[method](params), state.placement)
        else await assert.rejects(client[method](params), error => {
          assert.match(error.message, /400.*486405.*Insufficient balance/)
          assert.equal(errors.at(-1), error)
          assert.equal(error.clientOrderId, finalOrder.clientOrderId)
          return true
        })
        const requests = calls.slice(start)
        assert.deepEqual(requests.map(call => call.path.split('/').at(-1)), expectedRoutes)
        assert.equal(finalOrder.quantity, quantity)
        assert.equal(requests.at(-1).payload.quantity, quantity)
        assert.equal(requests.at(-1).payload.clientOrderId, finalOrder.clientOrderId)
        for (const field of ['bufferSteps', 'maxSellQuantity', 'beforeSubmit']) assert.equal(requests.at(-1).payload[field], undefined)
      }
    }
    state.trades = page([fill(0, { symbol: 'OKTA', qty: '27.44440023' })])
    for (const bufferSteps of [undefined, 1, 10]) {
      const start = calls.length
      let persisted
      const [result] = await client.sellPositions([{ symbol: 'OKTA' }], { bufferSteps, beforeSubmit: order => { persisted = order } })
      assert.equal(result.quantity, persisted.quantity)
      assert.equal(calls.slice(start).filter(call => call.path.endsWith('/place')).length, 1)
      if (bufferSteps === 10) assert.deepEqual(result.ack, state.placement)
      else assert.match(result.error.message, /486405/)
    }
  })

  check("disabled automatic buffering preserves explicit quantities unless manual sizing applies, using each client's cached steps", async ({ client, calls, state }) => {
    const order = { symbol: 'AAPL', side: 'SELL', orderType: 'MARKET', quantity: '1.2341' }
    await assert.rejects(client.placeOrder(order), /exact stepSize increment/)
    state.rules.stepSize = '0.05'
    client = nextClient(client)
    await client.placeOrder({ ...order, bufferSteps: 0 })
    assert.equal(calls.at(-1).payload.quantity, '1.2')
    state.rules.stepSize = '0.25'
    client = nextClient(client)
    await client.placeOrder({ ...order, quantity: '2.9', maxSellQuantity: '2.8', bufferSteps: 2 })
    assert.equal(calls.at(-1).payload.quantity, '2.25')
    state.rules.stepSize = '0.001'
    client = nextClient(client)
    await client.placeOrder({ ...order, quantity: '1.2500' })
    assert.equal(calls.at(-1).payload.quantity, '1.2500')
    assert.equal(calls.filter(call => call.path.endsWith('/exchangeInfo')).length, 4)
  })

  check('portfolio exact share caps prevent price-driven oversizing in both monetary helpers', async ({ client, calls, state }) => {
    state.rules = oktaRules()
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    state.trades = page([fill(0, { symbol: 'OKTA', qty: '27.44440023', price: '8' })])
    const wallet = await client.getEquityWallet()
    const portfolio = await client.getPortfolio()
    const position = portfolio.positions.OKTA
    assert.equal(position.amountExact, '27.44440023')
    assert.equal(position.amount, 27.44440023)
    assert.equal(position.costBasisUsd, 219.55520184)
    assert.equal(position.unrealizedPnlUsd, 54.88880046)
    state.quote = { bidPrice: '8', askPrice: '8.01' }
    for (const [method, options] of [
      ['createLimitOrder', { entryPrice: '8.00', tradingSession: 'RTH' }], ['createMarketOrder', {}]
    ]) {
      await client[method]({ symbol: 'OKTA', side: 'SELL', amountInUSD: position.usd, ...options,
        maxSellQuantity: position.amountExact, bufferSteps: 10 })
      assert.equal(calls.at(-1).payload.quantity, '27.44440022')
      assert.equal(calls.at(-1).payload.amountInUSD, undefined)
      assert.equal(calls.at(-1).payload.maxSellQuantity, undefined)
    }
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    for (const [method, options] of [
      ['createLimitOrder', { entryPrice: '10.00', tradingSession: 'RTH' }], ['createMarketOrder', {}]
    ]) {
      await client[method]({ symbol: 'OKTA', side: 'SELL', amountInUSD: 12.5, ...options,
        maxSellQuantity: position.amountExact, bufferSteps: 10 })
      assert.equal(calls.at(-1).payload.quantity, '1.24999999')
    }
    assert.deepEqual(await client.getEquityWallet(), wallet)
    assert.deepEqual(await client.getPortfolio(), portfolio)
  })

  check('portfolio preserves exact quantity strings beyond numeric report precision', async ({ client, state }) => {
    state.trades = page([fill(0, { qty: '1.234567890123456789', price: '3' })])
    const position = (await client.getPortfolio()).positions.AAPL
    assert.equal(position.amountExact, '1.234567890123456789')
    assert.equal(position.amount, 1.234567890123456789)
    assert.notEqual(String(position.amount), position.amountExact)
  })

  check('SELL sizing and persistence options reject invalid inputs before any API call', async ({ client, calls }) => {
    const methods = [
      ['placeOrder', { symbol: 'AAPL', side: 'SELL', orderType: 'MARKET', quantity: '1.25' }],
      ['createLimitOrder', limit({ side: 'SELL' })],
      ['createMarketOrder', { symbol: 'AAPL', side: 'SELL', amountInUSD: 10 }]
    ]
    for (const [method, options] of methods) {
      for (const bufferSteps of [null, '10', -1, 0.5, NaN, Infinity, true, Number.MAX_SAFE_INTEGER + 1]) {
        await assert.rejects(client[method]({ ...options, bufferSteps }), /bufferSteps/)
      }
      for (const maxSellQuantity of [null, 1.25, 0, true, {}, [], '', ' 1', '1 ', '+1', '-1', '0', '.1', '1.', '1e-9']) {
        await assert.rejects(client[method]({ ...options, maxSellQuantity }), /maxSellQuantity/)
      }
      for (const extra of [{ bufferSteps: 0 }, { bufferSteps: 10 }, { maxSellQuantity: '1.25' }]) {
        const buy = { ...options, side: 'BUY', ...extra }
        if (method === 'placeOrder') { delete buy.quantity; buy.notional = '10' }
        await assert.rejects(client[method](buy), /SELL/)
      }
      for (const beforeSubmit of [null, false, 0, '', {}, []]) {
        await assert.rejects(client[method]({ ...options, beforeSubmit }), /beforeSubmit/)
      }
    }
    for (const beforeSubmit of [null, false, 0, '', {}, []]) {
      await assert.rejects(client.sellPositions(null, { beforeSubmit }), /beforeSubmit/)
    }
    assert.equal(calls.length, 0)
  })

  check('direct sizing protects whole shares and rejects empty results before quotes or IDs', async ({ client, calls, state }) => {
    state.rules = oktaRules()
    let generated = 0
    client.createClientOrderId = () => { generated++; return randomUUID() }
    for (const [quantity, bufferSteps, pattern, extra = {}] of [
      ['3.000', 10, /whole-share/], ['0.00000001', 10, /buffer must be less/],
      ['0.000000005', 10, /buffer must be less/], ['0.0000000105', 10, /greater than zero/],
      ['0.0000000001', 0, /greater than zero/], ['27.44440023', 10, /whole-share/, { maxSellQuantity: '3' }]
    ]) {
      await assert.rejects(client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity, bufferSteps, ...extra }), pattern)
    }
    assert.equal(generated, 0)
    assert.ok(calls.every(call => call.path.endsWith('/exchangeInfo')))
  })

  check('adjusted direct sells enforce MU floors, SPCX caps and estimated notional bounds', async ({ client, calls, state }) => {
    for (const [row, quantity, bidPrice, expected, errorPattern] of [
      [muRules(), '0.005000009', '1000', undefined, /quantity is outside symbol bounds/],
      [muRules(), '0.00500001', '1000', '0.005'],
      [spcxRules(), '500000.000000011', '1', undefined, /quantity is outside symbol bounds/],
      [spcxRules(), '500000.00000001', '1', '500000'],
      [oktaRules(), '0.050000009', '100', undefined, /notional is outside symbol bounds/],
      [oktaRules(), '0.05000001', '100', '0.05'],
      [oktaRules(), '10000.00000001', '101', undefined, /notional is outside symbol bounds/]
    ]) {
      state.rules = row
      client = nextClient(client)
      state.quote = { bidPrice, askPrice: bidPrice }
      const start = calls.length
      let persisted
      const options = { symbol: row.symbol, side: 'SELL', orderType: 'MARKET', quantity, bufferSteps: 10,
        beforeSubmit: order => { persisted = order } }
      if (errorPattern) {
        await assert.rejects(client.placeOrder(options), errorPattern)
        assert.equal(persisted, undefined)
        assert.equal(calls.slice(start).filter(call => call.path.endsWith('/place')).length, 0)
      } else {
        assert.deepEqual(await client.placeOrder(options), state.placement)
        assert.equal(calls.at(-1).payload.quantity, expected)
        assert.equal(persisted.quantity, expected)
      }
    }
  })

  check('adjusted quantities receive final LIMIT fractional and session checks without MARKET restrictions', async ({ client, calls, state }) => {
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    for (const row of [nonfractionableRules(), regularOnlyRules()]) {
      state.rules = row
      client = nextClient(client)
      for (const tradingSession of ['RTH', 'EXTENDED', '24H']) {
        const options = { symbol: row.symbol, side: 'SELL', orderType: 'LIMIT', quantity: '1.25000001', bufferSteps: 10,
          price: '10.00', tradingSession }
        if (row.fractionable && tradingSession === 'RTH') await client.placeOrder(options)
        else await assert.rejects(client.placeOrder(options), /fractionable/)
      }
      await client.placeOrder({ symbol: row.symbol, side: 'SELL', orderType: 'MARKET', quantity: '1.25000001', bufferSteps: 10 })
      assert.equal(calls.at(-1).payload.tradingSession, undefined)
    }
    state.rules = oktaRules()
    client = nextClient(client)
    await client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'LIMIT', quantity: '1.0000000001', bufferSteps: 0,
      price: '10.00', tradingSession: 'RTH', timeInForce: 'GTC' })
    assert.equal(calls.at(-1).payload.quantity, '1')
    assert.equal(calls.at(-1).payload.timeInForce, 'GTC')
    for (const [tradingSession, flag] of [['EXTENDED', 'extendedSession'], ['24H', 'overnightSupported']]) {
      state.rules = oktaRules({ [flag]: false })
      client = nextClient(client)
      await assert.rejects(client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'LIMIT', quantity: '1.25', bufferSteps: 10,
        price: '10.00', tradingSession }), new RegExp(flag))
    }
  })

  check('buffered orders preserve spread errors and never persist or submit invalid quotes', async ({ client, calls, state, errors }) => {
    state.rules = oktaRules()
    let callbacks = 0
    const options = { symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '27.44440023', bufferSteps: 10,
      maxSpreadPercent: 1, beforeSubmit: () => { callbacks++ } }
    for (const quote of [{ bidPrice: '10', askPrice: '10.15' }, { bidPrice: '10' },
      { bidPrice: '0', askPrice: '10' }, { symbol: 'AAPL', bidPrice: '10', askPrice: '10.01' }]) {
      state.quote = quote
      await assert.rejects(client.placeOrder(options), error => {
        assert.equal(errors.at(-1), error)
        assert.equal(error.clientOrderId, undefined)
        return true
      })
    }
    state.handler = call => call.path.endsWith('/quote') ? { httpStatus: 503, rawBody: 'quote unavailable' } : undefined
    await assert.rejects(client.placeOrder(options), /503/)
    assert.equal(callbacks, 0)
    assert.equal(errors.length, 5)
    assert.ok(calls.every(call => call.method === 'GET'))
  })

  check('beforeSubmit awaits persistence of a frozen final intent before exactly one submission', async ({ client, calls, state }) => {
    for (const [method, options] of placementOrders) {
      const start = calls.length
      let release
      const gate = new Promise(resolve => { release = resolve })
      let entered
      const started = new Promise(resolve => { entered = resolve })
      let persisted
      const clientOrderId = randomUUID()
      const promise = client[method]({ ...options, clientOrderId, maxSpreadPercent: 0.5, beforeSubmit: async order => {
        assert.ok(Object.isFrozen(order))
        assert.equal(order.clientOrderId, clientOrderId)
        assert.equal(order.maxSpreadPercent, 0.5)
        assert.equal(order.quantityMode, 'EXACT')
        for (const field of ['bufferSteps', 'maxSellQuantity', 'beforeSubmit']) assert.equal(order[field], undefined)
        persisted = Object.freeze(JSON.parse(JSON.stringify(order)))
        entered()
        await gate
      } })
      await started
      assert.equal(calls.slice(start).filter(call => call.path.endsWith('/place')).length, 0)
      release()
      assert.deepEqual(await promise, state.placement)
      const orders = calls.slice(start).filter(call => call.path.endsWith('/place'))
      assert.equal(orders.length, 1)
      assert.equal(orders[0].payload.clientOrderId, persisted.clientOrderId)
      assert.equal(orders[0].payload.quantity, persisted.quantity)
      assert.equal(orders[0].payload.notional, persisted.notional)
    }
  })

  check('callback failures preserve errors and IDs, await logging and abort submission', async ({ client, calls }) => {
    for (const [method, options] of [
      ['placeOrder', { symbol: 'AAPL', side: 'SELL', orderType: 'MARKET', quantity: '1.25' }],
      ['createLimitOrder', limit({ side: 'SELL' })], ['createMarketOrder', { symbol: 'AAPL', side: 'SELL', amountInUSD: 10 }]
    ]) {
      const failure = new TypeError('intent persistence failed')
      let logged = false
      let finalOrder
      client.errorLogger = async error => { await Promise.resolve(); assert.equal(error, failure); logged = true }
      await assert.rejects(client[method]({ ...options, beforeSubmit: async order => {
        finalOrder = order
        await Promise.resolve()
        throw failure
      } }), error => error === failure)
      assert.ok(logged)
      assert.equal(failure.clientOrderId, finalOrder.clientOrderId)
    }
    const frozen = Object.freeze(new Error('frozen persistence error'))
    client.errorLogger = () => { throw new Error('logger failed') }
    await assert.rejects(client.placeOrder({ symbol: 'AAPL', side: 'SELL', orderType: 'MARKET', quantity: '1.25',
      beforeSubmit: () => { throw frozen } }), error => error === frozen)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('callback mutation cannot alter submitted intents and buffered snapshots can be replayed without a second buffer', async ({ client, calls, state, errors }) => {
    state.rules = oktaRules()
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    const options = { symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '27.44440023', bufferSteps: 10 }
    await assert.rejects(client.placeOrder({ ...options, beforeSubmit: order => { order.quantity = '100' } }), TypeError)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
    assert.equal(errors.length, 1)
    let intent
    await client.placeOrder({ ...options, beforeSubmit: order => { intent = Object.freeze(JSON.parse(JSON.stringify(order))) } })
    assert.equal(intent.quantity, '27.44440022')
    await client.placeOrder(intent)
    assert.equal(calls.at(-1).payload.quantity, intent.quantity)
    assert.equal(calls.at(-1).payload.clientOrderId, intent.clientOrderId)
    state.rules.stepSize = '0.0001'
    client = nextClient(client)
    const start = calls.length
    await assert.rejects(client.placeOrder(intent), /exact stepSize increment/)
    assert.equal(calls.slice(start).filter(call => call.path.endsWith('/place')).length, 0)
    assert.equal(intent.quantity, '27.44440022')
  })

  check('sellPositions collects persistence failures without submitting that position and continues once per remaining symbol', async ({ client, calls, state, errors }) => {
    state.trades = page([fill(0, { qty: '1.25' }), fill(1, { symbol: 'NVDA', qty: '1.25' })])
    state.handler = call => call.path.endsWith('/exchangeInfo')
      ? { symbols: ['AAPL', 'NVDA'].map(symbol => ({ ...rules(), symbol })) } : undefined
    const failure = new Error('could not save AAPL intent')
    const persisted = []
    const results = await client.sellPositions(null, { beforeSubmit: async order => {
      assert.ok(Object.isFrozen(order))
      persisted.push(order)
      await Promise.resolve()
      if (order.symbol === 'AAPL') throw failure
    } })
    assert.equal(results[0].symbol, 'AAPL')
    assert.equal(results[0].quantity, '1.25')
    assert.equal(results[0].error, failure)
    assert.equal(failure.clientOrderId, persisted[0].clientOrderId)
    assert.equal(errors[0], failure)
    assert.deepEqual(results[1], { symbol: 'NVDA', quantity: '1.25', ack: state.placement })
    const orders = calls.filter(call => call.path.endsWith('/place'))
    assert.equal(orders.length, 1)
    assert.equal(orders[0].payload.symbol, 'NVDA')
    assert.equal(orders[0].payload.clientOrderId, persisted[1].clientOrderId)
  })

  check('exact limit sizing, rules from new clients, normalized tickers and explicit false', async ({ client, calls, state }) => {
    const options = limit({ tokenize: false, recvWindow: 12345 })
    await client.createLimitOrder(options)
    state.rules.stepSize = '0.1'
    client = nextClient(client)
    await client.createLimitOrder(limit({ amountInUSD: 0.3, entryPrice: 0.1 }))
    const orders = calls.filter(call => call.path.endsWith('/place'))
    assert.equal(orders[0].payload.quantity, '3.333')
    assert.equal(orders[0].payload.price, '3.00')
    assert.equal(orders[0].payload.symbol, 'AAPL')
    assert.equal(orders[0].payload.tokenize, 'false')
    assert.equal(orders[0].payload.recvWindow, '12345')
    assert.equal(orders[0].payload.quoteAsset, 'USDC')
    assert.equal(orders[0].payload.side, 'BUY')
    assert.equal(orders[0].payload.timeInForce, 'DAY')
    assert.equal(orders[1].payload.quantity, '3')
    assert.equal(calls.filter(call => call.path.endsWith('/exchangeInfo')).length, 2)
    assert.equal(options.symbol, 'aapl')
    for (const order of orders) {
      for (const field of ['amountInUSD', 'entryPrice', 'notional']) assert.equal(order.payload[field], undefined)
    }
  })

  for (const [name, extra] of [['omitted', {}], ['zero', { minQty: '0' }], ['positive', { minQty: '1.25' }]]) {
    check(`${name} minQty allows every supported placement with one cached snapshot and one submission per order`, async ({ client, calls, state }) => {
      state.rules = Object.freeze(oktaRules(extra))
      client = nextClient(client)
      state.quote = { symbol: 'OKTA', bidPrice: '10.00', askPrice: '10.01' }
      const raw = await client.getSymbolInfo('OKTA')
      assert.deepEqual(raw, state.rules)
      assert.equal(Object.hasOwn(raw, 'minQty'), Object.hasOwn(extra, 'minQty'))
      for (const [method, params] of oktaOrders) {
        const start = calls.length
        assert.deepEqual(await client[method](params), state.placement)
        assert.deepEqual(calls.slice(start).map(call => call.path.split('/').at(-1)), ['quote', 'place'])
        const payload = calls.at(-1).payload
        assert.equal(payload.side, params.side)
        assert.equal(payload.quoteAsset, 'USDC')
        if (payload.orderType === 'MARKET' && payload.side === 'BUY') {
          assert.equal(payload.notional, '12.5')
          assert.equal(payload.quantity, undefined)
        } else {
          assert.equal(payload.quantity, '1.25')
          assert.equal(payload.notional, undefined)
        }
        assert.equal(payload.amountInUSD, undefined)
        assert.equal(payload.minQty, undefined)
      }
      assert.deepEqual(raw, oktaRules(extra))
    })
  }

  check('rejects supplied invalid minQty and reversed bounds on every placement path', async ({ client, calls, state }) => {
    const invalidFloors = [null, 0, 1, -1, '', ' ', ' 0', '0 ', '-0', '-0.1', '1e-9', 'Infinity', 'NaN',
      '.1', '1.', '1.2.3', 'bad', true, false, {}, []]
    for (const [method, params] of oktaOrders) {
      for (const minQty of invalidFloors) {
        state.rules = oktaRules({ minQty })
        client = nextClient(client)
        await assert.rejects(client[method](params), /symbol.minQty/)
      }
      for (const extra of [{ minQty: '1000000.000000001' }, { minNotional: '1000000.00000001' }]) {
        state.rules = oktaRules(extra)
        client = nextClient(client)
        await assert.rejects(client[method](params), /minimum exceeds maximum/)
      }
    }
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 0)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('enforces a supplied quantity floor exactly without raising the requested size', async ({ client, calls, state }) => {
    state.rules = oktaRules({ minQty: '1.250000001' })
    state.quote = { bidPrice: '10.00', askPrice: '10.01' }
    for (const [method, params] of oktaOrders) {
      // MARKET BUY supplies notional only; its execution quantity is determined by Binance.
      if (params.side === 'BUY' && (method === 'createMarketOrder' || params.orderType === 'MARKET')) continue
      await assert.rejects(client[method](params), /quantity is outside symbol bounds/)
    }
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('omitted minQty preserves required decimal rules, quantity caps, symbol identity and tradability', async ({ client, calls, state }) => {
    state.quote = { bidPrice: '10.00', askPrice: '10.01' }
    for (const [method, params] of oktaOrders) {
      for (const field of ['stepSize', 'maxQty', 'minNotional', 'maxNotional']) {
        const invalid = [undefined, null, 1, '-1', '', '1e2', 'Infinity']
        if (field !== 'minNotional') invalid.push('0')
        for (const value of invalid) {
          state.rules = oktaRules({ [field]: value })
          client = nextClient(client)
          await assert.rejects(client[method](params), new RegExp(`symbol.${field}`))
        }
      }
      for (const extra of [{ symbol: 'MRNA' }, { tradability: 'UNKNOWN' }, { tradability: 'OFFMARKET' }]) {
        state.rules = oktaRules(extra)
        client = nextClient(client)
        await assert.rejects(client[method](params), /Missing or malformed symbol rules/)
      }
      for (const tradability of ['NONE', params.side === 'BUY' ? 'SELL' : 'BUY']) {
        state.rules = oktaRules({ tradability })
        client = nextClient(client)
        await assert.rejects(client[method](params), /does not allow/)
      }
      if (params.side === 'BUY' && (method === 'createMarketOrder' || params.orderType === 'MARKET')) continue
      state.rules = oktaRules({ maxQty: '1' })
      client = nextClient(client)
      await assert.rejects(client[method](params), /quantity is outside symbol bounds/)
    }
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('omitted minQty preserves positive quantities, exact step alignment and notional bounds', async ({ client, calls, state }) => {
    state.rules = oktaRules()
    state.quote = { bidPrice: '10.00', askPrice: '10.01' }
    for (const [method, params] of oktaOrders) {
      if (params.side !== 'BUY' || (method !== 'createMarketOrder' && params.orderType !== 'MARKET')) {
        await assert.rejects(client[method]({ ...params,
          ...(method === 'placeOrder' ? { quantity: '0' } : { amountInUSD: 1e-9 }) }), /quantity/)
        if (method === 'placeOrder') {
          await assert.rejects(client[method]({ ...params, quantity: '1.2500000001' }), /exact stepSize increment/)
        }
      }
      // Direct MARKET SELL has no estimated notional; Binance checks its execution notional.
      if (method === 'placeOrder' && params.orderType === 'MARKET' && params.side === 'SELL') continue
      for (const extra of [{ minNotional: '12.50000001' }, { maxNotional: '12.49999999' }]) {
        state.rules = oktaRules(extra)
        client = nextClient(client)
        await assert.rejects(client[method](params), /notional is outside symbol bounds/)
      }
      state.rules = oktaRules()
      client = nextClient(client)
    }
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('omitted minQty preserves LIMIT session/fractional and all placement spread guards', async ({ client, calls, state }) => {
    for (const [method, params] of oktaOrders) {
      state.rules = oktaRules()
      client = nextClient(client)
      state.quote = { bidPrice: '10.00', askPrice: '11.00' }
      await assert.rejects(client[method](params), /maxSpreadPercent/)
      state.quote = { bidPrice: '10.00', askPrice: '10.01' }
      if (method !== 'createLimitOrder' && params.orderType !== 'LIMIT') continue
      for (const tradingSession of [undefined, 'CLOSED']) {
        await assert.rejects(client[method]({ ...params, tradingSession }), /tradingSession/)
      }
      await assert.rejects(client[method]({ ...params, timeInForce: 'GTC' }), /fractional GTC/)
      for (const [tradingSession, field] of [['RTH', 'fractionable'], ['EXTENDED', 'fractionableEh'],
        ['EXTENDED', 'extendedSession'], ['24H', 'overnightSupported']]) {
        for (const value of [false, undefined]) {
          state.rules = oktaRules({ [field]: value })
          client = nextClient(client)
          await assert.rejects(client[method]({ ...params, tradingSession }), new RegExp(field))
        }
      }
      if (method === 'createLimitOrder') {
        state.rules = oktaRules()
        client = nextClient(client)
        state.quote = { bidPrice: '10.00', askPrice: '10.00' }
        await assert.rejects(client[method]({ ...params, rejectMarketable: true }), /rejectMarketable/)
      }
    }
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('rejectMarketable rejects equal and crossing prices on both sides without submitting', async ({ client, calls, state }) => {
    state.quote = { symbol: 'AAPL', bidPrice: '3.00', askPrice: '3.01' }
    for (const [side, entryPrice] of [['BUY', '3.01'], ['BUY', '3.02'], ['SELL', '3.00'], ['SELL', '2.99']]) {
      const options = Object.freeze(limit({ side, entryPrice, rejectMarketable: true }))
      await assert.rejects(client.createLimitOrder(options), error =>
        error instanceof RangeError && /rejectMarketable.*marketable/.test(error.message) && error.clientOrderId === undefined)
      assert.equal(options.entryPrice, entryPrice)
    }
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 4)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('rejectMarketable checks one opposing quote after rules and preserves accepted order fields', async ({ client, calls, state }) => {
    state.quote = { symbol: 'aapl', bidPrice: '2.99', askPrice: '3.01' }
    const clientOrderId = 'client_1234567890123456789012345678'
    for (const side of ['BUY', 'SELL']) {
      assert.deepEqual(await client.createLimitOrder(limit({ side, clientOrderId, rejectMarketable: true })), state.placement)
    }
    assert.deepEqual(calls.map(call => call.path.split('/').at(-1)),
      ['exchangeInfo', 'quote', 'place', 'quote', 'place'])
    for (const call of calls.filter(call => call.path.endsWith('/place'))) {
      assert.equal(call.payload.price, '3.00')
      assert.equal(call.payload.quantity, '3.333')
      assert.equal(call.payload.clientOrderId, clientOrderId)
      assert.equal(call.payload.rejectMarketable, undefined)
    }
    assert.ok(calls.filter(call => call.path.endsWith('/quote')).every(call => call.payload.symbol === 'AAPL'))
  })

  check('rejectMarketable preserves sub-cent distances on either side of a limit', async ({ client, calls, state }) => {
    state.quote = { bidPrice: '2.99999999999999999999', askPrice: '3.00000000000000000001' }
    await client.createLimitOrder(limit({ rejectMarketable: true }))
    await client.createLimitOrder(limit({ side: 'SELL', rejectMarketable: true }))
    state.quote = { bidPrice: '3.00000000000000000000', askPrice: '3.00000000000000000000' }
    await assert.rejects(client.createLimitOrder(limit({ rejectMarketable: true })), /rejectMarketable/)
    await assert.rejects(client.createLimitOrder(limit({ side: 'SELL', rejectMarketable: true })), /rejectMarketable/)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 2)
  })

  check('rejectMarketable fails before submission for unavailable, invalid or failed quotes', async ({ client, calls, state }) => {
    let generated = 0
    client.createClientOrderId = () => { generated++; return randomUUID() }
    for (const side of ['BUY', 'SELL']) {
      const field = side === 'BUY' ? 'askPrice' : 'bidPrice'
      for (const quote of [null, {}, { bidPrice: '2.99', askPrice: '3.01', [field]: undefined },
        ...['0', '-1', 'invalid', false, 'Infinity'].map(value => ({ [field]: value })),
        { symbol: 'MSFT', bidPrice: '2.99', askPrice: '3.01' }]) {
        state.quote = quote
        await assert.rejects(client.createLimitOrder(limit({ side, rejectMarketable: true })))
      }
    }
    state.handler = call => call.path.endsWith('/quote') ? { httpStatus: 503, rawBody: 'quote unavailable' } : undefined
    await assert.rejects(client.createLimitOrder(limit({ rejectMarketable: true })), error =>
      /503/.test(error.message) && error.clientOrderId === undefined)
    const error = new TypeError('quote transport disconnected')
    state.handler = call => { if (call.path.endsWith('/quote')) throw error }
    await assert.rejects(client.createLimitOrder(limit({ rejectMarketable: true })), actual => actual === error)
    assert.equal(error.clientOrderId, undefined)
    assert.equal(generated, 0)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('rejectMarketable is a strict opt-in boolean and never reaches the wire', async ({ client, calls, state }) => {
    for (const rejectMarketable of [null, 0, 1, 'true', 'false', {}, []]) {
      await assert.rejects(client.createLimitOrder(limit({ rejectMarketable })), /rejectMarketable must be a boolean/)
    }
    assert.equal(calls.length, 0)
    await client.createLimitOrder(limit())
    await client.createLimitOrder(limit({ rejectMarketable: false }))
    await client.createLimitOrder(limit({ rejectMarketable: undefined }))
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 3)
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 3)
    assert.ok(calls.every(call => call.payload.rejectMarketable === undefined))
    await assert.rejects(client.createMarketOrder({ symbol: 'AAPL', amountInUSD: 10, rejectMarketable: true }), /rejectMarketable is not allowed/)
    await assert.rejects(client.placeOrder(direct({ rejectMarketable: true })), /rejectMarketable is not allowed/)
  })

  check('rejectMarketable runs only after final size and symbol-rule validation', async ({ client, calls, state }) => {
    state.rules.stepSize = '1'
    await assert.rejects(client.createLimitOrder(limit({ amountInUSD: 1, rejectMarketable: true })), /quantity/)
    state.rules = { ...rules(), tradability: 'NONE' }
    client = nextClient(client)
    await assert.rejects(client.createLimitOrder(limit({ rejectMarketable: true })), /does not allow/)
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 0)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('guarded submission retains its reconciliation ID and does not retry a failed order', async ({ client, calls, state }) => {
    const error = new TypeError('order transport disconnected')
    state.handler = call => { if (call.path.endsWith('/place')) throw error }
    await assert.rejects(client.createLimitOrder(limit({ rejectMarketable: true, maxSpreadPercent: 1 })), actual => actual === error)
    assert.deepEqual(calls.map(call => call.path.split('/').at(-1)), ['exchangeInfo', 'quote', 'place'])
    assert.equal(error.clientOrderId, calls.at(-1).payload.clientOrderId)
    assert.match(error.clientOrderId, /^[a-f0-9-]{36}$/)
  })

  check('maxSpreadPercent enforces exact midpoint thresholds on both order types and sides', async ({ client, calls, state }) => {
    const clientOrderId = 'client_1234567890123456789012345678'
    for (const [method, params] of monetaryOrders) {
      state.quote = { symbol: ' aapl ', bidPrice: '99.95', askPrice: '100.05' }
      for (const maxSpreadPercent of [0.1, 0.2]) {
        const start = calls.length
        const expectedRoutes = client.exchangeInfo ? ['quote', 'place'] : ['exchangeInfo', 'quote', 'place']
        const options = Object.freeze({ ...params, maxSpreadPercent, clientOrderId })
        assert.deepEqual(await client[method](options), state.placement)
        assert.deepEqual(calls.slice(start).map(call => call.path.split('/').at(-1)), expectedRoutes)
        const payload = calls.at(-1).payload
        assert.equal(payload.clientOrderId, clientOrderId)
        assert.equal(payload.side, params.side)
        if (method === 'createLimitOrder') {
          assert.equal(payload.price, '3.00')
          assert.equal(payload.quantity, '3.333')
        } else if (params.side === 'SELL') {
          assert.equal(payload.quantity, '0.1')
          assert.equal(payload.notional, undefined)
        } else {
          assert.equal(payload.notional, '10')
          assert.equal(payload.quantity, undefined)
        }
      }
      await assert.rejects(client[method]({ ...params, maxSpreadPercent: 0.0999 }), error =>
        error instanceof RangeError && /maxSpreadPercent/.test(error.message) && error.clientOrderId === undefined)
      state.quote.askPrice = '100.06'
      await assert.rejects(client[method]({ ...params, maxSpreadPercent: 0.1 }), /maxSpreadPercent/)
      state.quote.askPrice = '100.04'
      await client[method]({ ...params, maxSpreadPercent: 0.1 })
    }
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 12)
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 20)
    assert.ok(calls.every(call => call.payload.maxSpreadPercent === undefined))
  })

  check('maxSpreadPercent accepts tiny positive limits and compares original prices', async ({ client, calls, state }) => {
    for (const [method, params] of placementOrders) {
      state.quote = { bidPrice: '100', askPrice: '100' }
      await client[method]({ ...params, maxSpreadPercent: 1e-20 })
      state.quote.askPrice = '100.01'
      await assert.rejects(client[method]({ ...params, maxSpreadPercent: 1e-20 }), /maxSpreadPercent/)
      await client[method]({ ...params, maxSpreadPercent: 0.02 })
    }
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, placementOrders.length * 2)
  })

  check('maxSpreadPercent validates before requests on every placement path', async ({ client, calls }) => {
    for (const [method, params] of placementOrders) {
      for (const maxSpreadPercent of [0, -0, 2.0000000000000004, 3, Number.MAX_VALUE,
        null, '', '0.1', NaN, Infinity, -Infinity, -1, true, false, {}, []]) {
        await assert.rejects(client[method]({ ...params, maxSpreadPercent }), error =>
          error instanceof TypeError && /maxSpreadPercent.*greater than 0 and at most 2/.test(error.message))
      }
    }
    assert.equal(calls.length, 0)
  })

  check('default and explicit 2% spread thresholds enforce the exact inclusive boundary', async ({ client, calls, state }) => {
    for (const extra of [{}, { maxSpreadPercent: undefined }, { maxSpreadPercent: 2 }]) {
      for (const [method, params] of placementOrders) {
        state.quote = { bidPrice: '99', askPrice: '101' }
        const start = calls.length
        const expectedRoutes = client.exchangeInfo ? ['quote', 'place'] : ['exchangeInfo', 'quote', 'place']
        await client[method]({ ...params, ...extra })
        assert.deepEqual(calls.slice(start).map(call => call.path.split('/').at(-1)), expectedRoutes)
        state.quote.askPrice = '101.01'
        await assert.rejects(client[method]({ ...params, ...extra }), error =>
          error instanceof RangeError && /maxSpreadPercent.*2%/.test(error.message) && error.clientOrderId === undefined)
      }
    }
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, placementOrders.length * 6)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, placementOrders.length * 3)
    assert.ok(calls.every(call => call.payload.maxSpreadPercent === undefined))
  })

  check('direct placement accepts a stricter spread threshold without forwarding it to Binance', async ({ client, calls, state }) => {
    state.quote = { bidPrice: '99.95', askPrice: '100.05' }
    for (const [, params] of placementOrders.filter(([method]) => method === 'placeOrder')) {
      await client.placeOrder({ ...params, maxSpreadPercent: 0.1 })
      await assert.rejects(client.placeOrder({ ...params, maxSpreadPercent: 0.0999 }), /maxSpreadPercent/)
    }
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 8)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 4)
    assert.ok(calls.every(call => call.payload.maxSpreadPercent === undefined))
  })

  check('the default spread guard rejects unavailable quotes on every placement path', async ({ client, calls, state }) => {
    let generated = 0
    client.createClientOrderId = () => { generated++; return randomUUID() }
    for (const extra of [{}, { maxSpreadPercent: undefined }]) {
      for (const [method, params] of placementOrders) {
        for (const quote of [null, {}, { bidPrice: '3' }, { askPrice: '3.01' }]) {
          state.quote = quote
          await assert.rejects(client[method]({ ...params, ...extra }))
        }
      }
    }
    assert.equal(generated, 0)
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, placementOrders.length * 8)
    assert.equal(calls.filter(call => call.method === 'POST').length, 0)
  })

  check('raw apiClient placement cannot bypass the spread guard', async ({ client, calls }) => {
    for (const [, params] of placementOrders.filter(([method]) => method === 'placeOrder')) {
      await assert.rejects(client.apiClient('placeOrder', params), error =>
        error instanceof TypeError && /placeOrder/.test(error.message))
    }
    assert.equal(calls.length, 0)
  })

  check('the default guard blocks EWT and USO across helpers, direct placement and wallet selling and logs rejections', async ({ client, calls, state, errors }) => {
    const quotes = [
      { symbol: 'EWT', bidPrice: '96.84', askPrice: '115.52', bidSize: 100, askSize: 100 },
      { symbol: 'USO', bidPrice: '104.08', askPrice: '163', bidSize: 100, askSize: 100 }
    ]
    let generated = 0
    client.createClientOrderId = () => { generated++; return randomUUID() }
    for (const quote of quotes) {
      state.rules = { ...rules(), symbol: quote.symbol }
      client = nextClient(client)
      state.quote = quote
      for (const [method, params] of placementOrders) {
        await assert.rejects(client[method]({ ...params, symbol: quote.symbol }), error => {
          assert.ok(error instanceof RangeError)
          assert.match(error.message, /maxSpreadPercent.*2%/)
          assert.equal(error.clientOrderId, undefined)
          assert.ok(errors.includes(error))
          return true
        })
      }
    }
    state.trades = page(quotes.map(({ symbol }, i) => fill(i, { symbol, qty: '1' })))
    state.handler = call => {
      if (call.path.endsWith('/exchangeInfo')) return { symbols: quotes.map(({ symbol }) => ({ ...rules(), symbol })) }
      if (call.path.endsWith('/quote')) return quotes.find(({ symbol }) => symbol === call.payload.symbol)
    }
    client = nextClient(client)
    const results = await client.sellPositions(null)
    assert.equal(results.length, 2)
    for (const [i, { symbol, quantity, error }] of results.entries()) {
      assert.equal(symbol, quotes[i].symbol)
      assert.equal(quantity, '1')
      assert.ok(error instanceof RangeError)
      assert.match(error.message, /maxSpreadPercent.*2%/)
      assert.equal(error.clientOrderId, undefined)
      assert.ok(errors.includes(error))
    }
    assert.equal(generated, 0)
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, placementOrders.length * 2 + 4)
    assert.equal(calls.filter(call => call.method === 'POST').length, 0)
  })

  check('maxSpreadPercent logs invalid, crossed and mismatched quotes before generating IDs or submitting', async ({ client, calls, state, errors }) => {
    let generated = 0
    client.createClientOrderId = () => { generated++; return randomUUID() }
    const valid = { bidPrice: '3', askPrice: '3.01' }
    const invalid = [null, {}, { bidPrice: '4', askPrice: '3' },
      ...['bidPrice', 'askPrice'].flatMap(field =>
        [undefined, null, '0', '-1', 'invalid', false, 'Infinity'].map(value => ({ ...valid, [field]: value }))),
      ...['MSFT', '', null, 123].map(symbol => ({ ...valid, symbol }))]
    for (const [method, params] of placementOrders) {
      for (const quote of invalid) {
        state.quote = quote
        await assert.rejects(client[method]({ ...params, maxSpreadPercent: 1 }), error => errors.at(-1) === error)
      }
    }
    assert.equal(generated, 0)
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, placementOrders.length * invalid.length)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('the default spread guard propagates quote failures without retries or submission', async ({ client, calls, state }) => {
    const error = new TypeError('quote transport disconnected')
    for (const [method, params] of placementOrders) {
      state.handler = call => call.path.endsWith('/quote') ? { httpStatus: 503, rawBody: 'quote unavailable' } : undefined
      await assert.rejects(client[method](params), actual =>
        /503/.test(actual.message) && actual.clientOrderId === undefined)
      state.handler = call => { if (call.path.endsWith('/quote')) throw error }
      await assert.rejects(client[method](params), actual => actual === error)
    }
    assert.equal(error.clientOrderId, undefined)
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, placementOrders.length * 2)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('LIMIT spread and marketability guards share one quote and each can reject', async ({ client, calls, state }) => {
    for (const side of ['BUY', 'SELL']) {
      const options = limit({ side, rejectMarketable: true, maxSpreadPercent: 1 })
      state.quote = { bidPrice: '2.99', askPrice: '3.01' }
      await client.createLimitOrder(options)
      state.quote = { bidPrice: '2', askPrice: '4' }
      await assert.rejects(client.createLimitOrder(options), /maxSpreadPercent/)
      state.quote = { bidPrice: '3', askPrice: '3' }
      await assert.rejects(client.createLimitOrder(options), /rejectMarketable/)
    }
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 6)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 2)
    assert.ok(calls.every(call => call.payload.rejectMarketable === undefined && call.payload.maxSpreadPercent === undefined))
  })

  check('maxSpreadPercent avoids unnecessary quote requests when sizing or rules already reject', async ({ client, calls, state }) => {
    state.rules.stepSize = '1'
    await assert.rejects(client.createLimitOrder(limit({ amountInUSD: 1, maxSpreadPercent: 1 })), /quantity/)
    state.rules = { ...rules(), minNotional: '20' }
    client = nextClient(client)
    await assert.rejects(client.createMarketOrder({ symbol: 'AAPL', amountInUSD: 10, maxSpreadPercent: 1 }), /notional/)
    state.rules = { ...rules(), tradability: 'NONE' }
    client = nextClient(client)
    await assert.rejects(client.createLimitOrder(limit({ maxSpreadPercent: 1 })), /does not allow/)
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 0)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('market BUY uses notional and both sides share one spread quote with sizing', async ({ client, calls, state }) => {
    state.rules.fractionable = false
    state.rules.fractionableEh = false
    await client.createMarketOrder({ symbol: 'aapl', amountInUSD: 10 })
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 1)
    await client.createMarketOrder({ symbol: 'aapl', side: 'SELL', amountInUSD: 10, walletType: 'CARD' })
    const orders = calls.filter(call => call.path.endsWith('/place'))
    assert.equal(orders[0].payload.notional, '10')
    assert.equal(orders[0].payload.quantity, undefined)
    assert.equal(orders[1].payload.quantity, '3.333')
    assert.equal(orders[1].payload.notional, undefined)
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 2)
    for (const order of orders) {
      for (const field of ['price', 'entryPrice', 'amountInUSD', 'tradingSession']) assert.equal(order.payload[field], undefined)
    }
  })

  check('market SELL sizes and checks notional with the first bid, then rereads the quote for spread', async ({ client, calls, state }) => {
    state.rules.maxNotional = '12'
    const reads = []
    let bids = 0
    client.getQuote = async () => ({
      get symbol() { reads.push('symbol'); return 'aapl' },
      get bidPrice() { reads.push('bid'); return ++bids === 1 ? '3' : '4' },
      get askPrice() { reads.push('ask'); return '4.01' }
    })
    let snapshot
    await client.createMarketOrder({
      symbol: 'AAPL', side: 'SELL', amountInUSD: 12, maxSellQuantity: '003.555999', bufferSteps: 1,
      beforeSubmit: order => { snapshot = order }
    })
    assert.deepEqual(reads, ['symbol', 'symbol', 'bid', 'symbol', 'symbol', 'bid', 'ask'])
    assert.equal(snapshot.quantity, '3.554')
    assert.equal(calls.at(-1).payload.quantity, snapshot.quantity)
    assert.equal(calls.at(-1).payload.maxSellQuantity, undefined)
  })

  check('a failing second bid getter logs the same error once and stops before the ask or callback', async ({ client, calls, errors }) => {
    const failure = Object.freeze(new Error('second bid failed'))
    let reads = 0
    client.getQuote = async () => ({
      get bidPrice() {
        if (++reads === 1) return '3'
        throw failure
      },
      get askPrice() { assert.fail('unexpected ask read') }
    })
    await assert.rejects(client.createMarketOrder({
      symbol: 'AAPL', side: 'SELL', amountInUSD: 12, beforeSubmit: () => assert.fail('unexpected callback')
    }), error => error === failure)
    assert.equal(reads, 2)
    assert.equal(errors.length, 1)
    assert.equal(errors[0], failure)
    assert.ok(calls.every(call => call.path.endsWith('/exchangeInfo')))
  })

  check('placement errors keep their original precedence before any requests', async ({ client, calls, errors }) => {
    for (const [method, params, message] of [
      ['createLimitOrder', limit({ rejectMarketable: null, maxSpreadPercent: 0 }), 'rejectMarketable must be a boolean'],
      ['createMarketOrder', { amountInUSD: 0, maxSpreadPercent: 3 }, 'maxSpreadPercent must be a finite number greater than 0 and at most 2'],
      ['createMarketOrder', { amountInUSD: Infinity }, 'amountInUSD must be a finite number greater than zero'],
      ['placeOrder', direct({ symbol: ' ', side: null }), 'symbol must be a non-empty string'],
      ['placeOrder', direct({ side: null, price: 'bad' }), 'side cannot be null'],
      ['placeOrder', direct({ beforeSubmit: null, bufferSteps: -1 }), 'beforeSubmit must be a function'],
      ['placeOrder', direct({ maxSellQuantity: 2 }), 'maxSellQuantity must be a decimal string'],
      ['placeOrder', direct({ side: 'SELL', bufferSteps: 0, quantity: undefined }), 'quantity must be a positive decimal']
    ]) await assert.rejects(client[method](params), { name: 'TypeError', message })
    assert.deepEqual(calls, [])
    assert.deepEqual(errors, [])
  })

  checkAutomatic('only sized SELL orders canonicalize the original quantity string', async ({ client, calls }) => {
    const snapshots = []
    const params = direct({ side: 'SELL', price: '003.00', quantity: '01.000', beforeSubmit: order => snapshots.push(order) })
    await client.placeOrder(params)
    await client.placeOrder({ ...params, quantityMode: 'EXACT' })
    const sent = calls.filter(call => call.path.endsWith('/place')).map(call => call.payload)
    for (const orders of [snapshots, sent]) {
      assert.deepEqual(orders.map(order => order.quantity), ['1', '01.000'])
      assert.deepEqual(orders.map(order => order.price), ['003.00', '003.00'])
    }
    assert.equal(params.quantity, '01.000')
  })

  checkAutomatic('custom Decimal SELLs check the serialized quantity against limits before quoting', async ({ client, calls, state, errors }) => {
    class Oversized extends Decimal { toString() { return '3' } }
    state.rules.maxQty = '2'
    const sell = { symbol: 'AAPL', side: 'SELL', quantity: new Oversized('1'), beforeSubmit: () => assert.fail('unexpected callback') }
    for (const order of [direct(sell), { ...sell, orderType: 'MARKET' }, direct({ ...sell, bufferSteps: 0 })]) {
      await assert.rejects(client.placeOrder(order), { name: 'RangeError', message: 'quantity is outside symbol bounds' })
    }
    assert.deepEqual(calls.map(call => call.path.split('/').at(-1)), ['exchangeInfo'])
    assert.deepEqual(errors, [])
  })

  checkAutomatic('custom Decimal SELLs serialize once after capping and before automatic or manual buffering', async ({ client, calls }) => {
    const reads = []
    class Estimate extends Decimal {
      gt(cap) { reads.push(['gt', cap]); return super.gt(cap) }
      gte(cap) { reads.push(['gte', cap.toString()]); return super.gte(cap) }
      toString() { reads.push('serialize'); return '001.2349' }
    }
    const snapshots = []
    const sell = { symbol: 'AAPL', side: 'SELL', orderType: 'MARKET', maxSellQuantity: '001.5009',
      beforeSubmit: order => snapshots.push(order.quantity) }
    for (const bufferSteps of [undefined, 0, 2]) {
      await client.placeOrder({ ...sell, quantity: new Estimate('1'), bufferSteps })
      assert.deepEqual(reads.splice(0), [['gt', '001.5009'], ['gte', '1.5'], 'serialize'])
    }
    await client.placeOrder({ ...sell, quantity: new Estimate('2') })
    assert.deepEqual(reads, [['gt', '001.5009']])
    assert.deepEqual(snapshots, ['1.233', '1.234', '1.232', '1.499'])
    assert.deepEqual(calls.filter(call => call.path.endsWith('/place')).map(call => call.payload.quantity), snapshots)
  })

  checkAutomatic('custom Decimal SELLs apply maxSellQuantity before buffering', async ({ client, calls }) => {
    class Estimate extends Decimal { toString() { return '3' } }
    const snapshots = []
    const sell = { symbol: 'AAPL', side: 'SELL', quantity: new Estimate('1'),
      beforeSubmit: order => snapshots.push(order.quantity) }
    for (const order of [direct(sell), { ...sell, orderType: 'MARKET' }]) {
      await client.placeOrder({ ...order, maxSellQuantity: '2' })
      for (const bufferSteps of [undefined, 0, 2]) {
        await client.placeOrder({ ...order, maxSellQuantity: '001.5009', bufferSteps })
      }
    }
    const expected = ['2', '1.499', '1.5', '1.498']
    assert.deepEqual(snapshots, [...expected, ...expected])
    assert.deepEqual(calls.filter(call => call.path.endsWith('/place')).map(call => call.payload.quantity), snapshots)
  })

  check('custom Decimal SELLs respect exact maxSellQuantity even with an overridden gt', async ({ client, calls, state }) => {
    class Estimate extends Decimal { gt() { return false } }
    state.rules.stepSize = '0.000000000000000001'
    const maxSellQuantity = '1.000000000000000001'
    await client.placeOrder(direct({ side: 'SELL', quantity: new Estimate('1.000000000000000002'), maxSellQuantity }))
    assert.equal(calls.at(-1).payload.quantity, maxSellQuantity)
  })

  checkAutomatic('custom Decimal SELLs recheck bounds and GTC rules after maxSellQuantity', async ({ client, calls, state, errors }) => {
    class Estimate extends Decimal { toString() { return '3' } }
    state.rules.minQty = '1.5'
    const sell = direct({ side: 'SELL', quantity: new Estimate('1'), maxSellQuantity: '1.5009',
      beforeSubmit: () => assert.fail('unexpected callback') })
    await assert.rejects(client.placeOrder(sell), { name: 'RangeError', message: 'quantity is outside symbol bounds' })
    await assert.rejects(client.placeOrder({ ...sell, timeInForce: 'GTC' }),
      { name: 'TypeError', message: 'placeOrder: fractional GTC orders require tradingSession EXTENDED or 24H' })
    assert.deepEqual(calls.map(call => call.path.split('/').at(-1)), ['exchangeInfo'])
    assert.deepEqual(errors, [])
  })

  checkAutomatic('custom Decimal SELLs retain serialization errors and skip serialization in EXACT mode', async ({ client, calls, errors }) => {
    const failure = new Error('serialization failed')
    class Throws extends Decimal { toString() { throw failure } }
    const sell = { symbol: 'AAPL', side: 'SELL', orderType: 'MARKET', quantity: new Throws('1') }
    await assert.rejects(client.placeOrder({ ...sell, quantityMode: 'EXACT' }),
      { name: 'TypeError', message: 'placeOrder.quantity must be a positive decimal string' })
    assert.deepEqual(calls, [])
    await assert.rejects(client.placeOrder(sell), error => error === failure)
    for (const [value, name, message] of [
      [2, 'TypeError', 'quantity must be a decimal string'],
      ['bad', 'TypeError', 'quantity must be a positive decimal'],
      ['0', 'RangeError', 'quantity must be greater than zero']
    ]) {
      class Invalid extends Decimal { toString() { return value } }
      for (const bufferSteps of [undefined, 0]) {
        await assert.rejects(client.placeOrder({ ...sell, quantity: new Invalid('1'), bufferSteps }), { name, message })
      }
    }
    assert.ok(calls.every(call => call.path.endsWith('/exchangeInfo')))
    assert.deepEqual(errors, [])
  })

  checkAutomatic('custom Decimal positivity checks run before and after loading SELL rules', async ({ client, calls }) => {
    for (const failAt of [2, 3]) {
      let checks = 0
      class Estimate extends Decimal { isZero() { return ++checks === failAt } }
      await assert.rejects(client.placeOrder(direct({ side: 'SELL', quantity: new Estimate('1') })),
        { name: 'RangeError', message: 'quantity must be greater than zero' })
      assert.equal(checks, failAt)
      assert.equal(calls.length, failAt === 2 ? 0 : 1)
    }
  })

  checkAutomatic('sellPositions validates custom Decimal wallet amounts and continues after a failed position', async ({ client, calls, state }) => {
    class Oversized extends Decimal { toString() { return '3' } }
    class Fraction extends Decimal { toString() { return '1.25' } }
    client.getEquityWallet = () => ({ AAPL: { amount: new Oversized('1') }, MSFT: { amount: new Fraction('1') } })
    state.handler = call => call.path.endsWith('/exchangeInfo')
      ? { symbols: ['AAPL', 'MSFT'].map(symbol => ({ ...rules(), symbol, maxQty: '2' })) } : undefined
    const [failed, submitted] = await client.sellPositions(null)
    assert.equal(failed.quantity, '3')
    assert.ok(failed.error instanceof RangeError)
    assert.equal(failed.error.message, 'quantity is outside symbol bounds')
    assert.equal(submitted.quantity, '1.249')
    assert.deepEqual(calls.filter(call => call.path.endsWith('/place')).map(call => call.payload.symbol), ['MSFT'])
  })

  check('market SELL sizing stops before the spread read while adjusted orders check notional after it', async ({ client, calls, errors }) => {
    const reads = []
    client.getQuote = () => ({
      get bidPrice() { reads.push('bid'); return '3' },
      get askPrice() { reads.push('ask'); return '3.01' }
    })
    const sell = { symbol: 'AAPL', side: 'SELL' }
    await assert.rejects(client.createMarketOrder({ ...sell, amountInUSD: 0.001 }),
      { name: 'RangeError', message: 'quantity must be greater than zero' })
    const tooSmall = { name: 'RangeError', message: 'notional is outside symbol bounds' }
    await assert.rejects(client.createMarketOrder({ ...sell, amountInUSD: 0.003 }), tooSmall)
    assert.deepEqual(reads, ['bid', 'bid'])
    await assert.rejects(client.placeOrder({ ...sell, orderType: 'MARKET', quantity: '0.001', bufferSteps: 0 }), tooSmall)
    assert.deepEqual(reads, ['bid', 'bid', 'bid', 'ask'])
    assert.deepEqual(errors, [])
    assert.ok(calls.every(call => call.path.endsWith('/exchangeInfo')))
  })

  check('sizing rechecks fractional GTC and preserves zero-quantity errors before fetching a quote', async ({ client, calls }) => {
    await assert.rejects(client.placeOrder(direct({
      side: 'SELL', quantity: '2', maxSellQuantity: '1.234', timeInForce: 'GTC'
    })), { name: 'TypeError', message: 'placeOrder: fractional GTC orders require tradingSession EXTENDED or 24H' })
    await assert.rejects(client.createLimitOrder(limit({ amountInUSD: 0.001 })),
      { name: 'TypeError', message: 'placeOrder.quantity must be a positive decimal string' })
    await assert.rejects(client.createLimitOrder(limit({ side: 'SELL', amountInUSD: 0.001, bufferSteps: 0 })),
      { name: 'RangeError', message: 'quantity must be greater than zero' })
    assert.ok(calls.every(call => call.path.endsWith('/exchangeInfo')))
  })

  check('rejects invalid sizing and never rounds up to a minimum', async ({ client, calls, state }) => {
    for (const value of ['10', 0, -1, NaN, Infinity, null, true, undefined]) {
      await assert.rejects(client.createLimitOrder(limit({ amountInUSD: value })), /amountInUSD/)
      await assert.rejects(client.createMarketOrder({ symbol: 'AAPL', amountInUSD: value }), /amountInUSD/)
    }
    for (const entryPrice of [0, '0', -1, NaN, '1.001', '1.000', '1e2', null]) {
      await assert.rejects(client.createLimitOrder(limit({ entryPrice })))
    }
    state.rules.stepSize = '1'
    state.rules.minQty = '1'
    client = nextClient(client)
    await assert.rejects(client.createLimitOrder(limit({ amountInUSD: 1 })), /quantity/)
    state.rules.minNotional = '10'
    client = nextClient(client)
    await assert.rejects(client.createLimitOrder(limit()), /notional/)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('validates every order combination and rejects forbidden/unknown fields', async ({ client, calls }) => {
    for (const params of [
      direct({ quantity: undefined }), direct({ price: undefined }), direct({ tradingSession: undefined }),
      direct({ notional: 10 }), direct({ quantity: '1.0001' }), direct({ amountInUSD: 10 }), direct({ entryPrice: 3 }),
      direct({ quoteAsset: 'USDT' }), direct({ tokenize: 'false' }), direct({ side: 'SELL', walletType: 'MAIN' }),
      direct({ side: null }), direct({ timeInForce: null }), direct({ quoteAsset: null }),
      direct({ walletType: 'SPOT' }), direct({ symbol: ' ' }), direct({ fee: '1' }),
      { symbol: 'AAPL', orderType: 'MARKET', quantity: '1' },
      { symbol: 'AAPL', orderType: 'MARKET', notional: '3', price: '3' },
      { symbol: 'AAPL', orderType: 'MARKET', notional: '3', tradingSession: 'RTH' },
      { symbol: 'AAPL', orderType: 'MARKET', notional: '3', timeInForce: 'GTC' },
      { symbol: 'AAPL', orderType: 'MARKET', side: 'SELL', notional: '3' }
    ]) await assert.rejects(client.placeOrder(params))
    for (const field of ['price', 'entryPrice', 'tradingSession', 'quantity', 'notional']) {
      await assert.rejects(client.createMarketOrder({ symbol: 'AAPL', amountInUSD: 10, [field]: '1' }))
    }
    await assert.rejects(client.createMarketOrder({ symbol: 'AAPL', amountInUSD: 10, timeInForce: 'GTC' }))
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
    await client.placeOrder(direct({ side: 'SELL', price: 3, quantity: 2 }))
    await client.placeOrder({ symbol: 'aapl', orderType: 'MARKET', notional: 10 })
    await client.placeOrder({ symbol: 'aapl', orderType: 'MARKET', side: 'SELL', quantity: 2 })
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 3)
  })

  check('enforces symbol directions, bounds and requested session support', async ({ client, state }) => {
    for (const extra of [{ tradability: 'NONE' }, { tradability: 'SELL' }, { stepSize: '0' },
      { maxQty: '0.1' }, { minNotional: '20' }, { maxNotional: '1' }, { minQty: '9', maxQty: '1' },
      { minQty: null }, { symbol: 'MSFT' }, { tradability: 'UNKNOWN' }]) {
      state.rules = { ...rules(), ...extra }
      client = nextClient(client)
      await assert.rejects(client.createLimitOrder(limit()))
    }
    state.rules = rules()
    client = nextClient(client)
    await assert.rejects(client.createLimitOrder(limit({ tradingSession: 'CLOSED' })))
    await assert.rejects(client.createLimitOrder(limit({ timeInForce: 'GTC' })), /fractional GTC/)
    for (const session of ['RTH', 'EXTENDED', '24H']) {
      await client.createLimitOrder(limit({ tradingSession: session }))
    }
    await client.createLimitOrder(limit({ tradingSession: '24H', timeInForce: 'GTC' }))
    for (const [session, flag] of [['RTH', 'fractionable'], ['EXTENDED', 'fractionableEh'],
      ['EXTENDED', 'extendedSession'], ['24H', 'overnightSupported']]) {
      state.rules = { ...rules(), [flag]: false }
      client = nextClient(client)
      await assert.rejects(client.createLimitOrder(limit({ tradingSession: session })), new RegExp(flag))
      state.rules[flag] = undefined
      client = nextClient(client)
      await assert.rejects(client.createLimitOrder(limit({ tradingSession: session })), new RegExp(flag))
    }
  })

  check('generates unique UUIDs, preserves supplied IDs and raw failed acknowledgements', async ({ client, calls, state }) => {
    const id = 'client_1234567890123456789012345678'
    await client.placeOrder(direct({ clientOrderId: id }))
    await client.placeOrder(direct())
    state.placement = { status: 'F', reason: 'declined', optional: null }
    assert.deepEqual(await client.placeOrder(direct()), state.placement)
    const ids = calls.filter(call => call.path.endsWith('/place')).map(call => call.payload.clientOrderId)
    assert.equal(ids[0], id)
    assert.match(ids[1], /^[a-f0-9-]{36}$/)
    assert.notEqual(ids[1], ids[2])
    for (const invalid of ['short', 'x'.repeat(37), ' '.repeat(32)]) {
      await assert.rejects(client.placeOrder(direct({ clientOrderId: invalid })), /clientOrderId/)
    }
  })

  check('invalid generated order IDs fail after the quote and before persistence or submission', async ({ client, calls, errors }) => {
    client.createClientOrderId = () => 'short'
    await assert.rejects(client.placeOrder(direct({ beforeSubmit: () => assert.fail('unexpected callback') })), {
      name: 'TypeError', message: 'placeOrder.clientOrderId must contain 32 to 36 letters, digits, underscores, or hyphens'
    })
    assert.deepEqual(calls.map(call => call.path.split('/').at(-1)), ['exchangeInfo', 'quote'])
    assert.deepEqual(errors, [])
  })

  check('transport rechecks a payload changed by an adapter after the final snapshot', async ({ client, calls, errors }) => {
    const send = client.apiClient.bind(client)
    const clientOrderId = 'a'.repeat(32)
    let snapshot
    client.apiClient = (key, payload) => {
      if (key === 'placeOrder') payload.quantity = '0'
      return send(key, payload)
    }
    await assert.rejects(client.placeOrder(direct({
      clientOrderId, price: '003.00', quantity: '01.000', beforeSubmit: order => { snapshot = order }
    })), { name: 'TypeError', message: 'placeOrder.quantity must be a positive decimal string', clientOrderId })
    assert.equal(snapshot.price, '003.00')
    assert.equal(snapshot.quantity, '01.000')
    assert.ok(Object.isFrozen(snapshot))
    assert.equal(errors.length, 1)
    assert.ok(!calls.some(call => call.path.endsWith('/place')))
  })

  check('retains identifiers and error identity without retrying uncertain writes', async ({ client, calls, state, errors }) => {
    const failure = new TypeError('transport disconnected')
    state.handler = call => { if (call.path.endsWith('/place')) throw failure }
    await assert.rejects(client.placeOrder(direct()), error => error === failure)
    assert.match(failure.clientOrderId, /^[a-f0-9-]{36}$/)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 1)
    assert.equal(errors[0], failure)
    state.handler = call => call.path.endsWith('/cancel') ? { httpStatus: 500, rawBody: 'unknown outcome' } : undefined
    await assert.rejects(client.cancelOrder({ orderId: 'order-2' }), error => error.orderId === 'order-2' && /500/.test(error.message))
    assert.equal(calls.filter(call => call.path.endsWith('/cancel')).length, 1)
    state.handler = call => call.path.endsWith('/place') ? { rawBody: '{bad JSON' } : undefined
    await assert.rejects(client.placeOrder(direct()), error => error instanceof SyntaxError && !!error.clientOrderId)
    state.handler = call => call.path.endsWith('/place') ? { status: 'S' } : undefined
    await assert.rejects(client.placeOrder(direct()), error => /invalid response/.test(error.message) && !!error.clientOrderId)
  })

  check('preserves transport errors when synchronous or asynchronous logging fails', async ({ client, state }) => {
    const failure = new TypeError('transport disconnected')
    const loggerFailure = new Error('logger disconnected')
    state.handler = () => { throw failure }
    for (const asynchronous of [false, true]) {
      let logged
      client.errorLogger = error => {
        logged = error
        if (asynchronous) return Promise.reject(loggerFailure)
        throw loggerFailure
      }
      await assert.rejects(client.getQuote('AAPL'), error => error === failure)
      assert.equal(logged, failure)
    }
  })

  check('waits for asynchronous logging to settle before rejecting with the original error', async ({ client, state }) => {
    const failure = new TypeError('transport disconnected')
    state.handler = () => { throw failure }
    for (const rejectLogger of [false, true]) {
      let started
      let release
      let settled = false
      let finished = false
      let logged
      const loggingStarted = new Promise(resolve => { started = resolve })
      const loggingGate = new Promise(resolve => { release = resolve })
      client.errorLogger = async error => {
        logged = error
        started()
        await loggingGate
        finished = true
        if (rejectLogger) throw new Error('logger disconnected')
      }
      const operation = client.getQuote('AAPL').then(
        () => { settled = true; return null },
        error => { settled = true; return error }
      )
      await loggingStarted
      await new Promise(setImmediate)
      assert.equal(logged, failure)
      assert.equal(settled, false)
      release()
      assert.equal(await operation, failure)
      assert.equal(finished, true)
    }
  })

  check('preserves quote guard errors when synchronous or asynchronous logging fails', async ({ client, calls, state }) => {
    for (const asynchronous of [false, true]) {
      let logged
      client.errorLogger = error => {
        logged = error
        const loggerFailure = new Error('logger disconnected')
        if (asynchronous) return Promise.reject(loggerFailure)
        throw loggerFailure
      }
      state.quote = { bidPrice: '99', askPrice: '102' }
      await assert.rejects(client.placeOrder(direct()), error =>
        error === logged && error instanceof RangeError && /maxSpreadPercent/.test(error.message))
      state.quote = { bidPrice: 'invalid', askPrice: '3.01' }
      await assert.rejects(client.createMarketOrder({ symbol: 'AAPL', side: 'SELL', amountInUSD: 10 }), error =>
        error === logged && error instanceof TypeError && /bidPrice/.test(error.message))
    }
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('attaches reconciliation IDs before invoking the logger exactly once', async ({ client, calls, state }) => {
    const snapshots = []
    client.errorLogger = error => snapshots.push({
      clientOrderId: error.clientOrderId, orderId: error.orderId, message: error.message
    })
    const failure = new TypeError('transport disconnected')
    for (const response of [failure, { httpStatus: 503, rawBody: 'unknown outcome' },
      { rawBody: '{bad JSON' }, { status: 'S' }]) {
      state.handler = call => {
        if (!call.path.endsWith('/place')) return
        if (response instanceof Error) throw response
        return response
      }
      const before = snapshots.length
      await assert.rejects(client.placeOrder(direct()))
      assert.equal(snapshots.length, before + 1)
      assert.equal(snapshots.at(-1).clientOrderId, calls.at(-1).payload.clientOrderId)
      assert.match(snapshots.at(-1).clientOrderId, /^[a-f0-9-]{36}$/)
    }
    state.handler = call => call.path.endsWith('/cancel') ? { httpStatus: 503, rawBody: 'unknown outcome' } : undefined
    await assert.rejects(client.cancelOrder({ orderId: 'order-2' }))
    assert.equal(snapshots.length, 5)
    assert.equal(snapshots.at(-1).orderId, 'order-2')
    assert.equal(snapshots.at(-1).clientOrderId, undefined)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 4)
    assert.equal(calls.filter(call => call.path.endsWith('/cancel')).length, 1)
  })

  check('preserves and logs frozen order errors when reconciliation IDs cannot be attached', async ({ client, state, errors }) => {
    const failure = Object.freeze(new TypeError('transport disconnected'))
    state.handler = call => {
      if (call.path.endsWith('/place') || call.path.endsWith('/cancel')) throw failure
    }
    await assert.rejects(client.placeOrder(direct()), error => error === failure)
    await assert.rejects(client.cancelOrder({ orderId: 'order-2' }), error => error === failure)
    assert.deepEqual(errors, [failure, failure])
  })

  check('sells all wallet positions sequentially with exact full quantities and placement defaults', async ({ client, calls, state }) => {
    state.trades = page([
      fill(1, { qty: '1.234567890123456789' }),
      fill(2, { symbol: 'NVDA', qty: '3' }),
      fill(3, { symbol: 'NVDA', side: 'SELL', qty: '0.9' }),
      fill(4, { symbol: 'MSFT', qty: '1' }),
      fill(5, { symbol: 'MSFT', side: 'SELL', qty: '1' })
    ])
    state.handler = call => call.path.endsWith('/exchangeInfo')
      ? { symbols: ['AAPL', 'NVDA'].map(symbol => ({ ...rules(), symbol, stepSize: '0.000000000000000001' })) }
      : undefined

    assert.deepEqual(await client.sellPositions(null), [
      { symbol: 'AAPL', quantity: '1.234567890123456789', ack: state.placement },
      { symbol: 'NVDA', quantity: '2.1', ack: state.placement }
    ])
    assert.deepEqual(calls.map(call => call.path.replace('/sapi/v1/equity/', '')), [
      'trade/history', 'market/quote', 'market/quote',
      'market/exchangeInfo', 'market/quote', 'order/place', 'market/quote', 'order/place'
    ])
    const orders = calls.filter(call => call.path.endsWith('/place'))
    for (const { payload } of orders) {
      assert.equal(payload.side, 'SELL')
      assert.equal(payload.orderType, 'MARKET')
      assert.equal(payload.timeInForce, 'DAY')
      assert.equal(payload.quoteAsset, 'USDC')
      for (const field of ['price', 'notional', 'tradingSession', 'amountInUSD']) {
        assert.equal(payload[field], undefined)
      }
    }
    assert.deepEqual(orders.map(call => [call.payload.symbol, call.payload.quantity]), [
      ['AAPL', '1.234567890123456789'], ['NVDA', '2.1']
    ])
    assert.notEqual(orders[0].payload.clientOrderId, orders[1].payload.clientOrderId)
  })

  check('sells only selected symbols, normalizes duplicates and reports missing positions', async ({ client, calls, state }) => {
    state.trades = page([fill(1, { qty: '1' }), fill(2, { symbol: 'NVDA', qty: '2' })])
    state.rules = { ...rules(), symbol: 'NVDA' }
    const selection = Object.freeze([
      Object.freeze({ symbol: ' nvda ' }), Object.freeze({ symbol: ' msft ' }), Object.freeze({ symbol: 'NVDA' })
    ])
    assert.deepEqual(await client.sellPositions(selection), [
      { symbol: 'NVDA', quantity: '2', ack: state.placement },
      { symbol: 'MSFT', skipped: 'NO_POSITION' }
    ])
    assert.deepEqual(calls.filter(call => call.path.endsWith('/place')).map(call => call.payload.symbol), ['NVDA'])
    assert.equal(calls.filter(call => call.path.endsWith('/trade/history')).length, 1)
    assert.equal(calls[0].payload.symbol, undefined)
  })

  check('validates the whole position selection before any API calls', async ({ client, calls }) => {
    await assert.rejects(client.sellPositions(), TypeError)
    for (const input of [undefined, {}, 'AAPL', false, 0, new Set(['AAPL']), new Array(1)]) {
      await assert.rejects(client.sellPositions(input), TypeError)
    }
    for (const entry of [null, undefined, [], 'AAPL', {}, { symbol: '' }, { symbol: ' ' },
      { symbol: null }, { symbol: 1 }, { symbol: 'AAPL', quantity: '1' }]) {
      await assert.rejects(client.sellPositions([{ symbol: 'AAPL' }, entry]), TypeError)
    }
    assert.equal(calls.length, 0)
  })

  check('handles empty selections and wallets without placing orders', async ({ client, calls }) => {
    assert.deepEqual(await client.sellPositions([]), [])
    assert.equal(calls.length, 0)
    assert.deepEqual(await client.sellPositions(null), [])
    assert.deepEqual(await client.sellPositions([{ symbol: 'AAPL' }]), [{ symbol: 'AAPL', skipped: 'NO_POSITION' }])
    assert.equal(calls.length, 2)
    assert.ok(calls.every(call => call.path.endsWith('/trade/history')))
  })

  check('does not sell partial holdings when a later wallet page fails', async ({ client, calls, state }) => {
    const rows = Array.from({ length: 100 }, (_, i) => fill(i))
    state.handler = call => call.payload.current === '1'
      ? page(rows, 1, 101) : { httpStatus: 500, rawBody: 'history unavailable' }
    await assert.rejects(client.sellPositions(null), /500/)
    assert.equal(calls.length, 2)
    assert.ok(calls.every(call => call.path.endsWith('/trade/history')))
    assert.equal(calls[0].payload.endTime, calls[1].payload.endTime)
  })

  check('collects invalid sizes, failed acknowledgements and uncertain writes while continuing once per symbol', async ({ client, calls, state, errors }) => {
    const symbols = ['AAPL', 'MSFT', 'NVDA', 'VOO']
    const failure = new TypeError('transport disconnected')
    const declined = { status: 'F', reason: 'declined', extra: null }
    state.trades = page(symbols.map((symbol, i) => fill(i, { symbol, qty: i === 0 ? '0.0011' : '2' })))
    state.handler = call => {
      if (call.path.endsWith('/exchangeInfo')) return { symbols: symbols.map(symbol => ({ ...rules(), symbol })) }
      if (call.path.endsWith('/place')) {
        if (call.payload.symbol === 'MSFT') return declined
        if (call.payload.symbol === 'NVDA') throw failure
      }
    }
    const results = await client.sellPositions(null)
    assert.equal(results.length, 4)
    assert.equal(results[0].symbol, 'AAPL')
    assert.equal(results[0].quantity, '0.001')
    assert.ok(results[0].error instanceof RangeError)
    assert.match(results[0].error.message, /notional is outside symbol bounds/)
    assert.deepEqual(results[1], { symbol: 'MSFT', quantity: '2', ack: declined })
    assert.deepEqual(results[2], { symbol: 'NVDA', quantity: '2', error: failure })
    assert.equal(results[2].error, failure)
    assert.equal(errors[0], failure)
    assert.deepEqual(results[3], { symbol: 'VOO', quantity: '2', ack: state.placement })
    const orders = calls.filter(call => call.path.endsWith('/place'))
    assert.deepEqual(orders.map(call => call.payload.symbol), ['MSFT', 'NVDA', 'VOO'])
    assert.equal(failure.clientOrderId, orders[1].payload.clientOrderId)
    assert.match(failure.clientOrderId, /^[a-f0-9-]{36}$/)
    assert.ok(calls.every(call => ['history', 'exchangeInfo', 'quote', 'place'].includes(call.path.split('/').at(-1))))
  })

  check('buffers selected estimated exits before submission while preserving wallet and portfolio reports', async ({ client, calls, state }) => {
    state.rules = oktaRules()
    state.quote = { symbol: 'OKTA', bidPrice: '10', askPrice: '10.01' }
    state.trades = page([fill(0, { symbol: 'OKTA', qty: '27.44440023', price: '8' })])
    const wallet = await client.getEquityWallet()
    const portfolio = await client.getPortfolio()
    assert.deepEqual(wallet.OKTA, {
      amount: '27.44440023', ...opened(0), costBasisUsd: '219.55520184',
      unrealizedPnlUsd: '54.88880046', unrealizedPnlPercent: '25'
    })
    assert.equal(portfolio.positions.OKTA.amount, 27.44440023)
    assert.equal(portfolio.positions.OKTA.costBasisUsd, 219.55520184)
    const selection = Object.freeze([Object.freeze({ symbol: ' okta ' }), Object.freeze({ symbol: 'OKTA' }),
      Object.freeze({ symbol: 'MISSING' })])
    const options = Object.freeze({ bufferSteps: 10 })
    const start = calls.length
    assert.deepEqual(await client.sellPositions(selection, options), [
      { symbol: 'OKTA', quantity: '27.44440022', ack: state.placement }, { symbol: 'MISSING', skipped: 'NO_POSITION' }
    ])
    const requests = calls.slice(start)
    assert.deepEqual(requests.map(call => call.path.split('/').at(-1)), ['history', 'quote', 'exchangeInfo', 'quote', 'place'])
    assert.equal(requests.at(-1).payload.quantity, '27.44440022')
    for (const field of ['bufferSteps', 'stepSize', 'tradingSession']) assert.equal(requests.at(-1).payload[field], undefined)
    assert.deepEqual(await client.getEquityWallet(), wallet)
    assert.deepEqual(await client.getPortfolio(), portfolio)
  })

  check("omitted buffers round only and buffered sells use each client's cached steps", async ({ client, calls, state }) => {
    state.rules = oktaRules()
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    state.trades = page([fill(0, { symbol: 'OKTA', qty: '27.4444002309' })])
    for (const options of [undefined, {}, { bufferSteps: undefined }, { bufferSteps: 0 }]) {
      const [result] = await client.sellPositions(null, options)
      assert.equal(result.quantity, '27.44440023')
      assert.equal(calls.at(-1).payload.quantity, result.quantity)
    }
    state.trades = page([fill(0, { symbol: 'OKTA', qty: '27.44440023' })])
    for (const [stepSize, expected] of [['0.000000001', '27.44440022'], ['0.00000001', '27.44440013']]) {
      state.rules = oktaRules({ stepSize })
      client = nextClient(client)
      const [result] = await client.sellPositions(null, { bufferSteps: 10 })
      assert.equal(result.quantity, expected)
      assert.equal(calls.at(-1).payload.quantity, expected)
    }
    assert.equal(calls.filter(call => call.path.endsWith('/exchangeInfo')).length, 3)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 6)
  })

  check('validates buffer options before reads and rejects whole-share buffering per position', async ({ client, calls, state }) => {
    for (const options of [null, [], { extra: 10 }, ...[null, '10', -1, 0.5, NaN, Infinity,
      Number.MAX_SAFE_INTEGER + 1].map(bufferSteps => ({ bufferSteps }))]) {
      await assert.rejects(client.sellPositions(null, options), TypeError)
      await assert.rejects(client.sellPositions([], options), TypeError)
    }
    assert.equal(calls.length, 0)
    state.trades = page([fill(0, { qty: '3' }), fill(1, { symbol: 'OKTA', qty: '27.44440023' })])
    state.handler = call => call.path.endsWith('/exchangeInfo') ? { symbols: [rules(), oktaRules()] } : undefined
    const results = await client.sellPositions(null, { bufferSteps: 10 })
    assert.equal(results[0].quantity, '3')
    assert.match(results[0].error.message, /whole-share/)
    assert.equal(results[1].quantity, '27.44440022')
    assert.deepEqual(calls.filter(call => call.path.endsWith('/place')).map(call => call.payload.symbol), ['OKTA'])
  })

  check('checks adjusted MU minimums, SPCX maximums and notional bounds without raising quantities', async ({ client, calls, state }) => {
    for (const [row, quantity, bidPrice, expected, errorPattern] of [
      [muRules(), '0.005000009', '1000', '0.004999999', /quantity is outside symbol bounds/],
      [muRules(), '0.00500001', '1000', '0.005'],
      [spcxRules(), '500000.000000011', '1', '500000.000000001', /quantity is outside symbol bounds/],
      [spcxRules(), '500000.00000001', '1', '500000'],
      [oktaRules(), '0.050000009', '100', '0.049999999', /notional is outside symbol bounds/],
      [oktaRules(), '0.05000001', '100', '0.05'],
      [oktaRules(), '10000.00000001', '101', '10000', /notional is outside symbol bounds/]
    ]) {
      state.rules = row
      client = nextClient(client)
      state.quote = { bidPrice, askPrice: bidPrice }
      state.trades = page([fill(0, { symbol: row.symbol, qty: quantity })])
      const start = calls.length
      const [result] = await client.sellPositions(null, { bufferSteps: 10 })
      assert.equal(result.quantity, expected)
      const orders = calls.slice(start).filter(call => call.path.endsWith('/place'))
      if (errorPattern) {
        assert.match(result.error.message, errorPattern)
        assert.equal(orders.length, 0)
      } else {
        assert.deepEqual(result.ack, state.placement)
        assert.equal(orders.length, 1)
        assert.equal(orders[0].payload.quantity, expected)
      }
    }
  })

  check('rejects invalid current sell rules, disabled tradability and preparation underflow without submission', async ({ client, calls, state }) => {
    state.trades = page([fill(0, { symbol: 'OKTA', qty: '27.44440023' })])
    const invalid = [
      ...['OFFMARKET', 'NONE', 'UNKNOWN', 'BUY'].map(tradability => ({ tradability })),
      { stepSize: undefined }, { stepSize: '0' }, { maxQty: undefined }, { maxQty: '0' },
      { minNotional: undefined }, { maxNotional: undefined }, { minQty: null }, { minQty: 0 },
      { minQty: '-1' }, { minQty: '1000001' }
    ]
    for (const extra of invalid) {
      state.rules = oktaRules(extra)
      client = nextClient(client)
      const [result] = await client.sellPositions(null, { bufferSteps: 10 })
      assert.ok(result.error instanceof Error)
    }
    state.rules = oktaRules()
    client = nextClient(client)
    for (const quantity of ['0.00000001', '0.000000005', '0.0000000105']) {
      state.trades = page([fill(0, { symbol: 'OKTA', qty: quantity })])
      const [result] = await client.sellPositions(null, { bufferSteps: 10 })
      assert.match(result.error.message, /buffer must be less|greater than zero/)
    }
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('prepared quantities retain LIMIT fraction and session checks without adding MARKET restrictions', async ({ client, calls, state }) => {
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    const quantity = prepareSellQuantity({ quantity: '1.25000001', stepSize: '0.000000001', bufferSteps: 10 })
    for (const row of [nonfractionableRules(), regularOnlyRules()]) {
      state.rules = row
      client = nextClient(client)
      for (const tradingSession of ['RTH', 'EXTENDED', '24H']) {
        const options = { symbol: row.symbol, side: 'SELL', orderType: 'LIMIT', quantity, price: '10.00', tradingSession }
        if (row.fractionable && tradingSession === 'RTH') await client.placeOrder(options)
        else await assert.rejects(client.placeOrder(options), /fractionable/)
      }
      await client.placeOrder({ symbol: row.symbol, side: 'SELL', orderType: 'LIMIT', quantity: '3', price: '10.00', tradingSession: 'RTH' })
      state.trades = page([fill(0, { symbol: row.symbol, qty: '1.25000001' })])
      const [result] = await client.sellPositions(null, { bufferSteps: 10 })
      assert.equal(result.quantity, quantity)
      assert.deepEqual(result.ack, state.placement)
      assert.equal(calls.at(-1).payload.tradingSession, undefined)
    }
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 5)
  })

  check('explicit SELL intents are never resized and Binance balance rejection submits exactly once', async ({ client, calls, state, errors }) => {
    state.rules = oktaRules()
    state.quote = { bidPrice: '10', askPrice: '10.01' }
    const clientOrderId = randomUUID()
    await client.placeOrder({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', quantity: '27.444400230', clientOrderId })
    assert.equal(calls.at(-1).payload.quantity, '27.444400230')
    assert.equal(calls.at(-1).payload.clientOrderId, clientOrderId)
    const intent = Object.freeze({ symbol: 'OKTA', side: 'SELL', orderType: 'MARKET', clientOrderId: randomUUID(),
      quantity: prepareSellQuantity({ quantity: '27.44440023', stepSize: state.rules.stepSize, bufferSteps: 10 }) })
    await client.placeOrder(intent)
    assert.equal(calls.at(-1).payload.quantity, intent.quantity)
    assert.equal(calls.at(-1).payload.clientOrderId, intent.clientOrderId)
    state.trades = page([fill(0, { symbol: 'OKTA', qty: '27.44440023' })])
    state.handler = call => call.path.endsWith('/place')
      ? { httpStatus: 400, rawBody: '{"code":486405,"msg":"Insufficient balance. Please deposit and try again."}' } : undefined
    const start = calls.length
    const [result] = await client.sellPositions(null, { bufferSteps: 10 })
    assert.equal(result.quantity, '27.44440022')
    assert.match(result.error.message, /400.*486405.*Insufficient balance/)
    assert.equal(errors.at(-1), result.error)
    assert.equal(errors.length, 1)
    const orders = calls.slice(start).filter(call => call.path.endsWith('/place'))
    assert.equal(orders.length, 1)
    assert.equal(orders[0].payload.quantity, result.quantity)
    assert.equal(result.error.clientOrderId, orders[0].payload.clientOrderId)
    assert.ok(calls.slice(start).every(call => ['history', 'exchangeInfo', 'quote', 'place'].includes(call.path.split('/').at(-1))))
  })

  check('buffered exits preserve spread rejection and quote error logging without submission', async ({ client, calls, state, errors }) => {
    state.rules = oktaRules()
    state.trades = page([fill(0, { symbol: 'OKTA', qty: '27.44440023' })])
    for (const quote of [{ bidPrice: '10', askPrice: '11' }, { bidPrice: '10' }, { bidPrice: '0', askPrice: '10' }]) {
      state.quote = quote
      const [result] = await client.sellPositions(null, { bufferSteps: 10 })
      assert.equal(result.quantity, '27.44440022')
      assert.match(result.error.message, /maxSpreadPercent|askPrice|bidPrice/)
      assert.equal(result.error.clientOrderId, undefined)
      assert.equal(errors.at(-1), result.error)
    }
    assert.equal(errors.length, 3)
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
  })

  check('history fetches one requested page with filters and no placement defaults', async ({ client, calls, state }) => {
    state.trades = { total: 50, page: 2, size: 20, rows: [fill(1), fill(2, { qty: '1.234500' })], extra: null }
    assert.deepEqual(await client.getTradeHistory({ startTime: 0, endTime: 9, current: 2, symbol: ' aapl ', orderId: 'order' }), state.trades)
    const payload = calls.at(-1).payload
    assert.equal(payload.symbol, 'AAPL')
    assert.equal(payload.current, '2')
    assert.equal(payload.size, '20')
    assert.equal(payload.side, undefined)
    assert.equal(payload.page, undefined)
    assert.equal(calls.length, 1)
    await client.getOrderHistory({ startTime: 0, endTime: 9, orderStatus: 'FILLED,CANCELED', orderType: 'LIMIT' })
    assert.equal(calls.at(-1).payload.side, undefined)
    for (const options of [{}, { startTime: 2, endTime: 1 }, { startTime: -1, endTime: 1 },
      { startTime: 0, endTime: Infinity }, { startTime: 0, endTime: 1, size: 101 },
      { startTime: 0, endTime: 1, current: 0 }, { startTime: 0.1, endTime: 1 }]) {
      await assert.rejects(client.getOrderHistory(options))
      await assert.rejects(client.getTradeHistory(options))
    }
    await assert.rejects(client.getOrderHistory({ startTime: 0, endTime: 1, orderStatus: 'OPEN' }))
    await assert.rejects(client.getOrder({}))
    await assert.rejects(client.getOrder({ orderId: ' ' }))
    await assert.rejects(client.getOpenOrders({ symbol: 'AAPL' }))
    await assert.rejects(client.cancelAllOrders({ symbol: 'AAPL' }))
    await assert.rejects(client.cancelOrder({ clientOrderId: 'x' }))
  })

  check('signs only TRADE/USER_DATA, always sends API key and preserves recvWindow', async ({ client, calls }) => {
    await client.getQuote('AAPL')
    await client.getSymbolInfo('AAPL')
    await client.apiClient('listenKey', {})
    await client.getOpenOrders({ recvWindow: 60000 })
    await client.cancelAllOrders()
    for (const call of calls) assert.equal(call.headers['X-MBX-APIKEY'], 'dummy-key')
    for (const call of calls.slice(0, 2)) {
      for (const field of ['timestamp', 'recvWindow', 'signature']) assert.equal(call.payload[field], undefined)
    }
    assert.ok(Number.isSafeInteger(Number(calls[2].payload.timestamp)))
    assert.equal(calls[2].payload.recvWindow, '5000')
    assert.equal(calls[2].payload.signature, undefined)
    assert.equal(calls[3].payload.recvWindow, '60000')
    assert.equal(calls[4].payload.recvWindow, '5000')
    for (const call of calls.slice(3)) {
      const { signature, ...params } = call.payload
      assert.ok(Number.isSafeInteger(Number(params.timestamp)))
      const encoded = Object.entries(params).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&')
      assert.equal(signature, createHmac('sha256', 'dummy-secret').update(encoded).digest('hex'))
    }
    const before = Date.now()
    await client.apiClient('listenKey', { timestamp: 1, recvWindow: 60000 })
    const stream = calls.at(-1)
    assert.ok(Number(stream.payload.timestamp) >= before && Number(stream.payload.timestamp) <= Date.now())
    assert.equal(stream.payload.recvWindow, '60000')
    assert.equal(stream.payload.signature, undefined)
    for (const recvWindow of [0, 60001, 1.5, '5000', null, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(client.getOpenOrders({ recvWindow }), /recvWindow/)
      await assert.rejects(client.apiClient('listenKey', { recvWindow }), /recvWindow/)
    }
    const count = calls.length
    await assert.rejects(client.apiClient('openOrders', { recvWindow: -1 }))
    assert.equal(calls.length, count)
  })

  test(`${runtime}: bounds valuation requests, retains symbol order and reads funding last`, async t => {
    const { client, calls, state } = harness(t, Client)
    assert.equal(client.quoteConcurrency, 2)
    for (const value of [0, -1, null, 1.2, 5, '2', NaN, Infinity]) {
      assert.throws(() => new Client({ quoteConcurrency: value }), /quoteConcurrency/)
    }
    const symbols = ['XYZ', 'ABC', 'AAPL', 'MSFT', 'NVDA']
    state.trades = page(symbols.map((symbol, index) => fill(index, { symbol, qty: '1' })))
    state.handler = call => {
      if (call.path.endsWith('/quote')) {
        assert.equal(call.method, 'GET')
        assert.equal(call.headers['X-MBX-APIKEY'], 'dummy-key')
        assert.deepEqual(Object.keys(call.payload), ['symbol'])
        return { symbol: call.payload.symbol, bidPrice: String(symbols.indexOf(call.payload.symbol) + 1) }
      }
    }
    const groups = []
    if (Client === NodeClient) {
      const getQuote = client.getQuote.bind(client)
      let active = 0
      client.getQuote = async symbol => {
        if (!active++) groups.push([])
        groups.at(-1).push(symbol)
        const result = await getQuote(symbol)
        // Complete the first request of each pair last.
        if (symbols.indexOf(symbol) % 2 === 0) await new Promise(setImmediate)
        active--
        return result
      }
    } else {
      const { fetchAll } = UrlFetchApp
      UrlFetchApp.fetchAll = requests => {
        groups.push(requests.map(({ url }) => new URL(url).searchParams.get('symbol')))
        return fetchAll(requests)
      }
    }
    const { positions, totals } = await client.getPortfolio()
    assert.deepEqual(groups, [symbols.slice(0, 2), symbols.slice(2, 4), ...(Client === NodeClient ? [['NVDA']] : [])])
    assert.deepEqual(Object.keys(positions), symbols)
    assert.deepEqual(Object.values(positions).map(row => row.quote), [1, 2, 3, 4, 5])
    assert.equal(totals.positionsUsd, 15)
    assert.deepEqual(calls.map(call => call.path.split('/').at(-1)),
      ['history', 'quote', 'quote', 'quote', 'quote', 'quote', 'get-funding-asset'])
  })

  for (const method of ['getQuote', 'apiClient']) {
    check(`uses the custom ${method} for full valuation groups and the final singleton`, async ({ client, calls, state }) => {
      const symbols = ['AAPL', 'MSFT', 'NVDA']
      state.trades = page(symbols.map((symbol, i) => fill(i, { symbol, qty: '1' })))
      const requested = []
      const customQuote = symbol => {
        requested.push(symbol)
        return { symbol, bidPrice: '22', askPrice: '22.01' }
      }
      if (method === 'getQuote') client.getQuote = customQuote
      else {
        const send = client.apiClient.bind(client)
        client.apiClient = (key, payload) => key === 'quote' ? customQuote(payload.symbol) : send(key, payload)
      }
      const portfolio = await client.getPortfolio()
      assert.deepEqual(Object.values(portfolio.positions).map(row => row.quote), [22, 22, 22])
      const wallet = await client.getEquityWallet()
      assert.deepEqual(Object.values(wallet).map(row => row.unrealizedPnlUsd), ['19', '19', '19'])
      assert.deepEqual(requested, [...symbols, ...symbols])
      assert.deepEqual(calls.map(call => call.path.split('/').at(-1)), ['history', 'get-funding-asset', 'history'])
    })
  }

  check('custom quote failures drain the group before rejecting and never fall back to native quotes', async ({ client, calls, state }) => {
    state.trades = page(['AAPL', 'MSFT', 'NVDA'].map((symbol, i) => fill(i, { symbol })))
    const requested = []
    const failure = new Error('first quote unavailable')
    let drained = false
    client.getQuote = symbol => {
      requested.push(symbol)
      if (symbol === 'MSFT') throw new Error('second quote unavailable')
      return new Promise((resolve, reject) => setImmediate(() => {
        drained = true
        reject(failure)
      }))
    }
    await assert.rejects(client.getPortfolio(), error => error === failure)
    assert.equal(drained, true)
    assert.deepEqual(requested, ['AAPL', 'MSFT'])
    assert.deepEqual(calls.map(call => call.path.split('/').at(-1)), ['history'])
  })

  check('a throttled batch stops all later quotes, funding reads and placements', async ({ client, calls, errors, state }) => {
    state.trades = page(['AAPL', 'MSFT', 'NVDA'].map((symbol, index) => fill(index, { symbol })))
    state.handler = call => call.payload.symbol === 'MSFT' ? { httpStatus: 429, rawBody: 'slow down' } : undefined
    for (const run of [() => client.getPortfolio(), () => client.sellPositions(null)]) {
      calls.length = 0
      await assert.rejects(run(), error => error === errors.at(-1) && /429/.test(error.message))
      assert.deepEqual(calls.map(call => call.payload.symbol), [undefined, 'AAPL', 'MSFT'])
    }
    assert.equal(errors.length, 2)
  })

  test(`${runtime}: concurrency one and four respect the configured valuation batch size`, async t => {
    const { state, calls } = harness(t, Client)
    state.trades = page(['AAPL', 'MSFT', 'NVDA', 'OKTA'].map((symbol, i) => fill(i, { symbol })))
    for (const quoteConcurrency of [1, 4]) {
      const client = new Client({ API_KEY: 'dummy', API_SECRET: 'offline', quoteConcurrency })
      const { fetchAll } = UrlFetchApp
      let peak = 0, pending = 0
      UrlFetchApp.fetchAll = requests => {
        peak = Math.max(peak, requests.length)
        return fetchAll(requests)
      }
      const getQuote = client.getQuote.bind(client)
      client.getQuote = async symbol => {
        peak = Math.max(peak, ++pending)
        const result = await getQuote(symbol)
        pending--
        return result
      }
      calls.length = 0
      const wallet = await client.getEquityWallet()
      assert.equal(peak, quoteConcurrency)
      assert.equal(Object.keys(wallet).length, 4)
      assert.equal(calls.length, 5)
      UrlFetchApp.fetchAll = fetchAll
    }
  })

  check('a failed batch reports the first symbol error and never returns partial valuations', async ({ client, state, calls }) => {
    state.trades = page(['AAPL', 'MSFT', 'NVDA'].map((symbol, i) => fill(i, { symbol })))
    state.handler = call => call.path.endsWith('/quote')
      ? { httpStatus: 503, rawBody: call.payload.symbol } : undefined
    if (Client === NodeClient) {
      const fetch = globalThis.fetch
      globalThis.fetch = async (url, options) => {
        const response = await fetch(url, options)
        if (url.includes('symbol=AAPL')) await new Promise(setImmediate)
        return response
      }
    }
    await assert.rejects(client.getPortfolio(), /503.*AAPL/)
    assert.equal(calls.length, 3)
    if (Client === GasClient) {
      UrlFetchApp.fetchAll = () => []
      await assert.rejects(client.getPortfolio(), /Incomplete valuation quote batch/)
    }
  })

  check('partial fills preserve exact execution and fee strings, independent of acknowledgements', async ({ client, calls, state }) => {
    const detail = { orderId: 'order-1', status: 'PARTIALLY_FILLED', filledQty: '0.0000000000000001',
      fee: '0.000000000000000003', trades: [{ qty: '0.0000000000000001', price: '3.0000000000000001' }] }
    state.handler = call => call.path.endsWith('/detail') ? detail : undefined
    const ack = await client.placeOrder(direct())
    assert.equal(ack.status, 'S')
    assert.equal(ack.filledQty, undefined)
    assert.deepEqual(await client.getOrder({ orderId: ack.orderId }), detail)
    assert.deepEqual(calls.map(call => call.path.split('/').at(-1)), ['exchangeInfo', 'quote', 'place', 'detail'])
  })

  check('history-only wallets skip quotes while keeping complete fill validation and exact costs', async ({ client, calls, state }) => {
    for (const includeQuotes of [null, 'false', 0, 1]) {
      await assert.rejects(client.getEquityWallet({ includeQuotes }), /includeQuotes/)
    }
    await assert.rejects(client.getPortfolio({ includeQuotes: false }), /includeQuotes/)
    assert.equal(calls.length, 0)
    state.trades = page([fill(0, { qty: '0.000000000000000001' })])
    const options = { endTime: 12, includeQuotes: false }
    const wallet = await client.getEquityWallet(options)
    assert.deepEqual(wallet.AAPL, { amount: '0.000000000000000001', ...opened(0),
      costBasisUsd: '0.000000000000000003', unrealizedPnlUsd: null, unrealizedPnlPercent: null })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].payload.endTime, '12')
    assert.equal(calls[0].payload.includeQuotes, undefined)
    const first = fill(1)
    state.trades = page([first, { ...first, price: '7' }])
    await assert.rejects(client.getEquityWallet(options), /Conflicting/)
    state.trades = page([first, Object.fromEntries(Object.entries(first).reverse())])
    await assert.rejects(client.getEquityWallet(options), /distinct execution count/)
    assert.ok(calls.every(call => call.path.endsWith('/trade/history')))
  })

  check('fresh snapshots and orders never reuse another valuation or funding balance', async ({ client, state, calls }) => {
    state.trades = page([fill(0), fill(1, { symbol: 'MSFT' })])
    for (const price of ['3', '4']) {
      state.quote = { bidPrice: price, askPrice: price }
      state.funding = [{ asset: 'USDC', free: price, locked: '1', freeze: '0', withdrawing: '0' }]
      const portfolio = await client.getPortfolio()
      assert.equal(portfolio.positions.AAPL.quote, Number(price))
      assert.equal(portfolio.cash.USDC.free, Number(price))
      assert.equal(portfolio.cash.USDC.amount, Number(price) + 1)
    }
    state.quote = { bidPrice: '99', askPrice: '101.000000000000000001' }
    await assert.rejects(client.placeOrder(direct()), /maxSpreadPercent/)
    assert.equal(calls.filter(c => c.path.endsWith('/quote')).length, 5)
    assert.equal(calls.filter(c => c.path.endsWith('/get-funding-asset')).length, 2)
    assert.equal(calls.filter(c => c.path.endsWith('/place')).length, 0)
  })

  check('price precision survives spread checks, market sizing, PnL and final portfolio rounding', async ({ client, calls, state }) => {
    state.quote = { bidPrice: '10.000000000000000001', askPrice: '10.000000000000000002' }
    await client.createMarketOrder({ symbol: 'AAPL', side: 'SELL', amountInUSD: 10 })
    assert.equal(calls.at(-1).payload.quantity, '0.999')
    state.trades = page([fill(0, { qty: '1', price: '10' })])
    assert.equal((await client.getEquityWallet()).AAPL.unrealizedPnlUsd, '0.000000000000000001')
    assert.equal((await client.getPortfolio()).positions.AAPL.unrealizedPnlUsd, 1e-18)
    state.quote = { bidPrice: '1.0000000000000001' }
    state.funding = [{ asset: 'USDC', free: '1.00000000000000009', locked: '0.00000000000000001',
      freeze: '0', withdrawing: '0' }]
    state.trades = page([fill(0, { qty: '1.0000000000000001', price: '1' })])
    const report = await client.getPortfolio()
    assert.equal(report.positions.AAPL.usd, 1.0000000000000002)
    assert.equal(report.positions.AAPL.amountExact, '1.0000000000000001')
    assert.equal(report.totals.totalUsd, 2.0000000000000004)
  })

  check('wallet scans complete fixed sequential pages and tolerates sell-first traversal', async ({ client, calls, state }) => {
    const rows = Array.from({ length: 100 }, (_, i) => fill(i))
    rows[0] = fill(0, { side: 'SELL', qty: '2', executionAt: 100 })
    rows[1] = fill(1, { qty: '3' })
    state.handler = call => call.path.endsWith('/trade/history')
      ? page(call.payload.current === '1' ? rows : [fill(100, { qty: '0.02', executionAt: 0 })], Number(call.payload.current), 101)
      : undefined
    assert.deepEqual(await client.getEquityWallet({ startTime: 0, endTime: 100, recvWindow: 10000 }), {
      AAPL: { amount: '2', ...opened(0), costBasisUsd: '6', unrealizedPnlUsd: '0', unrealizedPnlPercent: '0' }
    })
    const history = calls.filter(call => call.path.endsWith('/trade/history'))
    assert.deepEqual(history.map(call => call.payload.current), ['1', '2'])
    assert.ok(history.every(call => call.payload.endTime === '100' && call.payload.recvWindow === '10000' && call.payload.size === '100'))
    assert.ok(history.every(call => call.payload.side === undefined && call.payload.symbol === undefined))
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 1)
  })

  check('duplicate fills cannot hide incomplete history from wallet, portfolio or sellPositions', async ({ client, calls, state }) => {
    const rows = Array.from({ length: 100 }, (_, i) => fill(i, { qty: '1' }))
    const overlappingPage = [rows[99], fill(100, { qty: '1' })]
    for (const paginated of [false, true]) {
      state.handler = call => call.path.endsWith('/trade/history')
        ? paginated
          ? page(call.payload.current === '1' ? rows : overlappingPage, Number(call.payload.current), 102)
          : page([rows[0], rows[0]])
        : undefined
      for (const [method, input] of [['getEquityWallet'], ['getPortfolio'], ['sellPositions', null]]) {
        const before = calls.length
        await assert.rejects(client[method](input), /distinct execution count/)
        const requests = calls.slice(before)
        assert.equal(requests.length, paginated ? 2 : 1)
        assert.ok(requests.every(call => call.path.endsWith('/trade/history')))
      }
    }
  })

  check('wallet rejects incomplete, repeated, conflicting or malformed histories', async ({ client, state }) => {
    const rows = Array.from({ length: 100 }, (_, i) => fill(i))
    for (const second of [
      page([], 2, 101), page([fill(100)], 1, 101), page([fill(100)], 2, 102),
      page([rows[0]], 2, 101), page([fill(0, { qty: '9' })], 2, 101),
      { ...page([fill(100)], 2, 101), size: 20 }
    ]) {
      state.handler = call => call.path.endsWith('/trade/history')
        ? call.payload.current === '1' ? page(rows, 1, 101) : second : undefined
      await assert.rejects(client.getEquityWallet())
    }
    state.handler = undefined
    for (const row of [fill(0, { executionId: '' }), fill(0, { side: 'BAD' }), fill(0, { qty: 1 }),
      fill(0, { qty: '0' }), fill(0, { symbol: '' }), fill(0, { quote: 'USDT' }),
      ...[undefined, null, 3, '0', '-1', 'bad'].map(price => fill(0, { price })),
      ...[undefined, null, -1, 0.5, '1', Number.MAX_SAFE_INTEGER + 1].map(executionAt => fill(0, { executionAt }))]) {
      state.trades = page([row])
      await assert.rejects(client.getEquityWallet())
    }
    state.trades = page([fill(0, { side: 'SELL', qty: '1' })])
    await assert.rejects(client.getEquityWallet(), /selected trade window cannot establish a nonnegative holding estimate/)
    state.trades = page([fill(0), fill(1, { side: 'SELL' })])
    assert.deepEqual(await client.getEquityWallet(), {})
    state.handler = call => call.path.endsWith('/trade/history')
      ? call.payload.current === '1' ? page(rows, 1, 101) : { httpStatus: 429, rawBody: 'rate limit' } : undefined
    await assert.rejects(client.getEquityWallet(), /429/)
  })

  check('custom exchange getters are validated before indexing or caching', async ({ client }) => {
    let reads = 0
    client.apiClient = async () => ({ symbols: [{ get symbol() { return ++reads === 2 ? ' ' : 'AAPL' } }] })
    await assert.rejects(client.getSymbolInfo('AAPL'), { name: 'TypeError', message: 'Invalid exchangeInfo symbol row' })
    assert.equal(reads, 2)
    assert.equal(client.exchangeInfo, null)
  })

  check('custom funding getters are validated before filtering USDC records', async ({ client }) => {
    let reads = 0
    client.apiClient = async () => [{ get asset() { return ++reads === 2 ? '' : 'USDC' } }]
    await assert.rejects(client.getFundingWallet(), { name: 'TypeError', message: 'Malformed Funding Wallet response' })
    assert.equal(reads, 2)
  })

  for (const [field, first, second, message] of [
    ['total', 1, -1, 'Invalid trade history pagination metadata'],
    ['executionId', 'id', ' ', 'Malformed trade history row'],
    ['quote', 'USDC', 'EUR', 'Malformed trade history row'],
    ['executionAt', 1, -1, 'trade.executionAt must be a nonnegative safe integer']
  ]) {
    check(`custom history getters check ${field} again before using the fill`, async ({ client }) => {
      const row = fill(1)
      const history = page([row])
      let reads = 0
      Object.defineProperty(field === 'total' ? history : row, field, {
        get: () => ++reads === 2 ? second : first
      })
      client.apiClient = async () => history
      await assert.rejects(client.getEquityWallet({ includeQuotes: false }), { name: 'TypeError', message })
      assert.equal(reads, 2)
    })
  }

  check('custom history getters stop at the first invalid field and propagate getter errors unchanged', async ({ client }) => {
    const failure = new Error('side getter failed')
    const row = { ...fill(1), executionId: ' ', get side() { throw failure } }
    client.apiClient = async () => page([row])
    await assert.rejects(client.getEquityWallet(), { name: 'TypeError', message: 'Malformed trade history row' })
    row.executionId = 'id'
    await assert.rejects(client.getEquityWallet(), error => error === failure)
  })

  check('custom history getters read an omitted quote once and ignore extra fields', async ({ client }) => {
    let reads = 0
    const row = {
      ...fill(1),
      get quote() { reads++; return undefined },
      get extra() { throw new Error('unexpected extra field access') }
    }
    client.apiClient = async () => page([row])
    assert.equal((await client.getEquityWallet({ includeQuotes: false })).AAPL.amount, '0.01')
    assert.equal(reads, 1)
  })

  check('invalid funding windows fail before dispatch or logging, even with a custom adapter', async ({ client, calls, errors }) => {
    for (const recvWindow of [0, -1, 60001, 1.5, '5000', null, NaN, Infinity]) {
      await assert.rejects(client.getFundingWallet({ recvWindow }), /fundingWallet.recvWindow/)
    }
    assert.deepEqual(calls, [])
    assert.deepEqual(errors, [])
    const dispatched = []
    client.apiClient = async (key, payload) => {
      dispatched.push([key, payload.recvWindow])
      return []
    }
    await assert.rejects(client.getFundingWallet({ recvWindow: 0 }), /fundingWallet.recvWindow/)
    for (const recvWindow of [1, 60000]) await client.getFundingWallet({ recvWindow })
    assert.deepEqual(dispatched, [['fundingWallet', 1], ['fundingWallet', 60000]])
    assert.deepEqual(errors, [])
  })

  check('funding transport failures still reach the logger once', async ({ client, calls, state, errors }) => {
    state.handler = () => ({ httpStatus: 503, rawBody: 'funding unavailable' })
    await assert.rejects(client.getFundingWallet(), error => error === errors[0] && /503/.test(error.message))
    assert.equal(errors.length, 1)
    assert.equal(calls.length, 1)
  })

  check('funding uses its POST route and exact free plus locked balance', async ({ client, calls, state }) => {
    state.funding = [{ asset: 'BTC', free: '1' }, { asset: 'USDC', free: '0.1', locked: '0.2', freeze: '9', withdrawing: '8' }]
    assert.deepEqual(await client.getFundingWallet({ recvWindow: 9999 }),
      { USDC: { free: 0.1, locked: 0.2, freeze: 9, withdrawing: 8, amount: 0.3 } })
    assert.equal(calls[0].path, '/sapi/v1/asset/get-funding-asset')
    assert.equal(calls[0].method, 'POST')
    assert.equal(calls[0].payload.asset, 'USDC')
    assert.equal(calls[0].payload.recvWindow, '9999')
    const portfolio = await client.getPortfolio()
    assert.equal(portfolio.cash.USDC.amount, 0.3)
    assert.equal(portfolio.totals.totalUsd, 0.3)
    assert.equal(portfolio.cash.USDC.weight, 1)
    state.funding = []
    assert.deepEqual(await client.getFundingWallet(), { USDC: { free: 0, locked: 0, freeze: 0, withdrawing: 0, amount: 0 } })
    for (const response of [{}, [null], [{ asset: 'USDC', free: '1' }],
      [{ asset: 'USDC', free: '-1', locked: '0', freeze: '0', withdrawing: '0' }],
      [{ asset: 'USDC', free: '1', locked: 0, freeze: '0', withdrawing: '0' }],
      [{ asset: 'USDC' }, { asset: 'USDC' }]]) {
      state.funding = response
      await assert.rejects(client.getFundingWallet())
    }
  })

  check('funding rejects values outside the numeric range and portfolio validates its cash input', async ({ client, state }) => {
    const huge = '1' + '0'.repeat(308)
    const tiny = '0.' + '0'.repeat(400) + '1'
    for (const [free, locked, freeze] of [[huge, huge, '0'], ['0', '0', huge + '0'], ['0', '0', tiny]]) {
      state.funding = [{ asset: 'USDC', free, locked, freeze, withdrawing: '0' }]
      await assert.rejects(client.getFundingWallet(), /representable numeric range/)
      await assert.rejects(client.getPortfolio(), /representable numeric range/)
    }
    for (const free of [1, null, '-1', 'NaN', 'Infinity', '1e-9', undefined]) {
      state.funding = [{ asset: 'USDC', free, locked: '0', freeze: '0', withdrawing: '0' }]
      await assert.rejects(client.getPortfolio(), /funding.free/)
    }
  })

  check('replays weighted average costs across partial sells and resets closed positions', async ({ client, calls, state }) => {
    state.trades = page([
      fill(0, { qty: '2', price: '100' }),
      fill(1, { qty: '2', price: '200' }),
      fill(2, { side: 'SELL', qty: '1', price: '500' }),
      fill(3, { qty: '1', price: '150' }),
      fill(4, { side: 'SELL', qty: '1', price: '5' }),
      fill(5, { symbol: 'MSFT', qty: '1', price: '10' }),
      fill(6, { symbol: 'MSFT', side: 'SELL', qty: '1', price: '12' }),
      fill(7, { symbol: 'NVDA', qty: '1', price: '100' }),
      fill(8, { symbol: 'NVDA', side: 'SELL', qty: '1', price: '400' }),
      fill(9, { symbol: 'NVDA', qty: '3', price: '250' })
    ].reverse())
    state.handler = call => call.path.endsWith('/quote')
      ? { symbol: call.payload.symbol, bidPrice: call.payload.symbol === 'NVDA' ? '300' : '200' } : undefined
    const wallet = await client.getEquityWallet()
    assert.deepEqual(wallet, {
      AAPL: { amount: '3', ...opened(0), costBasisUsd: '450', unrealizedPnlUsd: '150', unrealizedPnlPercent: '33.333333333333333333333333' },
      NVDA: { amount: '3', ...opened(9), costBasisUsd: '750', unrealizedPnlUsd: '150', unrealizedPnlPercent: '20' }
    })
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 2)
    calls.length = 0
    state.funding = [{ asset: 'USDC', free: '10000', locked: '0', freeze: '0', withdrawing: '0' }]
    const portfolio = await client.getPortfolio()
    assert.deepEqual(portfolio.totals, {
      totalUsd: 11500, positionsUsd: 1500, cashUsd: 10000, unrealizedPnlUsd: 300, unrealizedPnlPercent: 25
    })
    assert.equal(portfolio.positions.AAPL.costBasisUsd, 450)
    assert.equal(portfolio.positions.AAPL.unrealizedPnlPercent, 33.333333333333336)
    assert.equal(portfolio.positions.NVDA.unrealizedPnlUsd, 150)
    assert.equal(portfolio.positions.MSFT, undefined)
    assert.equal(calls.filter(call => call.path.endsWith('/trade/history')).length, 1)
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 2)
  })

  check('reports opening times and complete elapsed days for reopened positions', async ({ client, state }) => {
    const originalNow = Date.now
    const now = 2000000000
    const day = 86400000
    Date.now = () => now
    try {
      state.trades = page([
        fill(0, { qty: '2', executionAt: now - 10 * day }),
        fill(1, { side: 'SELL', qty: '2', executionAt: now - 9 * day }),
        fill(2, { qty: '3', executionAt: now - 2 * day }),
        fill(3, { side: 'SELL', qty: '1', executionAt: now - day }),
        fill(4, { symbol: 'MSFT', qty: '1', executionAt: now - day + 1 }),
        fill(5, { symbol: 'NVDA', qty: '1', executionAt: now + 1 })
      ].reverse())
      const wallet = await client.getEquityWallet({ endTime: now + 100 })
      const portfolio = await client.getPortfolio({ endTime: now + 100 })
      for (const positions of [wallet, portfolio.positions]) {
        assert.equal(positions.AAPL.positionOpenedAt, now - 2 * day)
        assert.equal(positions.AAPL.positionOpenedDaysAgo, 2)
        assert.equal(positions.MSFT.positionOpenedDaysAgo, 0)
        assert.equal(positions.NVDA.positionOpenedAt, now + 1)
        assert.equal(positions.NVDA.positionOpenedDaysAgo, null)
      }
    } finally {
      Date.now = originalNow
    }
  })

  check('reports signed decimal losses and combines gains with losses before computing global PnL', async ({ client, state }) => {
    state.trades = page([
      fill(0, { qty: '0.3', price: '0.1' }),
      fill(1, { symbol: 'MSFT', qty: '0.3', price: '0.1' })
    ])
    state.handler = call => call.path.endsWith('/quote')
      ? { bidPrice: call.payload.symbol === 'AAPL' ? '0.08' : '0.12' } : undefined
    assert.deepEqual(await client.getEquityWallet(), {
      AAPL: { amount: '0.3', ...opened(0), costBasisUsd: '0.03', unrealizedPnlUsd: '-0.006', unrealizedPnlPercent: '-20' },
      MSFT: { amount: '0.3', ...opened(1), costBasisUsd: '0.03', unrealizedPnlUsd: '0.006', unrealizedPnlPercent: '20' }
    })
    const portfolio = await client.getPortfolio()
    assert.equal(portfolio.positions.AAPL.unrealizedPnlUsd, -0.006)
    assert.equal(portfolio.positions.AAPL.unrealizedPnlPercent, -20)
    assert.equal(portfolio.totals.unrealizedPnlUsd, 0)
    assert.equal(portfolio.totals.unrealizedPnlPercent, 0)
    state.handler = undefined
    state.quote = { bidPrice: '0.08' }
    assert.deepEqual((await client.getPortfolio()).totals, {
      totalUsd: 0.048, positionsUsd: 0.048, cashUsd: 0, unrealizedPnlUsd: -0.012, unrealizedPnlPercent: -20
    })
  })

  check('preserves valuations but nulls unknown costs and global PnL for insufficient or ambiguous fill order', async ({ client, state }) => {
    for (const executionAt of [0, 1]) {
      state.trades = page([
        fill(0, { side: 'SELL', qty: '1', executionAt }),
        fill(1, { qty: '2' }),
        fill(2, { symbol: 'MSFT', qty: '1' })
      ])
      const wallet = await client.getEquityWallet()
      assert.deepEqual(wallet.AAPL, {
        amount: '1', ...opened(null), costBasisUsd: null, unrealizedPnlUsd: null, unrealizedPnlPercent: null
      })
      const portfolio = await client.getPortfolio()
      assert.deepEqual(portfolio.positions.AAPL, {
        amount: 1, amountExact: '1', quote: 3, usd: 3, weight: 0.5, ...opened(null),
        costBasisUsd: null, unrealizedPnlUsd: null, unrealizedPnlPercent: null
      })
      assert.deepEqual(portfolio.totals, {
        totalUsd: 6, positionsUsd: 6, cashUsd: 0, unrealizedPnlUsd: null, unrealizedPnlPercent: null
      })
      assert.equal(portfolio.positions.MSFT.unrealizedPnlUsd, 0)
    }
  })

  check('wallet retains known costs without bids and propagates quote failures', async ({ client, state }) => {
    state.trades = page([fill(0, { qty: '1' })])
    for (const quote of [null, {}, { bidPrice: '0' }, { bidPrice: '-1' }, { bidPrice: 'bad' },
      { symbol: 'MSFT', bidPrice: '3' }]) {
      state.quote = quote
      assert.deepEqual(await client.getEquityWallet(), {
        AAPL: { amount: '1', ...opened(0), costBasisUsd: '3', unrealizedPnlUsd: null, unrealizedPnlPercent: null }
      })
    }
    state.handler = call => call.path.endsWith('/quote') ? { httpStatus: 503, rawBody: 'unavailable' } : undefined
    await assert.rejects(client.getEquityWallet(), /503/)
  })

  check('portfolio computes exact values, four-place weights and all-cash/empty reports', async ({ client, state, calls }) => {
    state.trades = page([fill(0, { qty: '3', symbol: 'NVDA', price: '250' })])
    state.quote = { bidPrice: '300' }
    state.funding = [{ asset: 'USDC', free: '5900', locked: '5', freeze: '0', withdrawing: '0' }]
    assert.deepEqual(await client.getPortfolio({ startTime: 1, endTime: 5, recvWindow: 20000 }), {
      totals: { totalUsd: 6805, positionsUsd: 900, cashUsd: 5905, unrealizedPnlUsd: 150, unrealizedPnlPercent: 20 },
      cash: { USDC: { free: 5900, locked: 5, freeze: 0, withdrawing: 0, amount: 5905, quote: 1, usd: 5905, weight: 0.8677 } },
      positions: { NVDA: { amount: 3, amountExact: '3', quote: 300, usd: 900, weight: 0.1323, ...opened(0),
        costBasisUsd: 750, unrealizedPnlUsd: 150, unrealizedPnlPercent: 20 } }
    })
    assert.equal(calls.filter(call => call.path.endsWith('/quote')).length, 1)
    assert.equal(calls[0].payload.startTime, '1')
    assert.equal(calls.find(call => call.path.endsWith('/get-funding-asset')).payload.recvWindow, '20000')
    state.trades = page([])
    const cashOnly = await client.getPortfolio()
    assert.equal(cashOnly.cash.USDC.weight, 1)
    assert.deepEqual(cashOnly.positions, {})
    assert.equal(cashOnly.totals.unrealizedPnlUsd, 0)
    assert.equal(cashOnly.totals.unrealizedPnlPercent, null)
    state.funding = []
    assert.deepEqual(await client.getPortfolio(), {
      totals: { totalUsd: 0, positionsUsd: 0, cashUsd: 0, unrealizedPnlUsd: 0, unrealizedPnlPercent: null },
      cash: { USDC: { free: 0, locked: 0, freeze: 0, withdrawing: 0, amount: 0, quote: 1, usd: 0, weight: null } }, positions: {}
    })
    state.trades = page([fill(0, { qty: '1' })])
    state.quote = { bidPrice: '1' }
    state.funding = [{ asset: 'USDC', free: '19999', locked: '0', freeze: '0', withdrawing: '0' }]
    assert.equal((await client.getPortfolio()).positions.AAPL.weight, 0.0001)
  })

  check('missing successful bids null all weights; request failures propagate', async ({ client, state }) => {
    state.trades = page([fill(0, { qty: '1' }), fill(1, { symbol: 'MSFT', qty: '2' })])
    state.funding = [{ asset: 'USDC', free: '10', locked: '0', freeze: '0', withdrawing: '0' }]
    for (const quote of [null, {}, { bidPrice: '0' }, { bidPrice: '-1' }, { bidPrice: 'bad' }]) {
      state.handler = call => call.path.endsWith('/quote') && call.payload.symbol === 'AAPL' ? quote : undefined
      const report = await client.getPortfolio()
      assert.deepEqual(report.totals, { totalUsd: null, positionsUsd: null, cashUsd: 10,
        unrealizedPnlUsd: null, unrealizedPnlPercent: null })
      assert.deepEqual(report.positions.AAPL, { amount: 1, amountExact: '1', quote: null, usd: null, weight: null, ...opened(0),
        costBasisUsd: 3, unrealizedPnlUsd: null, unrealizedPnlPercent: null })
      assert.deepEqual(report.positions.MSFT, { amount: 2, amountExact: '2', quote: 3, usd: 6, weight: null, ...opened(1),
        costBasisUsd: 6, unrealizedPnlUsd: 0, unrealizedPnlPercent: 0 })
      assert.equal(report.cash.USDC.weight, null)
      await assert.rejects(client.createMarketOrder({ symbol: 'AAPL', amountInUSD: 10, side: 'SELL' }), /bidPrice/)
    }
    state.handler = call => call.path.endsWith('/quote') ? { httpStatus: 503, rawBody: 'unavailable' } : undefined
    await assert.rejects(client.getPortfolio(), /503/)
    state.handler = call => call.path.endsWith('/quote') ? { bidPrice: '1' + '0'.repeat(310) } : undefined
    assert.equal((await client.getPortfolio()).positions.AAPL.quote, null)
  })

  check('mismatched quote symbols block market SELLs and leave portfolio positions unpriced', async ({ client, state, calls }) => {
    state.trades = page([fill(0, { qty: '1' }), fill(1, { symbol: 'MSFT', qty: '2' })])
    state.funding = [{ asset: 'USDC', free: '10', locked: '0', freeze: '0', withdrawing: '0' }]
    for (const symbol of ['MSFT', '', null, 123]) {
      state.handler = call => call.path.endsWith('/quote') && call.payload.symbol === 'AAPL'
        ? { symbol, bidPrice: '10' } : undefined
      await assert.rejects(client.createMarketOrder({ symbol: 'AAPL', side: 'SELL', amountInUSD: 100 }), /symbol/)
      const report = await client.getPortfolio()
      assert.deepEqual(report.totals, { totalUsd: null, positionsUsd: null, cashUsd: 10,
        unrealizedPnlUsd: null, unrealizedPnlPercent: null })
      assert.deepEqual(report.positions.AAPL, { amount: 1, amountExact: '1', quote: null, usd: null, weight: null, ...opened(0),
        costBasisUsd: 3, unrealizedPnlUsd: null, unrealizedPnlPercent: null })
      assert.deepEqual(report.positions.MSFT, { amount: 2, amountExact: '2', quote: 3, usd: 6, weight: null, ...opened(1),
        costBasisUsd: 6, unrealizedPnlUsd: 0, unrealizedPnlPercent: 0 })
      assert.equal(report.cash.USDC.weight, null)
    }
    assert.equal(calls.filter(call => call.path.endsWith('/place')).length, 0)
    state.handler = call => call.path.endsWith('/quote') && call.payload.symbol === 'AAPL'
      ? { symbol: ' aapl ', bidPrice: '10', askPrice: '10.01' } : undefined
    assert.deepEqual((await client.getPortfolio()).totals, { totalUsd: 26, positionsUsd: 16, cashUsd: 10,
      unrealizedPnlUsd: 7, unrealizedPnlPercent: 77.77777777777777 })
    await client.createMarketOrder({ symbol: 'AAPL', side: 'SELL', amountInUSD: 100 })
    const orders = calls.filter(call => call.path.endsWith('/place'))
    assert.equal(orders.length, 1)
    assert.equal(orders[0].payload.symbol, 'AAPL')
    assert.equal(orders[0].payload.quantity, '10')
  })

  check('quotes preserve wire decimals, malformed fields, missing prices and empty responses', async ({ client, state }) => {
    state.quote = { symbol: 'AAPL', bidPrice: '123.40', askPrice: '123.45', bidSize: '2', extra: true }
    assert.deepEqual(await client.getQuote('AAPL'), state.quote)
    state.quote = { bidPrice: 'bad', askPrice: null }
    assert.deepEqual(await client.getQuote('AAPL'), state.quote)
    state.quote = { bidPrice: ' 3.00 ', askPrice: '1e2' }
    assert.deepEqual(await client.getQuote('AAPL'), state.quote)
    state.quote = { symbol: 'AAPL' }
    assert.deepEqual(await client.getQuote('AAPL'), { symbol: 'AAPL' })
    state.quote = null
    assert.equal(await client.getQuote('AAPL'), null)
    assert.deepEqual(await client.getSymbolInfo('AAPL'), rules())
    assert.equal(await client.getSymbolInfo('aapl'), undefined)
    state.handler = call => call.path.endsWith('/quote') ? { rawBody: '' } : undefined
    assert.equal(await client.getQuote('AAPL'), null)
  })
}

test('GAS keeps native batching for default clients alongside a custom subclass', async t => {
  const { client, state } = harness(t, GasClient, { quoteConcurrency: 4 })
  const symbols = ['AAPL', 'MSFT', 'NVDA', 'OKTA', 'MU']
  state.trades = page(symbols.map((symbol, i) => fill(i, { symbol, qty: '1' })))
  const groups = []
  const { fetchAll } = UrlFetchApp
  UrlFetchApp.fetchAll = requests => {
    groups.push(requests.map(({ url }) => new URL(url).searchParams.get('symbol')))
    return fetchAll(requests)
  }
  class CustomClient extends GasClient {
    getQuote(symbol) { return { symbol, bidPrice: '7' } }
  }
  const custom = new CustomClient({ API_KEY: 'dummy', API_SECRET: 'offline', quoteConcurrency: 4 })
  assert.equal((await custom.getPortfolio()).totals.positionsUsd, 35)
  assert.deepEqual(groups, [])
  assert.equal((await client.getPortfolio()).totals.positionsUsd, 15)
  assert.deepEqual(groups, [symbols.slice(0, 4)])
})

// JSON cannot carry undefined, so exercise that distinct input through the real getter and shared guards directly.
for (const [name, extra] of [['omitted', {}], ['explicitly undefined', { minQty: undefined }]]) {
  test(`shared rules preserve raw rows with ${name} minQty`, async () => {
    const row = Object.freeze(oktaRules(extra))
    const main = { apiClient: async (key, payload = {}) => {
      assert.equal(key, 'exchangeInfo')
      assert.deepEqual(payload, {})
      return { symbols: [row] }
    } }
    main.getExchangeInfo = () => getExchangeInfo(main)
    main.getSymbolInfo = symbol => getSymbolInfo(main, symbol)
    assert.equal(await main.getSymbolInfo('OKTA'), row)
    const parsed = await loadOrderRules(main, 'OKTA')
    assert.notEqual(parsed, row)
    assert.equal(parsed.minQty, undefined)
    assert.equal(Object.hasOwn(parsed, 'minQty'), Object.hasOwn(extra, 'minQty'))
    for (const [, params] of oktaOrders.filter(([method]) => method === 'placeOrder')) {
      assert.doesNotThrow(() => validateOrderRules(params, parsed))
    }
    assert.deepEqual(row, oktaRules(extra))
    assert.equal(Object.hasOwn(row, 'minQty'), Object.hasOwn(extra, 'minQty'))
  })
}

test('decimal sizing retains tiny and scientific numeric inputs without binary division', () => {
  assert.equal(new Decimal(1e-7).toString(), '0.0000001')
  assert.equal(new Decimal(1e21).toString(), '1000000000000000000000')
  assert.equal(new Decimal(0.3).divToInt(new Decimal(0.1).times('0.1')).times('0.1').toString(), '3')
})

test('decimal report division rounds half up and preserves tiny nonzero cost bases', () => {
  assert.equal(new Decimal('2').div('3').toString(), '0.666666666666666666666667')
  assert.equal(new Decimal('1').div('6').toString(), '0.166666666666666666666667')
  assert.equal(new Decimal('0.03').div('0.3').toString(), '0.1')
  assert.equal(new Decimal('1000000000000000000000000000000.25').div('2').toString(), '500000000000000000000000000000.125')
  assert.equal(new Decimal('0.000000000000000000000000000001').div('2').toString(), '0.0000000000000000000000000000005')
  assert.throws(() => new Decimal('1').div('0'), /zero/)
})
