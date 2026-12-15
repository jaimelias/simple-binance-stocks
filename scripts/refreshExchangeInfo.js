import assert from 'node:assert/strict'
import { loadEnvFile } from 'node:process'
import BinanceStocks from '../src/BinanceStocksNode.js'
import { saveFile } from './fs.js'

/** Explicit, GET-only diagnostic. Never print credentials, transport errors or the proxy URL. */
const refreshExchangeInfo = async () => {
  loadEnvFile('.env')

  const { BINANCE_API_KEY, BINANCE_API_SECRET, BINANCE_PROXY } = process.env

  assert.ok(BINANCE_API_KEY, 'BINANCE_API_KEY is missing from .env')
  assert.ok(BINANCE_API_SECRET, 'BINANCE_API_SECRET is missing from .env')

  const exchange = new BinanceStocks({
    API_KEY: BINANCE_API_KEY,
    API_SECRET: BINANCE_API_SECRET,
    baseUrl: BINANCE_PROXY || undefined,
    errorLogger: () => {}
  })

  const exchangeInfo = await exchange.getExchangeInfo()

  const saved = await saveFile({ fileName: 'exchangeInfo.json', pathName: '.storage', data: exchangeInfo })
  if (!saved) process.exitCode = 1
}

refreshExchangeInfo().catch(() => {
  console.error('Exchange-info refresh failed. Check local credentials and connectivity.')
  process.exitCode = 1
})
