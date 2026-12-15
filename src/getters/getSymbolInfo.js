const indexes = new WeakMap()

/** Validate and index the complete response before publishing any rules to the client. */
export const indexSymbols = exchange => {
  if (!Array.isArray(exchange?.symbols)) throw new TypeError('Invalid exchangeInfo symbols')
  const index = new Map()
  for (const row of exchange.symbols) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.symbol !== 'string' || !row.symbol.trim()) {
      throw new TypeError('Invalid exchangeInfo symbol row')
    }
    if (!index.has(row.symbol)) index.set(row.symbol, row)
  }
  indexes.set(exchange, index)
}

/** Preserve first-match, case-sensitive lookups, including for a custom exchange provider. */
export const getSymbolInfo = async (main, symbol) => {
  const exchange = await main.getExchangeInfo()
  if (!indexes.has(exchange)) indexSymbols(exchange)
  return indexes.get(exchange).get(symbol)
}
