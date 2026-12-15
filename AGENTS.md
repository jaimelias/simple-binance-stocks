# AGENTS.md

`simple-binance-stocks` is the shared Binance Stocks and ETF client for Cloudflare Workers, Node.js and Google Apps Script (GAS).

## Product and API contract
- Use Binance Stocks REST routes under `/sapi/v1/equity/`.
- Use USDC as the library's quote and funding asset.
- The Funding Wallet read uses `POST /sapi/v1/asset/get-funding-asset`. Keep the current free and locked balance separate. Portfolio reports must fetch funding once after successful equity valuation.
- Send `X-MBX-APIKEY` for every REST endpoint currently exposed by this library. Sign `TRADE` and `USER_DATA` requests; `MARKET_DATA` and `USER_STREAM` requests do not require a signature.
- Cache exchange info for each client instance without expiration. Deduplicate concurrent initial lookups, freeze the response and nested data, and allow a later lookup to retry after an initial failure. Validate each order against cached symbol rules and obtain a separate current spread-check quote; create a new client to fetch another rule snapshot.

## Order sizing with `amountInUSD`

- Preserve `amountInUSD` as the public input for monetary order sizing. It must be a finite JavaScript number greater than zero and represents the target USD order value before fees, funded in USDC. The target notional equals `amountInUSD`; `quoteAsset` remains `USDC`.
- For limit buys and sells, derive `quantity = amountInUSD / entryPrice` using the validated price that will be submitted. Round quantity down to the symbol's `stepSize` with exact decimal handling, then validate quantity, notional, and fractional-share rules. Reject invalid sizes instead of increasing the requested amount to meet minimums.
- For market buys, send the amount as Binance's `notional` parameter. For market sells, derive and round the quantity using a valid current quote; reject sizing when no valid quote is available. Follow the endpoint's required and forbidden fields, and never send `amountInUSD` itself as a Binance request parameter.
- Existing placement methods perform SELL adjustment internally when sizing options or the client `estimatedExitBuffer` reserve applies. Omission or `undefined` enables one global reserve of `'0.00000001'` shares by default; `false` disables automatic buffering. Accept a positive plain decimal-string share reserve below one share to override the default. Apply the enabled reserve to every eligible symbol without a symbol list. Compute its reserve as `ceil(configuredReserve / stepSize) * stepSize` with exact arithmetic; never infer a reserve or fractional permission from snapshot step precision. The default is a chosen conservative policy and does not establish available shares. Apply automatic reserves only to estimated fractional exits, skipping quantities that become whole shares after step rounding. Monetary automatic buffering requires the target to reach the step-rounded `maxSellQuantity` cap; smaller or uncapped monetary sells are not eligible. Reject automatic reserves that consume the quantity or align to one share or more.
- `bufferSteps` is an optional nonnegative safe integer override; explicit zero disables automatic buffering and rounds only. Manual positive buffering rejects whole-share quantities. Automatic sizing preserves whole-share inputs and rejects incompatible step sizes instead of converting them into fractional quantities. `maxSellQuantity` must be a positive plain decimal string. Reject either option on BUY orders. Cap first, then buffer and round down exactly. Never apply a positive buffer without an enabled policy or explicit manual value, increase a quantity to meet a minimum, or claim the result is a verified available balance.
- Preserve exact `placeOrder` quantities when no policy or sizing options apply. `quantityMode: 'EXACT'` must never resize or buffer and rejects sizing options; use it for already-finalized intents. All placement paths accept an optional `beforeSubmit(finalOrder)` function, awaited after final sizing, validation, and client order ID assignment and before the single submission. Pass a frozen final snapshot with `quantityMode: 'EXACT'` and without adjustment options; callback failure must prevent submission and preserve the original error and reconciliation ID. Persist this marker with immutable intents to prevent a second automatic buffer.
- Keep reconstructed wallet and portfolio amounts, cost basis, and PnL unbuffered. Portfolio positions expose the exact decimal-string estimate as `amountExact` alongside numeric `amount`; use the exact field for share caps.

## Snapshots and precision

- Preserve the original decimal price strings in `getQuote`. Use validated exact decimals for spread, marketability, sizing, cost, cash sums and valuations. Convert to numbers only for range checks and reporting. See [the public contract](README.md#wallets-and-portfolio) and [migration notes](docs/MIGRATION.md).
- Validate every history page in order with the same end time before starting independent valuation quotes. Bound each snapshot to `quoteConcurrency` (default 2, range 1–4). Use `fetchAll` for GAS batches and wait for the whole group before advancing in Workers and Node. Do not cache balances, fills or quotes. Stop on transport errors without a retry.
- Only an explicit `getEquityWallet({ includeQuotes: false })` skips valuation. Keep portfolio reads and `sellPositions` fully priced where bids are available. Keep all submissions sequential and each order's fresh quote separate.

## Implementation boundaries

- Implement only the current public API contract; remove superseded signatures and aliases.
- Core abstract class available in `src/BinanceStocksCore.js`.
- Node.js class available in `src/BinanceStocksNode.js`.
- The GAS entry point is `src/BinanceStocksGas.js`. Generate `dist/BinanceStocksGas.min.js` with `npm run build`. Never edit the bundle manually.
- `src/utilities/decimal.js` provides exact decimal operations without external dependencies.
- GAS specific files are stored in `src/gas` folder.
- Node.js specific files are stored in `src/node` folder.
- Share request validation, encoding and response handling in `src/utilities/rest.js`. Preserve one-use order authorization in the common adapter. Endpoint validators live in `src/utilities/endpointAsserts.js`.
- Binance Stocks API config rules in `src/utilities/endpointsMaster.js`.
- Mock all HTTP and GAS services in tests. The optional live diagnostic permits only exchange-info GET requests. Never run live POST, PUT or DELETE requests, including the Funding Wallet POST, in verification. Never expose credentials or proxy secrets.

## Before Coding
- Update implementations and all call sites directly to the current public API signature.
- Make surgical, minimal edits whenever a change can be done that way, touching only the lines that need to change and avoiding rewrites of unrelated code.
- Prefer modern es6 optimized JS code with modern arrow functions.

## After Coding
- Maintain the public API in `README.md` and document breaking changes in `docs/MIGRATION.md`.
- Run `npm test`, `npm run benchmark` for performance changes, `npm run build` and `npm pack --dry-run`. Check the package allowlist and keep credentials, local snapshots and worktrees out of the tarball.

## References

- For Binance Stocks API reference read `docs/schema.yaml`.

