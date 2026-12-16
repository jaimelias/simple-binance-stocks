import { validate } from 'zod/mini'
import { fundingRow, rows } from '../schemas/responses.js'
import { publicOptions, decimalValue, reportNumber } from '../utilities/publicInputs.js'
import { fundingWallet } from '../utilities/endpointAsserts.js'

/** Keep the exact total for portfolio calculations alongside the one numeric funding report. */
export const getFundingSnapshot = async (main, options = {}) => {
  const payload = { ...publicOptions(options, 'getFundingWallet'), asset: 'USDC' }
  fundingWallet(payload)
  const response = await main.apiClient('fundingWallet', payload)
  if (!validate(rows, response) || response.some(row => !validate(fundingRow, row))) {
    throw new TypeError('Malformed Funding Wallet response')
  }
  const records = response.filter(row => row.asset === 'USDC')
  if (records.length > 1) throw new TypeError('Duplicate USDC Funding Wallet records')
  const record = records[0] ?? { free: '0', locked: '0', freeze: '0', withdrawing: '0' }
  const parsed = {}
  const result = {}
  for (const field of ['free', 'locked', 'freeze', 'withdrawing']) {
    parsed[field] = decimalValue(record[field], `funding.${field}`, { positive: false, stringOnly: true })
    result[field] = reportNumber(parsed[field])
  }
  const amount = parsed.free.plus(parsed.locked)
  result.amount = reportNumber(amount)
  return { amount, balances: result }
}

/** Return current numeric free, locked, frozen and withdrawing USDC plus free + locked. */
export const getFundingWallet = async (main, options) => {
  const { balances } = await getFundingSnapshot(main, options)
  return { USDC: balances }
}
