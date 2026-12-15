const indexes = new WeakMap()

/** Index each immutable snapshot once, preserving the first row and case-sensitive matching. */
export const getSymbolInfo = async (main, symbol) => {
  const exchange = await main.getExchangeInfo()
  if (!indexes.has(exchange)) {
    const index = new Map()
    for (const row of exchange.symbols) {
      if (!index.has(row.symbol)) index.set(row.symbol, row)
    }
    indexes.set(exchange, index)
  }
  return indexes.get(exchange).get(symbol)
}
