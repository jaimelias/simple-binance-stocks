import Decimal from '../utilities/decimal.js'
import { publicOptions, normalizeSymbol, decimalValue, quotePrice } from '../utilities/publicInputs.js'
import { unrealizedPnl } from '../utilities/unrealizedPnl.js'

/** Compare complete JSON rows independently of object property order. */
const canonicalRow = (value) => {
  if (Array.isArray(value)) return `[${value.map(canonicalRow).join(',')}]`
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalRow(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/** Reconstruct moving weighted average cost from chronologically ordered fills. */
const remainingCost = fills => {
  fills.sort((left, right) => left.executionAt - right.executionAt)
  let amount = new Decimal('0')
  let cost = new Decimal('0')
  let positionOpenedAt = null
  for (let i = 0; i < fills.length; i++) {
    const fill = fills[i]
    if (i > 0 && fill.executionAt === fills[i - 1].executionAt && fill.side !== fills[i - 1].side) {
      return { cost: null, positionOpenedAt: null }
    }
    if (fill.side === 'BUY') {
      if (amount.isZero()) positionOpenedAt = fill.executionAt
      amount = amount.plus(fill.quantity)
      cost = cost.plus(fill.quantity.times(fill.price))
    } else {
      if (fill.quantity.gt(amount)) return { cost: null, positionOpenedAt: null }
      const remaining = amount.minus(fill.quantity)
      cost = remaining.isZero() ? new Decimal('0') : cost.times(remaining).div(amount)
      amount = remaining
    }
  }
  return { cost, positionOpenedAt }
}

/** Drain one bounded group before propagating the first transport error in symbol order. */
const readQuotes = async (main, symbols) => {
  if (symbols.length === 1) return [await main.getQuote(symbols[0])]
  if (main.fetchValuationQuotes) return main.fetchValuationQuotes(symbols)
  const results = await Promise.allSettled(symbols.map(symbol => main.getQuote(symbol)))
  return results.map(result => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
}

/** Price only nonzero positions from a completely validated history, without reusing any quotes. */
const valuePositions = async (main, positions) => {
  const symbols = [...positions.keys()]
  for (let first = 0; first < symbols.length; first += main.quoteConcurrency) {
    const batch = symbols.slice(first, first + main.quoteConcurrency)
    const quotes = await readQuotes(main, batch)
    for (const [index, symbol] of batch.entries()) {
      const quote = quotes[index]
      const position = positions.get(symbol)
      try {
        if (quote?.symbol !== undefined && normalizeSymbol(quote.symbol) !== symbol) continue
        position.bid = quotePrice(quote, 'bidPrice')
      } catch {
        // A successful response without a matching positive bid leaves this position unpriced.
        continue
      }
      position.value = position.amount.times(position.bid)
    }
  }
}

/** Reconstruct holdings once with a fixed cutoff. History pages must remain sequential. */
export const getEquitySnapshot = async (main, options, includeQuotes = true) => {
  const now = Date.now()
  const window = { startTime: 0, endTime: now, ...options }
  const executions = new Map()
  const totals = new Map()
  let expectedTotal
  let consumed = 0
  for (let current = 1; ; current++) {
    const page = await main.getTradeHistory({ ...window, size: 100, current })
    if (!page || !Number.isSafeInteger(page.total) || page.total < 0 ||
        page.page !== current || page.size !== 100 || !Array.isArray(page.rows)) {
      throw new TypeError('Invalid trade history pagination metadata')
    }
    if (expectedTotal === undefined) expectedTotal = page.total
    if (page.total !== expectedTotal || page.rows.length !== Math.min(100, expectedTotal - consumed)) {
      throw new Error('Inconsistent or incomplete trade history page')
    }
    const previousCount = executions.size
    for (const row of page.rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          typeof row.executionId !== 'string' || !row.executionId.trim() ||
          !['BUY', 'SELL'].includes(row.side) || (row.quote !== undefined && row.quote !== 'USDC')) {
        throw new TypeError('Malformed trade history row')
      }
      const symbol = normalizeSymbol(row.symbol)
      const quantity = decimalValue(row.qty, 'trade.qty', { stringOnly: true })
      const price = decimalValue(row.price, 'trade.price', { stringOnly: true })
      if (!Number.isSafeInteger(row.executionAt) || row.executionAt < 0) {
        throw new TypeError('trade.executionAt must be a nonnegative safe integer')
      }
      if (executions.has(row.executionId)) {
        // Unique fills need no sorted serialization. Compare the entire row only on a repeated ID.
        if (canonicalRow(executions.get(row.executionId)) !== canonicalRow(row)) {
          throw new Error('Conflicting rows for the same executionId')
        }
        continue
      }
      executions.set(row.executionId, row)
      const balance = totals.get(symbol) ?? { BUY: new Decimal('0'), SELL: new Decimal('0'), fills: [] }
      balance[row.side] = balance[row.side].plus(quantity)
      balance.fills.push({ quantity, price, side: row.side, executionAt: row.executionAt })
      totals.set(symbol, balance)
    }
    if (expectedTotal > 0 && executions.size === previousCount) {
      throw new Error('Repeated or nonadvancing trade history page')
    }
    consumed += page.rows.length
    if (consumed === expectedTotal) break
  }
  if (executions.size !== expectedTotal) {
    throw new Error('Incomplete trade history: distinct execution count does not match total')
  }
  const positions = new Map()
  for (const [symbol, balance] of totals) {
    if (balance.SELL.gt(balance.BUY)) {
      throw new RangeError(`The selected trade window cannot establish a nonnegative holding estimate for ${symbol}`)
    }
    const amount = balance.BUY.minus(balance.SELL)
    if (!amount.isZero()) {
      const { cost, positionOpenedAt } = remainingCost(balance.fills)
      const positionOpenedDaysAgo = positionOpenedAt !== null && positionOpenedAt <= now
        ? Math.floor((now - positionOpenedAt) / 86400000) : null
      positions.set(symbol, { amount, costBasis: cost, positionOpenedAt, positionOpenedDaysAgo, bid: null, value: null })
    }
  }
  if (includeQuotes && positions.size) await valuePositions(main, positions)
  return positions
}

/** Return decimal strings and optional bid-based PnL. History-only reads leave both PnL fields null. */
export const getEquityWallet = async (main, options = {}) => {
  const { includeQuotes = true, ...window } = publicOptions(options, ['startTime', 'endTime', 'recvWindow', 'includeQuotes'])
  if (typeof includeQuotes !== 'boolean') throw new TypeError('includeQuotes must be a boolean')
  const positions = await getEquitySnapshot(main, window, includeQuotes)
  const wallet = {}
  for (const [symbol, position] of positions) {
    wallet[symbol] = {
      amount: position.amount.toString(),
      positionOpenedAt: position.positionOpenedAt,
      positionOpenedDaysAgo: position.positionOpenedDaysAgo,
      costBasisUsd: position.costBasis?.toString() ?? null,
      ...unrealizedPnl(position.value, position.costBasis)
    }
  }
  return wallet
}
