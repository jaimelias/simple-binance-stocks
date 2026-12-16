# simple-binance-stocks

JavaScript client for Binance Stocks and ETFs in Cloudflare Workers, Node.js and Google Apps Script (GAS). Orders use USD prices and USDC funding. Both runtimes share the same validation, sizing, decimal arithmetic and response handling.

**Upgrading from 2.x?** Read the [3.0 migration guide](docs/MIGRATION.md) before relying on quote arithmetic or replacing a deployed GAS bundle.

**Wallet and portfolio results are estimates.** Holdings come from trade fills in the requested window. Valuations use current bids and treat one USDC as USD 1. Only free USDC is spendable. Reconcile orders against their own execution records.

## Setup

Install the package in your Node.js project:

```sh
npm install simple-binance-stocks
```

The package uses ES modules. Add `"type": "module"` to your project's `package.json`, or use a `.mjs` file. Import the default export and provide credentials from your environment:

```js
import BinanceStocks from 'simple-binance-stocks'

const client = new BinanceStocks({
  API_KEY: process.env.BINANCE_API_KEY,
  API_SECRET: process.env.BINANCE_API_SECRET,
  // baseUrl: 'https://your-proxy.example',
  errorLogger: error => console.error(error.message)
})
```

`baseUrl` defaults to `https://api.binance.com`. Keep credentials private. Set `recvWindow` per authenticated call.

`quoteConcurrency` sets the maximum number of position quotes in each valuation batch. It defaults to `2` and accepts integers from `1` through `4`. Choose `1` to serialize reads. See [snapshot request counts](#snapshot-requests-and-concurrency).

`estimatedExitBuffer` defaults to `'0.00000001'` shares when omitted or `undefined`, enabling automatic fractional-exit buffering without extra configuration. Set it to `false` to disable the client policy, or supply a positive plain decimal string less than one share to choose another reserve. Numbers, objects, `null`, `true`, zero, signs, whitespace, and exponent notation are rejected. The client stores an enabled reserve as a canonical decimal string; a disabled reserve is stored as `undefined`. The reserve applies to every eligible symbol using that symbol's cached step size; no symbol list is required. By default, raw direct SELL quantities are treated as estimated exits. Use `quantityMode: 'EXACT'` for ordinary exact quantities and finalized intents.

`errorLogger(error)` defaults to `console.error` and accepts synchronous or async callbacks in Node.js, Cloudflare Workers, and GAS. The library awaits the callback before propagating the original failure. A callback that throws or rejects is ignored; its failure never replaces or wraps the original error. Logging covers API adapter errors, order quote-validation errors, and `beforeSubmit` failures. Public input validation, symbol-rule validation, and wallet/report reconstruction errors outside the adapters are not automatically logged.

For placement failures, `error.clientOrderId` is attached before logging; cancellation failures receive `error.orderId` before logging. The logger and caller receive the same error object. If that object cannot accept the identifier, such as a frozen error, the library preserves and logs it without adding the field. Quote failures before placement have no generated placement identifier. Async callbacks should settle promptly because the failing operation waits for them.

Cloudflare Workers use the default entry point with native `fetch`, `TextEncoder` and Web Crypto. Store credentials as Worker secrets. Create one client per invocation so lookups share rules while each run gets its own snapshot. Keep account data inside an authenticated application.

```js
import BinanceStocks from 'simple-binance-stocks'

export default {
  async scheduled(event, env) {
    const client = new BinanceStocks({
      API_KEY: env.BINANCE_API_KEY,
      API_SECRET: env.BINANCE_API_SECRET
    })
    const portfolio = await client.getPortfolio()
    // Pass this snapshot to your application's reporting or planning code.
  }
}
```

For Google Apps Script, load `dist/BinanceStocksGas.min.js` from the package in a V8 project. A source checkout can generate the same bundle with `npm run build`. The exposed `BinanceStocks` class uses `Utilities` for signing and `UrlFetchApp` for HTTP. Call instance methods with `await` from an async entry function.

```js
async function readHoldings() {
  const config = PropertiesService.getScriptProperties()
  const client = new BinanceStocks({
    API_KEY: config.getProperty('BINANCE_API_KEY'),
    API_SECRET: config.getProperty('BINANCE_API_SECRET'),
    quoteConcurrency: 2
  })
  const wallet = await client.getEquityWallet({ includeQuotes: false })
  return Object.entries(wallet).map(([symbol, position]) => [symbol, position.amount])
}
```

Instance methods use standard class receiver binding. Call them on the client instance, or bind them when passing them as callbacks, for example `client.getQuote.bind(client)`.

Every endpoint receives `X-MBX-APIKEY`. `TRADE` and `USER_DATA` requests receive a fresh timestamp and HMAC signature. `USER_STREAM` requests receive a fresh timestamp without a signature. Signed and `USER_STREAM` calls accept a per-call `recvWindow`: a safe integer from 1 to 60000 milliseconds, default 5000. `MARKET_DATA` requests omit the timestamp, receive window, and signature.

## Market methods

| Method | Result |
| --- | --- |
| `getQuote(symbol)` | Promise of the raw quote. Prices retain their original decimal strings and trailing zeros. An empty success returns `null`. |
| `getExchangeInfo()` | Promise of the exchange-info response, including `timezone` and `symbols`, cached for the client instance. The response and nested data are frozen. |
| `getSymbolInfo(symbol)` | Promise of the matching frozen rule object from the client's exchange-info cache, or `undefined` if absent. Matching is case sensitive. |
| `BinanceStocks.getNyMarketSession(date = new Date())` | Static method returning a synchronous session object for the supplied date; contract below. |

A [Binance quote](https://developers.binance.com/en/docs/catalog/advanced-trading-stocks-trading/api/rest-api/market-data#latest-quote-market_data) can contain `{ symbol: 'AAPL', bidPrice: '180.50', askPrice: '180.52', bidSize: 100, askSize: 200 }`. The getter preserves omitted, null and malformed fields for inspection. Validate prices before using them. The SDK requires positive plain decimal strings within the supported numeric range for order checks. Invalid bids leave successful valuations unpriced.

Call the market-data getters on the client instance and the session helper on the class:

```js
const exchangeInfo = await client.getExchangeInfo()
const session = BinanceStocks.getNyMarketSession(new Date())
```

Concurrent `getExchangeInfo()` and `getSymbolInfo()` calls share one pending request per client. The SDK checks every row while building the case-sensitive index. Each row must be an object with a nonblank string `symbol`. The first row wins for duplicate tickers. An empty array is valid.

One malformed row rejects the entire load, even if the requested symbol appears earlier. The client discards failed loads so a later explicit lookup can retry. A successful snapshot is deeply frozen for the client's lifetime. Create a new client for fresh rules. Every submission still fetches its own quote.

When both independent reads are required, a Worker can overlap the metadata request with its portfolio read.

```js
const [portfolio] = await Promise.all([client.getPortfolio(), client.getExchangeInfo()])
const rules = await client.getSymbolInfo('AAPL') // Already cached
```

An application that needs only portfolio data should skip the metadata request. In GAS the HTTP service is synchronous, so the SDK uses native batches for valuation reads.

The session helper evaluates a supplied `Date`, defaulting to the current time. Calendar flags and session hours use `America/New_York`.

| Output | Contract |
| --- | --- |
| `session` | `'pre-market'`, `'regular-market'`, `'post-market'`, or `'closed'`. |
| `isDST` | Boolean: New York is UTC−4 at the evaluated instant. |
| `isHoliday` | Boolean: observed recurring full-day NYSE holiday; false on weekends. |
| `isWeekday`, `isWeekend` | Complementary booleans: Monday–Friday / Saturday–Sunday, independent of holidays. |
| `market`, `preMarket`, `regularMarket`, `postMarket` | `{ isOpen, last, next }` windows: 04:00–20:00, 04:00–09:30, 09:30–16:00, 16:00–20:00 respectively. |
| `HOUR_IN_S`, `HOUR_IN_MS`, `DAY_IN_S`, `DAY_IN_MS` | Numbers: `3600`, `3600000`, `86400`, `86400000` respectively. |

Each window's `isOpen` is boolean: opening inclusive, closing exclusive. `last` is its most recently opened occurrence; `next` opens strictly after the evaluated instant. Both skip weekends and holidays and contain:

| Field | Contract |
| --- | --- |
| `opensAt`, `closesAt` | Numeric Unix timestamps in milliseconds. |
| `timeToOpen` | Milliseconds until opening for `next`; always `0` for `last`. |
| `openHour`, `openMinute` | Numeric UTC opening hour and minute for that occurrence, accounting for DST. |
| `closeHour`, `closeMinute` | Numeric UTC closing hour and minute for that occurrence, accounting for DST. |

Weekends and holidays return `'closed'` with every `isOpen: false`. Uses modern recurring NYSE holidays; excludes early closes and ad-hoc closures. No network calls or order authorization.

## Orders

`createLimitOrder(options)`, `createMarketOrder(options)`, and `placeOrder(params)` each validate against the client's cached symbol rules and submit at most once. They return the raw placement acknowledgement, such as `{ status: 'S', orderId, clientOrderId }`. Extra response fields, missing optional fields, and decimal strings are preserved. `{ status: 'F', ... }` is a valid failed acknowledgement and resolves normally. `S` means accepted; it does not prove a fill.

Symbol rules require positive plain decimal strings for `stepSize`, `maxQty`, and `maxNotional`, and a nonnegative plain decimal string for `minNotional`. `minQty` is optional: omission or `undefined` means no quantity floor is supplied. When present, it must be a finite nonnegative plain decimal string (`'0'` is valid) no greater than `maxQty`; `null`, numbers, negative values, and malformed strings are rejected. No synthetic minimum is added, and `getSymbolInfo()` preserves the raw symbol row. Quantities must still be positive, exactly aligned to `stepSize`, and within `maxQty` and any supplied `minQty`; known notionals must satisfy their bounds. Tradability and applicable LIMIT session/fractional rules still apply in both Node.js and GAS. `OFFMARKET`, `NONE`, unsupported tradability values, and disallowed order directions reject. A small `stepSize` does not imply fractional permission: LIMIT orders check the applicable `fractionable` or `fractionableEh` flag and session support. MARKET orders retain their existing validation contract and never send `tradingSession`.

These three placement methods accept these common options:

| Option | Contract |
| --- | --- |
| `symbol` | Required nonempty ticker string, normalized to uppercase. |
| `side` | `BUY` (default) or `SELL`. |
| `timeInForce` | `DAY` (default) or `GTC`. `GTC` requires LIMIT. |
| `quoteAsset` | `USDC` (default); every request sends it. Other values are rejected. |
| `walletType` | Optional `CARD` or `MAIN`. Omission keeps the server default. SELL always settles to CARD, so SELL with MAIN is rejected. |
| `tokenize` | Optional boolean; explicit `false` is preserved. Omission keeps the server default. |
| `clientOrderId` | Optional string matching `/^[A-Za-z0-9_-]{32,36}$/`. When omitted, the client generates one UUID for the submission. |
| `recvWindow` | Optional signed-request window in milliseconds. |
| `maxSpreadPercent` | Finite JavaScript number with `0 < maxSpreadPercent <= 2`, in percentage points; omitted or `undefined` uses `2` (2%). Always enforced for BUY and SELL. |
| `bufferSteps` | SELL only. Optional nonnegative safe integer that overrides the client reserve policy for that call. Explicit `0` disables automatic buffering and performs step rounding only; a positive value subtracts that many steps from the cached symbol rules. Manual positive buffering rejects whole-share quantities. |
| `maxSellQuantity` | SELL only. Optional positive plain decimal string used as a share cap before buffering and final step rounding. Numbers, zero, signs, whitespace, and exponent notation are rejected. |
| `beforeSubmit` | Optional synchronous or async function, awaited once with the read-only final order after validation and client ID assignment, before submission. A thrown or rejected failure prevents submission. |

Options must be plain objects. Unsupported fields are rejected; fields with `undefined` values are treated as omitted. Explicit `null` values for `side`, `timeInForce`, and `quoteAsset` are rejected in both Node.js and GAS. Enumerations are case sensitive. Prices, quantities, and notionals accept positive plain decimal strings or finite positive numbers, and numbers are converted to their JavaScript decimal representation. Decimal strings are preferred when preserving input precision matters. LIMIT prices must have at most two decimal places, including trailing decimal zeros in a string; prices are never rounded.

### Monetary convenience methods

`createLimitOrder({ symbol, amountInUSD, entryPrice, tradingSession, rejectMarketable = false, maxSpreadPercent = 2, ...commonOptions })`

`amountInUSD` must be a finite JavaScript **number greater than zero**; numeric strings are rejected. It is the target USD order value before fees, funded in USDC, without currency conversion. The method computes `floor(amountInUSD / entryPrice / stepSize) × stepSize` using exact decimal arithmetic. Both BUY and SELL use the validated price that will be submitted. A SELL then applies any `maxSellQuantity`, eligible client reserve or manual buffer, and final step rounding. Automatic buffering requires a share cap and a monetary target that reaches the cap rounded down to the cached step; smaller targets and uncapped monetary sells receive no automatic buffer. The final quantity is validated; zero or a quantity/notional below the symbol minimum is rejected rather than increased.

`tradingSession` is required: `RTH`, `EXTENDED`, or `24H`. Requested extended and overnight sessions must be supported by the symbol. Fractional LIMIT orders must have the applicable regular or extended fractional support. Fractional GTC requires EXTENDED or 24H. Binance remains authoritative for current session availability, price bands, account restrictions, and execution.

Set `rejectMarketable: true` to compare the submitted LIMIT price to the original opposing quote with decimal arithmetic. A BUY rejects at or above the ask. A SELL rejects at or below the bid. This extra check shares the spread quote and leaves the calculated size and price unchanged. Only `createLimitOrder` accepts this boolean option. Omit it or use `false` to disable the extra check.

This guard reduces accidental immediate executions but cannot guarantee a resting order. Binance documents quotes as potentially approximately five seconds old, and the market may move between checking and submission. The Stocks placement API does not document a post-only option. See [Latest Quote](https://developers.binance.com/en/docs/catalog/advanced-trading-stocks-trading/api/rest-api/market-data#latest-quote-market_data) and [Place Equity Order](https://developers.binance.com/en/docs/catalog/advanced-trading-stocks-trading/api/rest-api/trade#place-equity-order-trade).

```js
// Submits a real order when executed with live credentials.
const ack = await client.createLimitOrder({
  symbol: 'AAPL',
  side: 'BUY',
  amountInUSD: 100,
  entryPrice: '180.50',
  tradingSession: 'RTH',
  rejectMarketable: true,
  tokenize: false
})
```

`createMarketOrder({ symbol, amountInUSD, maxSpreadPercent = 2, ...commonOptions })`

A BUY sends `amountInUSD` as decimal-string `notional`, without deriving quantity. Both sides fetch one quote for the required spread check. A SELL reuses that quote to size down using its valid positive `bidPrice` and the symbol step size, then applies any explicit share cap and eligible buffer before final validation. Automatic buffering has the same full-cap requirement as LIMIT monetary sells. Missing or invalid bids reject SELL sizing. When present, `quote.symbol` must be a nonempty string matching the order symbol after trimming and uppercasing; invalid or mismatched symbols reject before submission. The method rejects `price`, `entryPrice`, `tradingSession`, `quantity`, `notional`, and GTC. Market requests have no session field; session-specific fractional acceptance is left to Binance.

```js
const ack = await client.createMarketOrder({ symbol: 'AAPL', amountInUSD: 100, maxSpreadPercent: 0.1 })
```

All placement paths enforce a midpoint spread limit, defaulting to 2%. The configurable `maxSpreadPercent` is a finite number greater than zero and at most 2. A value of `0.1` means 0.1%. The SDK rejects when `200 × (askPrice − bidPrice) > maxSpreadPercent × (askPrice + bidPrice)`. It compares the original decimals without division. Equality passes.

Each order receives a new quote. The same response supports SELL sizing or LIMIT marketability checks. Missing, invalid, nonpositive or crossed prices, a mismatched symbol and request failures block submission. Quote validation failures reach `errorLogger`. The library never retries an order. Raw `apiClient('placeOrder', ...)` calls are rejected. The spread check cannot establish quote age, liquidity or execution price.

The monetary helpers never send `amountInUSD` or `entryPrice` to Binance. Final spend or proceeds may differ because of rounding, a share cap or buffer, fees, and execution price. These helpers do not fetch the equity wallet to authorize a SELL; callers can supply its exact reconstructed quantity, or a portfolio position's `amountExact`, as `maxSellQuantity`. `sellPositions` obtains its position estimates from the wallet.

### Explicit placement

`placeOrder({ symbol, orderType, quantityMode, maxSpreadPercent = 2, ...fields, ...commonOptions })`

| Combination | Required fields | Forbidden fields |
| --- | --- | --- |
| BUY LIMIT | `price`, `quantity`, `tradingSession` | `notional` |
| SELL LIMIT | `price`, `quantity`, `tradingSession` | `notional` |
| BUY MARKET | `notional` | `price`, `quantity`, `tradingSession` |
| SELL MARKET | `quantity` | `price`, `notional`, `tradingSession` |

`amountInUSD` and `entryPrice` are rejected by this method. By default, raw SELL quantities for every symbol are treated as estimated exits and prepared internally using the client reserve. With `estimatedExitBuffer: false` and no supplied SELL sizing options, quantities are preserved and must already match the exact step increment and symbol bounds. `quantityMode: 'EXACT'` preserves an already-finalized order: it rejects `bufferSteps` and `maxSellQuantity` and validates without resizing or rounding. Exact intents still undergo cached symbol-rule checks and a current quote check; an incompatible quantity rejects without adjustment or submission. `quantityMode: 'ESTIMATED_EXIT'` explicitly identifies a SELL estimate and requires either an enabled client reserve or manual `bufferSteps`; it rejects BUY orders. Other mode values reject. This option belongs to `placeOrder`.

Manual SELL sizing uses the client's cached rules; explicit `bufferSteps: 0` overrides the automatic policy and performs step rounding only. Known notionals are checked: LIMIT price × final quantity, MARKET BUY notional, and estimated bid notional for convenience or adjusted MARKET SELLs. For an unadjusted direct MARKET SELL, Binance validates its execution notional.

```js
const ack = await client.placeOrder({
  symbol: 'AAPL', orderType: 'LIMIT', side: 'SELL',
  quantity: '1.25', price: '180.50', tradingSession: 'EXTENDED',
  timeInForce: 'GTC', walletType: 'CARD', quantityMode: 'EXACT'
})
```

On a placement transport or response error, the propagated Error retains its identity/type/message and gains `clientOrderId` before `errorLogger` runs, when the error object permits that field. Use it with `getOrder({ clientOrderId: error.clientOrderId })` to reconcile an uncertain outcome before deciding on another order. There are no automatic retries, replacement IDs, fallback lookups, or polling.

### Direct estimated-position exits

The existing placement methods perform SELL preparation internally using the default client reserve or supplied sizing options. They obtain each symbol's `stepSize` from the client's cached rules; callers do not supply it. `bufferSteps` and `maxSellQuantity` reject BUY orders, including `bufferSteps: 0`. The global reserve covers every eligible fractional exit, including symbols first encountered after client construction. BUY and `EXACT` orders never receive an automatic buffer. Set `estimatedExitBuffer: false` to disable automatic buffering for the client, or pass `bufferSteps: 0` to round only for one SELL call. Quantities, reserve alignment, caps, and final rounding use exact decimal arithmetic. After any share cap, automatic sizing validates whole-share quantities without rounding or buffering. `EXACT` orders skip all sizing. Those cases bypass the adjustment formula below:

```text
cappedQuantity = min(quantity, maxSellQuantity)  // when a cap is supplied
automaticBuffer = ceil(configuredReserve / stepSize) × stepSize
manualBuffer = stepSize × bufferSteps          // overrides the client policy
buffer = manualBuffer, eligible automaticBuffer, or zero
finalQuantity = floor((cappedQuantity − buffer) / stepSize) × stepSize
```

Automatic reserves are limited to deliberate estimated fractional exits. Whole-share inputs retain their value and reject if incompatible with the cached step size. A quantity that becomes a whole share count after step rounding receives no positive automatic buffer, including `'3.000'` and a tiny excess that rounds to `'3'`. A rounded-up automatic reserve of one share or more rejects. Manual positive `bufferSteps` still rejects an effective whole-share quantity. A buffer that consumes the quantity, a rounded result of zero, or a final quantity below applicable minimums rejects without placement. Quantities are never increased to satisfy a minimum. All final step, quantity, notional, tradability, and applicable session/fractional checks remain enforced.

Use wallet amounts directly with the default reserve, without listing symbols, configuring a reserve, or passing per-order `bufferSteps`:

```js
const client = new BinanceStocks({
  API_KEY: process.env.BINANCE_API_KEY,
  API_SECRET: process.env.BINANCE_API_SECRET
})
const wallet = await client.getEquityWallet()
const ack = await client.placeOrder({
  symbol: 'OKTA', side: 'SELL', orderType: 'MARKET',
  quantity: wallet.OKTA.amount
})
```

For a monetary exit based on a portfolio valuation, pass the exact share cap as well:

```js
const portfolio = await client.getPortfolio()
const position = portfolio.positions.OKTA
const ack = await client.createMarketOrder({
  symbol: 'OKTA', side: 'SELL', amountInUSD: position.usd,
  maxSellQuantity: position.amountExact
})
```

For a LIMIT SELL, use the same portfolio position with the required price and session:

```js
const limitAck = await client.createLimitOrder({
  symbol: 'OKTA', side: 'SELL', amountInUSD: position.usd,
  entryPrice: '80.00', tradingSession: 'RTH',
  maxSellQuantity: position.amountExact
})
```

Choose the MARKET or LIMIT example for the intended order; they are alternative flows. The cap is needed because converting a portfolio's USD value at a different order price can otherwise request more shares than its reconstructed quantity. A cap is an upper bound: it does not force an entire position to sell when the monetary target sizes a smaller order, and the client policy does not automatically buffer that smaller target. A supplied `bufferSteps` overrides the policy, including zero to disable the automatic reserve for that call.

For example, an estimated `'27.44440023'` shares at a step of `'0.000000001'` uses ten steps for the default reserve and leaves `'27.44440022'` to submit. A different step size changes the number of steps.

The reserve provides a sizing margin. It cannot verify or reserve available shares, or guarantee acceptance. Always read the symbol's actual minimums and trading permissions.

Use `portfolio.positions[symbol].amountExact` or `wallet[symbol].amount` for the unbuffered share cap. Both strings preserve precision beyond the range of a JavaScript number.

### Persisting the final order

All placement methods, including `sellPositions`, accept `beforeSubmit(finalOrder)`. The SDK calls it once after sizing, final rule and quote checks, and client order ID assignment, then awaits successful completion before the single submission. `finalOrder` is a frozen snapshot of the submitted order fields plus the effective `maxSpreadPercent` and `quantityMode: 'EXACT'`. It excludes `bufferSteps`, `maxSellQuantity`, and `beforeSubmit`. Keep the `EXACT` marker when persisting or later passing the snapshot to `placeOrder`; it prevents a client reserve from buffering the final quantity a second time. This SDK marker is never sent to Binance. The placement method still returns Binance's raw acknowledgement.

Persist the frozen final order in the callback. In this example, `intentStore` is the application's durable storage adapter.

```js
const ack = await client.placeOrder({
  symbol: 'OKTA', side: 'SELL', orderType: 'MARKET',
  quantity: wallet.OKTA.amount,
  beforeSubmit: async finalOrder => {
    await intentStore.save(finalOrder)
  }
})
```

The callback may be synchronous or async. Return values are ignored; throw or reject to prevent submission. A failure reaches `errorLogger` with `clientOrderId` attached when possible and propagates as the original error; no order is submitted. A callback must be a function when supplied: `null` and other values reject before API requests. Keep callbacks short because quotes and trading conditions can change while persistence is awaited. Persistence and the exchange request are not atomic: a successfully saved intent followed by a failed or uncertain submission requires reconciliation, without automatic retry, replacement order, cancellation, or polling. A persisted final snapshot can be passed to `placeOrder` for validation against cached rules, a current quote check, and exact-quantity placement only after the application has reconciled any earlier submission.

### Selling positions

`sellPositions(null | [{ symbol }], { bufferSteps, beforeSubmit } = {})`

Uses one `getEquityWallet()` call with its default history window as the source of estimated positions and quantities. Pass explicit `null` to target every wallet position, or an array of plain `{ symbol }` objects to target only those symbols. Symbols are trimmed, uppercased, and deduplicated in first-occurrence order. Unsupported fields and invalid buffer options are rejected using the same options rules as other methods. Missing selections, `undefined`, and malformed entries reject before any API calls. An empty array returns `[]` without API calls.

The wallet call also fetches a current quote for every nonzero wallet position to estimate PnL, including symbols outside the selection. A failed history or wallet quote request rejects before any sells are submitted. Each selected order still obtains its own fresh spread-check quote.

Each selected position validates against the client's cached symbol rules, prepares its final quantity internally, and submits a MARKET SELL sequentially through the shared placement guard. Omitted or `undefined` `bufferSteps` uses the default global reserve for every eligible fractional estimate, or the chosen reserve when configured; with `estimatedExitBuffer: false` it performs step rounding only. Automatic buffering skips quantities that become whole shares after alignment. Explicit `bufferSteps` overrides the policy: zero rounds only, while a positive value applies the manual buffer and rejects whole-share quantities. Existing defaults and validations apply, including `USDC`, `DAY`, tradability, exact step increments, `maxQty`, and any supplied `minQty`. The fresh spread-check quote also estimates the adjusted bid notional for `minNotional` and `maxNotional` validation. Sizes below minimums reject without placement or any increase; Binance still validates the execution notional. The required 2% spread protection, client order IDs, and error logging use the same path as other placements. A supplied `beforeSubmit` runs once for each final order that reaches submission; callback failures are returned as per-position errors and processing continues. Other per-position failures are also returned and processing continues.

```js
const results = await client.sellPositions(null)
```

Or sell only selected positions:

```js
const results = await client.sellPositions([{ symbol: 'AAPL' }, { symbol: 'NVDA' }])
```

Both examples use the default reserve for eligible fractional positions. Each uses its cached symbol step; whole shares receive no automatic buffer.

Returns an array in wallet-key order for `null`, or normalized selection order for an array:

- `{ symbol, quantity, ack }` includes the actual submitted prepared quantity and preserves the raw Binance acknowledgement, including failed acknowledgements with `status: 'F'`. `status: 'S'` means accepted, not filled.
- `{ symbol, quantity, error }` preserves the original error, including `error.clientOrderId` when available for reconciliation through `getOrder`. `quantity` is the prepared quantity when preparation succeeded, or the original estimate if rule loading or preparation failed. An error may occur before any submission.
- `{ symbol, skipped: 'NO_POSITION' }` reports a requested symbol absent from the wallet.

A wallet failure rejects the entire call before any orders are submitted. An empty wallet with `null` returns `[]`. Individual placement failures are collected and processing continues; earlier submissions are not rolled back. There are no automatic retries, cancellations, or fill polling. Reconcile uncertain submissions before submitting another sell for the same position.

### Detail and cancellation

| Method | Contract |
| --- | --- |
| `getOrder({ orderId, clientOrderId, recvWindow })` | Require at least one nonempty string identifier; forward both if provided. Return raw detail including `qty`, optional `fee`, `avgFilledPrice`, and `trades`. |
| `getOpenOrders({ recvWindow } = {})` | Return the raw open-order array, including `[]`. No symbol filter. |
| `cancelOrder({ orderId, recvWindow })` | Require a nonempty order ID; call the signed POST once and return the raw `{ orderId, status, ... }` acknowledgement. Request errors gain `orderId`. |
| `cancelAllOrders({ recvWindow } = {})` | Call the dedicated signed POST once and return raw `{ success: boolean, ... }`. No filters or per-order cancellation loop. |

Cancellation acknowledgement does not establish the final state of an order. Query detail explicitly when needed.

## History

`getOrderHistory(options)` and `getTradeHistory(options)` require safe nonnegative integer `startTime` and `endTime` in epoch milliseconds, with `startTime <= endTime`. Each call fetches exactly one page.

| Option | Default / allowed values |
| --- | --- |
| `current` | 1; positive safe integer. |
| `size` | 20; integer from 1 through 100. |
| `symbol`, `side` | Optional ticker and BUY/SELL filters; no implicit side filter. |
| `recvWindow` | Optional signed-request window. |
| `orderType` | Order history only: MARKET or LIMIT. |
| `orderStatus` | Order history only: comma-separated FILLED, PARTIALLY_FILLED, CANCELED, EXPIRED, REJECTED. |
| `orderId` | Trade history only: nonempty order ID string. |

```js
const trades = await client.getTradeHistory({
  startTime: 0, endTime: Date.now(), current: 1, size: 100, symbol: 'AAPL'
})
// { total, page, size, rows: [{ executionId, orderId, symbol, side, qty, ... }] }
```

The request field is `current`; the response field is `page`. Both methods return Binance's raw page, preserving row order and optional fields. Each trade row is one fill, and multiple fills can belong to one order. Direct endpoint query failures propagate.

## Wallets and portfolio

### Snapshot requests and concurrency

The SDK validates every history page sequentially using a fixed cutoff and page size of 100. Once the history is complete, it requests one quote for each nonzero position unless `includeQuotes: false` was requested. Workers and Node settle each group of requests concurrently. The default GAS client uses [UrlFetchApp.fetchAll](https://developers.google.com/apps-script/reference/url-fetch/url-fetch-app#fetchallrequests) for groups of two or more and `fetch` for single requests. Results follow position order.

If you override `getQuote` or `apiClient`, GAS routes every valuation through that customization, including the final single position. The SDK keeps the same group size limit and waits for each group to settle. A synchronous custom transport can take one network wait per symbol.

For `P` history pages (at least one), `H` nonzero positions and concurrency `C`, successful reads with the default transports cost the following.

| Read | HTTP requests | Sequential waits |
| --- | ---: | ---: |
| `getEquityWallet({ includeQuotes: false })` | P | P |
| `getEquityWallet()` | P + H | P + ceil(H / C) |
| `getPortfolio()` | P + H + 1 | P + ceil(H / C) + 1 |

Funding is the final request for a portfolio. A failed quote request, including a 429, stops later batches and funding. The SDK waits for the active batch and reports the first error in symbol order. It never replays a failed batch. A missing bid in a successful response has separate valuation rules below.

Concurrency applies per snapshot. Each HTTP request still consumes its own quota. Coordinate concurrent clients and jobs within the available request budget. Quotes, orders, history and funding are never cached. An account can change between reads.

### Equity wallet

`getEquityWallet({ startTime = 0, endTime = Date.now(), recvWindow, includeQuotes = true } = {})`

Set `includeQuotes: false` only when a consumer needs holdings and cost basis without current valuations. Both PnL fields then return `null`. All history validation still applies. `sellPositions` always uses the default quoted wallet.

Each page must match the requested number and size and maintain a stable total. The SDK rejects incomplete, repeated, nonadvancing, inconsistent or malformed pages. It checks duplicate execution IDs against the complete fill row. Conflicting rows reject immediately and the final distinct ID count must equal the reported total. Each fill requires positive decimal strings for `qty` and `price` and a nonnegative safe integer `executionAt`. Exact BUY and SELL totals determine quantities. Zero holdings are omitted.

Wallet amounts and monetary values are decimal strings when available. `costBasisUsd` is the remaining acquisition cost before fees, reconstructed using a moving weighted average after sorting fills by `executionAt`. BUY adds `qty × price`; SELL removes the proportional cost of the sold shares, without subtracting sale proceeds. Closing a position resets its cost basis before any later purchases. Proportional cost reductions and PnL percentages use half-up decimal division to 24 decimal places, extended for tiny quotients to retain at least 24 significant digits; amounts remain exact.

Each wallet and portfolio position includes `positionOpenedAt`, the execution timestamp in epoch milliseconds of the BUY that began its current reconstructed holding period. A complete sell resets the opening time; partial sells and later buys do not. `positionOpenedDaysAgo` is the number of complete 24-hour periods from that timestamp to the current time captured once for the equity snapshot, rounded down to an integer. It is independent of the requested `endTime`. Both fields are `null` if the selected fills cannot establish a chronological holding period, including ambiguous BUY/SELL ordering at the same timestamp. A future opening timestamp is retained but its days-ago value is `null`. These are estimates from the selected trade window, which may omit earlier holdings or non-trade adjustments; they do not identify the purchase lots still held.

`unrealizedPnlUsd = amount × currentBid − costBasisUsd`. `unrealizedPnlPercent = unrealizedPnlUsd / costBasisUsd × 100`, so `'20'` means 20%. Both fields are estimates before fees, slippage, and taxes, using current bids rather than historical quotes. A successful quote response without a matching positive bid preserves the amount and known cost basis but returns `null` for both PnL fields. A failed quote request rejects the wallet.

```js
const equity = await client.getEquityWallet()
// {
//   NVDA: {
//     amount: '3', positionOpenedAt: 1735900115000, positionOpenedDaysAgo: 30,
//     costBasisUsd: '750',
//     unrealizedPnlUsd: '150', unrealizedPnlPercent: '20'
//   }
// }
```

If total sells exceed total buys, the selected trade window cannot establish a nonnegative estimate and the method rejects. This does not imply the account balance is invalid. If the final amount is positive but chronological sells exceed the holdings established so far, or BUY and SELL fills share an execution timestamp without a documented ordering, the amount is retained while `costBasisUsd` and both PnL fields are `null`. Fills omit pre-window holdings, transfers, tokenized mint/redeem activity, settlement, corporate actions, and other adjustments. Even a window beginning at zero is only an estimate. Large histories may exceed API or runtime limits; there is no cache, cooldown, or pagination resume facility.

### Funding wallet

`getFundingWallet({ recvWindow } = {})`

When supplied, `recvWindow` must be an integer from 1 through 60000 milliseconds. Invalid values reject before the SDK calls the adapter or `errorLogger`. Transport failures still reach the logger.

The signed read uses `POST /sapi/v1/asset/get-funding-asset` with `asset: 'USDC'`. The SDK validates the original decimal strings and sums `free + locked` exactly. It returns numeric reporting fields and keeps `freeze` and `withdrawing` separate. A missing USDC row produces zeros. Duplicate or malformed USDC rows, overflow and nonzero underflow reject the read.

```js
const funding = await client.getFundingWallet()
// { USDC: { free: 5900, locked: 5, freeze: 0, withdrawing: 0, amount: 5905 } }
```

Only `free` is spendable. `amount` includes locked funds. The same breakdown appears in `portfolio.cash.USDC`. Read funding again if an order, withdrawal or other change could have affected the balance since the snapshot.

### Portfolio

`getPortfolio({ startTime, endTime, recvWindow } = {})`

The portfolio combines one complete equity snapshot with one current funding read. It values positions at matching positive bids and assumes one USDC equals USD 1. A historical cutoff limits only the fills. The SDK calculates position values, cash totals, weights and PnL from original decimals. It converts the final report to finite numbers, rejecting overflow and nonzero underflow. Report numbers can lose precision. Weights round half up to four decimal places, so their sum can differ slightly from one.

| Field | Representation | Use |
| --- | --- | --- |
| `quote.bidPrice`, `quote.askPrice` from `getQuote` | Source decimal strings when valid | Exact prices |
| `wallet[symbol].amount`, `position.amountExact` | Unbuffered decimal strings | Share caps and SELL inputs |
| `wallet[symbol].costBasisUsd` and wallet PnL | Decimal strings or `null` | Decimal accounting |
| `position.amount`, `position.quote`, `position.usd`, `weight`, portfolio cost, PnL and totals | Numbers or `null` | Reporting and allocation |
| `portfolio.cash.USDC.free`, `locked`, `freeze`, `withdrawing`, `amount` | Numbers | Current funding breakdown |
| `positionOpenedAt`, `positionOpenedDaysAgo` | Integers or `null` | Epoch milliseconds and complete days |

Each position includes numeric `costBasisUsd`, `unrealizedPnlUsd`, and `unrealizedPnlPercent`, or `null` when unavailable. Global `totals.unrealizedPnlUsd` is the sum of open-position PnL; `totals.unrealizedPnlPercent` divides that sum by the combined remaining cost basis and multiplies by 100. It is not an average of position percentages, and cash is excluded. If any position lacks a valid bid or known cost basis, both global PnL fields are `null`, while other available position results are retained.

```js
const portfolio = await client.getPortfolio()
// {
//   totals: {
//     totalUsd: 6805, positionsUsd: 900, cashUsd: 5905,
//     unrealizedPnlUsd: 150, unrealizedPnlPercent: 20
//   },
//   cash: { USDC: { free: 5900, locked: 5, freeze: 0, withdrawing: 0,
//                   amount: 5905, quote: 1, usd: 5905, weight: 0.8677 } },
//   positions: {
//     NVDA: {
//       amount: 3, amountExact: '3', quote: 300, usd: 900, weight: 0.1323,
//       positionOpenedAt: 1735900115000, positionOpenedDaysAgo: 30,
//       costBasisUsd: 750, unrealizedPnlUsd: 150, unrealizedPnlPercent: 20
//     }
//   }
// }
```

A successful response without a valid matching bid leaves the quantity and known cost basis intact. The affected position's quote, value and PnL, aggregate market values and all weights are `null`. Cash and other known position values remain available. An unknown cost basis alone leaves market values and weights available.

An empty portfolio has zero USD totals and null weights. Positive cash alone has weight 1. With no positions, global unrealized PnL is zero USD and the percentage is `null`.

## Verification and build

Run `npm ci` in a fresh checkout. The schemas in `src/schemas` use `zod/mini` for runtime validation and supply the JSDoc input and acknowledgement types. Webpack includes Zod Mini in the GAS script, so Apps Script needs no separate dependency installation.

```sh
npm test
npm run benchmark
npm run build
npm pack --dry-run
```

`npm test` runs `npm run test:offline` with dummy credentials and mocked Node and GAS services. The offline benchmark measures the median of five four-position runs with a simulated 10 ms delay per HTTP call. Real latency depends on history length, network conditions and provider throttling.

`npm run test:live` is a separate optional diagnostic that uses local credentials for a single exchange-info GET and saves the response to `.storage/exchangeInfo.json`. Never use live credentials for POST, PUT or DELETE tests, including the Funding Wallet POST.

Generate the GAS bundle with `npm run build`. The prepack hook rebuilds it. Check the dry run for only the source modules, generated GAS bundle, public documentation, schema and package manifest.
