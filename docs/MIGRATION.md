# Upgrading to simple-binance-stocks 3.0

Use version 3 for both the Worker package and the generated Apps Script bundle. Version 2 projects can stay pinned until their consumers have been checked. The quote price type change is the reason for the major version.

## Updating from 3.0.0 to 3.0.1

- Exchange metadata must contain a `symbols` array of objects with nonblank string tickers. A malformed row rejects the shared load before caching. A later explicit call can request fresh data.
- If you set `quoteConcurrency: 1` solely to keep a custom GAS `getQuote` or `apiClient` in use, you can remove that workaround. All valuation groups now honor the override. Keep the setting if you need serial reads.
- Handle invalid `getFundingWallet({ recvWindow })` values at the call site. As in 2.0.18, the SDK rejects them before invoking the adapter or the error logger.

## API changes

| Area | 3.0 behavior | Migration |
| --- | --- | --- |
| `getQuote(symbol)` | Returns the original response, with decimal-string `bidPrice` and `askPrice` on valid quotes. Empty responses return `null`. Malformed fields remain visible in their original form. | Remove arithmetic that assumes numeric prices. Validate each field and symbol. Keep decimal strings for exact comparisons. |
| Order guards | A spread, LIMIT marketability or MARKET SELL size near a threshold can change because exact prices survive validation. Numeric or malformed wire prices fail validation. | Return plain decimal strings from proxies and mocks. Test both sides of each threshold. An accepted order still requires separate fill evidence. |
| `getEquityWallet()` | Preserves exact decimal strings for quantity, cost and PnL. The default still checks current bids. | Use `includeQuotes: false` only for consumers that need history alone. That form skips quote requests and returns null PnL. |
| `getPortfolio()` | Preserves numeric reports and the exact share cap. Cash now includes `free`, `locked`, `freeze` and `withdrawing` in addition to `amount`, `quote`, `usd` and `weight`. | Update strict object comparisons. The funding report and portfolio share the same underlying read implementation. Mock the HTTP transport when testing both. |
| Valuations | Each snapshot values up to two positions concurrently by default. Funding follows the last successful group. | Choose `quoteConcurrency: 1` for serial reads or a higher bound up to 4 after checking available quota. Avoid relying on quote completion order. |
| Internal modules | Runtime adapters now use the shared REST layer. | Import the public client from the package entry point. The old `nodeApiClient.js` and `gasApiClient.js` modules have been removed. |
| Verification | `npm test` runs offline. The optional exchange-info GET moved to `npm run test:live`. | Use the live command only when intentionally refreshing a local snapshot. |

## Worker integration

Upgrade the dependency and lockfile in a separate application change. The current Worker spread guard already accepts plain decimal strings. Retain the exact price as a string through comparisons. For a numeric display, validate the field first.

```js
const quote = await client.getQuote('AAPL')
const bid = quote?.bidPrice
if (typeof bid !== 'string' || !/^\d+(?:\.\d+)?$/.test(bid) ||
    !Number.isFinite(Number(bid)) || Number(bid) <= 0) {
  throw new Error('Unavailable bid')
}
const displayedBid = Number(bid).toFixed(2)
```

The Worker uses `position.amount` for numeric valuation and `position.amountExact` for exact SELL sizing. Keep those responsibilities separate. For example, a holding of `'1.234567890123456789'` cannot be recovered from its numeric report.

The following changes are optional for the application.

1. For prior-close quantities only, pass `{ endTime: priorCloseAt, includeQuotes: false }`. Keep history validation and prior-session eligibility checks. This explicitly removes the dependency on current valuation quotes for that historical read. The default wallet and `sellPositions` retain that dependency.
2. For account sizing that requires one current snapshot, read `portfolio.cash.USDC.free` and `portfolio.cash.USDC.amount` together. A portfolio includes one funding request already. Retain fresh post-sale and pre-BUY checks when timing requires them. Subtract reserved proceeds and preserve partial-fill handling.
3. Expose `getExchangeInfo()` on the application adapter if preloading rules. Overlap it with an independent account read only when both are needed, after execution guards and the immutable attempt. Keep final order validation, fresh spread checks and submission deadlines in place.

Use offline replay to compare fills, skips, cash reservations and recovery behavior before deploying a Worker upgrade. The SDK never schedules orders, retries placements or interprets an acknowledgement as a fill.

## Google Apps Script

Replace the entire bundle with `dist/BinanceStocksGas.min.js` from this version. Keep the `BinanceStocks` global and async entry functions. Update functions that use `+` on quote fields because string addition concatenates. For Sheets, use text for exact quantities and convert validated values only when a numeric display is required.

```js
async function portfolioRows(client) {
  const { positions } = await client.getPortfolio()
  return Object.entries(positions).map(([symbol, p]) =>
    [symbol, p.amountExact, p.quote ?? '', p.usd ?? ''])
}
```

Use a text-formatted column for exact quantities. One scheduled read can populate a complete range. The default client uses `UrlFetchApp.fetchAll` for independent valuation batches and `UrlFetchApp.fetch` for single requests. Each request still counts toward provider quotas. Order submission stays sequential in `sellPositions`.
