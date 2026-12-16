import { assertInput } from '../schemas/fields.js'
import { positions as positionList } from '../schemas/inputs.js'
import { publicOptions, normalizeSymbol } from '../utilities/publicInputs.js'
import { preparePlacement, loadOrderRules, validatePlacementOptions, sizeOrder, submitOrder } from '../utilities/orderPreparation.js'

/** Sell all or selected wallet positions once, preserving each placement outcome. */
export const sellPositions = async (main, positions, options = {}) => {
  assertInput(positionList, positions)
  const symbols = positions === null ? null : [...new Set(Array.from(positions, position =>
    normalizeSymbol(publicOptions(position, 'position').symbol)))]
  const { bufferSteps, beforeSubmit } = publicOptions(options, 'sellPositions')
  const sizing = validatePlacementOptions('SELL', { bufferSteps, beforeSubmit })
  if (symbols?.length === 0) return []

  const wallet = await main.getEquityWallet()
  const results = []
  for (const symbol of symbols ?? Object.keys(wallet)) {
    if (!Object.prototype.hasOwnProperty.call(wallet, symbol)) {
      results.push({ symbol, skipped: 'NO_POSITION' })
      continue
    }
    let quantity = wallet[symbol].amount
    try {
      const rules = await loadOrderRules(main, symbol)
      const order = preparePlacement({ symbol, side: 'SELL', orderType: 'MARKET', quantity })
      sizeOrder(main, order, rules, sizing, { round: true })
      quantity = order.payload.quantity
      const ack = await submitOrder(main, order, rules, { estimateMarketSellNotional: true, beforeSubmit })
      results.push({ symbol, quantity, ack })
    } catch (error) {
      results.push({ symbol, quantity, error })
    }
  }
  return results
}
