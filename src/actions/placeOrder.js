import { publicOptions, validateMaxSpreadPercent } from '../utilities/publicInputs.js'
import { preparePlacement, loadPlacementRules, validatePlacementOptions, hasSellSizing, sizeOrder, submitOrder } from '../utilities/orderPreparation.js'

/** Place an explicit Binance order with optional SELL sizing. */
export const placeOrder = async (main, params) => {
  const { maxSpreadPercent = 2, bufferSteps, maxSellQuantity, beforeSubmit, quantityMode, ...fields } =
    publicOptions(params, 'placeOrder')
  validateMaxSpreadPercent(maxSpreadPercent)
  const order = preparePlacement(fields)
  const { payload } = order
  const sizing = validatePlacementOptions(payload.side, { bufferSteps, maxSellQuantity, beforeSubmit, quantityMode })
  const adjustQuantity = hasSellSizing(main, payload, sizing)
  const rules = await loadPlacementRules(main, order, adjustQuantity)
  sizeOrder(main, order, rules, sizing)
  return submitOrder(main, order, rules, { maxSpreadPercent, beforeSubmit,
    estimateMarketSellNotional: adjustQuantity && payload.orderType === 'MARKET' })
}
