'use strict';
// Keep the four-function bigint-buffer interface used by Solana layouts.
// Native bindings are deliberately absent (GHSA-3gc7-fjrx-p6mg).
function toBigIntBE(bytes) {
  const hex = Buffer.from(bytes).toString('hex');
  return hex ? BigInt('0x' + hex) : 0n;
}
function toBigIntLE(bytes) { return toBigIntBE(Buffer.from(bytes).reverse()); }
function toBufferBE(value, width) {
  if (!Number.isInteger(width) || width < 0 || width > 4096) throw new RangeError('Invalid buffer width');
  const integer = BigInt(value);
  if (integer < 0n || integer >= (1n << BigInt(width * 8))) throw new RangeError('Unsigned integer does not fit in buffer');
  if (width === 0) return Buffer.alloc(0);
  return Buffer.from(integer.toString(16).padStart(width * 2, '0'), 'hex');
}
function toBufferLE(value, width) { return toBufferBE(value, width).reverse(); }
module.exports = { toBigIntLE, toBigIntBE, toBufferLE, toBufferBE };
