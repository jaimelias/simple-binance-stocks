const snapshots = new WeakMap()

/** Freeze the complete JSON response before exposing any part of the cached rule set. */
const freeze = value => {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

/** Share a single pending or successful request. Only a later explicit lookup can retry a failure. */
export const getExchangeInfo = main => {
  if (!snapshots.has(main)) {
    const request = main.apiClient('exchangeInfo').then(data => {
      if (!Array.isArray(data?.symbols)) throw new TypeError('Invalid exchangeInfo symbols')
      main.exchangeInfo = freeze(data)
      return main.exchangeInfo
    }).catch(error => {
      snapshots.delete(main)
      throw error
    })
    snapshots.set(main, request)
  }
  return snapshots.get(main)
}
