import { assertInput, boolean } from '../schemas/fields.js'
import { publicOptions, orderAmount, validateMaxSpreadPercent } from '../utilities/publicInputs.js'
import { preparePlacement, loadPlacementRules, validatePlacementOptions, sizeOrder, submitOrder } from '../utilities/orderPreparation.js'

/** Size a LIMIT order with a required spread check and optional marketability guard. */
export const createLimitOrder = async (main, options) => {
  const { amountInUSD, entryPrice, rejectMarketable = false, maxSpreadPercent = 2,
    bufferSteps, maxSellQuantity, beforeSubmit, ...params } = publicOptions(options, 'createLimitOrder')
  assertInput(boolean, rejectMarketable, 'rejectMarketable ')
  validateMaxSpreadPercent(maxSpreadPercent)
  const amount = orderAmount(amountInUSD)
  const order = preparePlacement({ ...params, orderType: 'LIMIT', price: entryPrice }, amount)
  const sizing = validatePlacementOptions(order.payload.side, { bufferSteps, maxSellQuantity, beforeSubmit })
  const rules = await loadPlacementRules(main, order)
  sizeOrder(main, order, rules, sizing)
  return submitOrder(main, order, rules, { rejectMarketable, maxSpreadPercent, beforeSubmit })
}
