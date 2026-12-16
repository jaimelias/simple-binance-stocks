import { publicOptions, orderAmount, validateMaxSpreadPercent } from '../utilities/publicInputs.js'
import { preparePlacement, loadPlacementRules, validatePlacementOptions, sizeOrder, orderBid, submitOrder } from '../utilities/orderPreparation.js'
import { logAndRethrow } from '../utilities/logError.js'

/** Buy by notional or size a sell using one bid quote, always guarding the spread. */
export const createMarketOrder = async (main, options) => {
  const { amountInUSD, maxSpreadPercent = 2, bufferSteps, maxSellQuantity, beforeSubmit, ...params } =
    publicOptions(options, 'createMarketOrder')
  validateMaxSpreadPercent(maxSpreadPercent)
  const amount = orderAmount(amountInUSD)
  const order = preparePlacement({ ...params, orderType: 'MARKET' }, amount)
  const { payload, values } = order
  const sizing = validatePlacementOptions(payload.side, { bufferSteps, maxSellQuantity, beforeSubmit })
  const rules = await loadPlacementRules(main, order)
  let estimatedNotional
  let sizingQuote
  if (payload.side === 'SELL') {
    const quote = await main.getQuote(payload.symbol)
    try {
      sizingQuote = orderBid(quote, payload.symbol)
    } catch (error) {
      return await logAndRethrow(main, error)
    }
    sizeOrder(main, order, rules, sizing, sizingQuote)
    estimatedNotional = values.quantity.times(sizingQuote.bid)
  }
  return submitOrder(main, order, rules, { estimatedNotional, maxSpreadPercent, sizingQuote, beforeSubmit })
}
