import { validate } from 'zod/mini'
import { bufferSteps as bufferSize } from '../schemas/inputs.js'
import { decimalValue, publicOptions } from './publicInputs.js'

/** @param {string | false} [value] */
export const estimatedExitBufferValue = (value = '0.00000001') => {
  if (value === false) return undefined
  const reserve = decimalValue(value, 'estimatedExitBuffer', { stringOnly: true })
  if (reserve.gte('1')) throw new RangeError('estimatedExitBuffer must be less than one share')
  return reserve.toString()
}

export const validateBufferSteps = (bufferSteps) => {
  if (!validate(bufferSize, bufferSteps)) {
    throw new TypeError('bufferSteps must be an explicitly supplied nonnegative safe integer')
  }
}

/** Conservatively size an estimated fractional exit; this does not verify available shares. */
export const prepareSellQuantity = (options) => {
  const { quantity, stepSize, bufferSteps } = publicOptions(options, 'prepareSellQuantity')
  const amount = decimalValue(quantity, 'quantity', { stringOnly: true })
  const step = decimalValue(stepSize, 'stepSize', { stringOnly: true })
  validateBufferSteps(bufferSteps)
  return bufferSellQuantity(amount, step, bufferSteps).toString()
}

// Placement already has validated decimal operands and a checked step count.
export const bufferSellQuantity = (amount, step, bufferSteps) => {
  if (bufferSteps > 0 && amount.isInteger()) {
    throw new RangeError('Positive bufferSteps are only supported for fractional quantities; whole-share quantities cannot be buffered')
  }
  return subtractBuffer(amount, step, step.times(String(bufferSteps)))
}

const subtractBuffer = (amount, step, buffer) => {
  if (buffer.gte(amount)) throw new RangeError('buffer must be less than quantity')
  return roundQuantity(amount.minus(buffer), step)
}

const roundQuantity = (amount, step) => {
  const rounded = amount.divToInt(step).times(step)
  if (rounded.isZero()) throw new RangeError('Prepared sell quantity must be greater than zero')
  return rounded
}

export const automaticSellQuantity = (amount, step, reserveQuantity) => {
  // Preserve whole shares; final order validation rejects incompatible step sizes.
  if (amount.isInteger()) return amount
  const rounded = roundQuantity(amount, step)
  if (rounded.isInteger()) return rounded
  const reserve = decimalValue(reserveQuantity, 'reserveQuantity', { stringOnly: true })
  let steps = reserve.divToInt(step)
  if (!reserve.mod(step).isZero()) steps = steps.plus('1')
  const buffer = steps.times(step)
  if (buffer.gte('1')) throw new RangeError('Automatic sell buffer must be less than one share')
  return subtractBuffer(amount, step, buffer)
}
