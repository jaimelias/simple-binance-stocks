import { publicOptions } from '../utilities/publicInputs.js'
import { cancelAllOrders as assertCancel } from '../utilities/endpointAsserts.js'

/** Return the dedicated cancel-all acknowledgement without inferring order state. */
export const cancelAllOrders = async (main, options = {}) => {
  const payload = publicOptions(options, 'cancelAllOrders')
  assertCancel(payload)
  return main.apiClient('cancelAllOrders', payload)
}
