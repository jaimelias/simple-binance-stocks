import Decimal from '../utilities/decimal.js'
import { publicOptions, reportNumber } from '../utilities/publicInputs.js'
import { getFundingSnapshot } from './getFundingWallet.js'
import { getEquitySnapshot } from './getEquityWallet.js'
import { unrealizedPnl } from '../utilities/unrealizedPnl.js'

/** Round a value's weight to four decimal places with exact half-up ties. */
const weight = (value, total) => {
  if (total.isZero()) return null
  const scaled = value.times('10000')
  let rounded = scaled.divToInt(total)
  if (scaled.mod(total).times('2').gte(total)) rounded = rounded.plus('1')
  return reportNumber(rounded.times('0.0001'))
}

/** Build an estimated current portfolio, preserving unavailable successful quotes as null. */
export const getPortfolio = async (main, options = {}) => {
  const window = publicOptions(options, ['startTime', 'endTime', 'recvWindow'])
  const equity = await getEquitySnapshot(main, window)
  // Read funding last so the free balance includes changes during history and valuation requests.
  const { amount: cashValue, balances } = await getFundingSnapshot(main, { recvWindow: window.recvWindow })
  const cash = { USDC: { ...balances, quote: 1, usd: balances.amount, weight: null } }
  const positions = {}
  let positionsValue = new Decimal('0')
  let costBasis = new Decimal('0')
  let basisComplete = true
  let complete = true
  for (const [symbol, position] of equity) {
    const entry = {
      amount: reportNumber(position.amount), amountExact: position.amount.toString(), quote: null, usd: null, weight: null,
      positionOpenedAt: position.positionOpenedAt, positionOpenedDaysAgo: position.positionOpenedDaysAgo,
      costBasisUsd: position.costBasis === null ? null : reportNumber(position.costBasis),
      ...unrealizedPnl(position.value, position.costBasis, true)
    }
    positions[symbol] = entry
    if (position.costBasis === null) basisComplete = false
    else costBasis = costBasis.plus(position.costBasis)
    if (position.value === null) {
      complete = false
      continue
    }
    entry.quote = reportNumber(position.bid)
    entry.usd = reportNumber(position.value)
    positionsValue = positionsValue.plus(position.value)
  }
  const total = positionsValue.plus(cashValue)
  if (complete) {
    cash.USDC.weight = weight(cashValue, total)
    for (const [symbol, position] of equity) positions[symbol].weight = weight(position.value, total)
  }
  return {
    totals: {
      totalUsd: complete ? reportNumber(total) : null,
      positionsUsd: complete ? reportNumber(positionsValue) : null,
      cashUsd: balances.amount,
      ...unrealizedPnl(complete ? positionsValue : null, basisComplete ? costBasis : null, true)
    },
    cash,
    positions
  }
}
