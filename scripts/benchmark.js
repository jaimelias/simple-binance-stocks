import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import BinanceStocks from '../src/BinanceStocksNode.js'

const symbols = ['AAA', 'BBB', 'CCC', 'DDD']
const rows = symbols.map((symbol, index) => ({
  symbol, executionId: String(index), executionAt: index, side: 'BUY', price: '9.50', qty: '1.5'
}))
const funding = [{ asset: 'USDC', free: '98.25', locked: '1.75', freeze: '0', withdrawing: '0' }]
const latencyMs = 10
const originalFetch = globalThis.fetch

/** Simulate the same transport latency for every independent read, without using any live endpoints. */
const measure = async (method, options) => {
  const client = new BinanceStocks({ API_KEY: 'offline', API_SECRET: 'offline', baseUrl: 'https://mock.invalid' })
  let requests = 0, waits = 0, active = 0, peak = 0
  globalThis.fetch = async input => {
    const url = new URL(input)
    requests++
    if (!active++) waits++
    peak = Math.max(peak, active)
    await delay(latencyMs)
    active--
    switch (url.pathname) {
      case '/sapi/v1/equity/trade/history': return Response.json({ page: 1, size: 100, total: rows.length, rows })
      case '/sapi/v1/equity/market/quote':
        return Response.json({ symbol: url.searchParams.get('symbol'), bidPrice: '10.00', askPrice: '10.01' })
      case '/sapi/v1/asset/get-funding-asset': return Response.json(funding)
      default: throw new Error('Unexpected request in offline benchmark')
    }
  }
  const start = performance.now()
  const result = await client[method](options)
  return { requests, waits, peak, ms: performance.now() - start, result }
}

try {
  for (const [method, options] of [
    ['getPortfolio'], ['getEquityWallet'], ['getEquityWallet', { includeQuotes: false }]
  ]) {
    const samples = []
    for (let run = 0; run < 5; run++) samples.push(await measure(method, options))
    const { requests, waits, peak, result } = samples[0]
    const median = samples.map(row => row.ms).sort((a, b) => a - b)[2]
    console.log({ method, options, latencyMs, requests, waits, peak, medianMs: median.toFixed(1),
      positions: Object.keys(result.positions ?? result).length, totalUsd: result.totals?.totalUsd })
  }
} finally {
  globalThis.fetch = originalFetch
}
