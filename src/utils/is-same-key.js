/**
 * Compares two keys as strings, the same rule as in the database iterators.
 * A key that String() can't convert is the same as no other key.
 * @param {*} a A key.
 * @param {*} b A key.
 * @return {boolean} True if both keys are the same string.
 * @private
 */
const isSameKey = (a, b) => {
  try {
    return String(a) === String(b)
  } catch (e) {
    return false
  }
}

export default isSameKey
