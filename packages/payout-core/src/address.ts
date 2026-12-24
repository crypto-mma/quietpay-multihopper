import { USDC_MINT } from "./money.ts";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/** Addresses that are well formed, and on the curve, but would swallow a payout. */
const NOT_A_WALLET = new Set([
  "11111111111111111111111111111111",
  TOKEN_PROGRAM,
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", // Token-2022
  ASSOCIATED_TOKEN_PROGRAM,
  "So11111111111111111111111111111111111111112",
  USDC_MINT,
]);

/** The 32 bytes behind an address, or null when the text is not one. */
export function decodeAddress(text: string): Uint8Array | null {
  if (text.length < 32 || text.length > 44) return null;
  let value = 0n;
  for (const char of text) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) return null;
    value = value * 58n + BigInt(digit);
  }
  const leadingZeros = /^1*/.exec(text)?.[0].length ?? 0;
  const digits = value === 0n ? "" : value.toString(16);
  const hex = "00".repeat(leadingZeros) + digits.padStart(digits.length + (digits.length % 2), "0");
  if (hex.length !== 64) return null;
  return Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16));
}

export function encodeAddress(bytes: Uint8Array): string {
  let value = bytes.reduce((total, byte) => total * 256n + BigInt(byte), 0n);
  let text = "";
  for (; value > 0n; value /= 58n) text = ALPHABET.charAt(Number(value % 58n)) + text;
  const firstByte = bytes.findIndex((byte) => byte !== 0);
  return "1".repeat(firstByte < 0 ? bytes.length : firstByte) + text;
}

const P = 2n ** 255n - 19n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;

/**
 * Wallets are Ed25519 public keys, which are points on the curve. Token accounts and other
 * program-derived addresses are chosen to be off it. A y coordinate belongs to a point when
 * (y^2 - 1) / (d*y^2 + 1) is a square; Euler's criterion answers that without a division.
 */
export function isOnCurve(bytes: Uint8Array): boolean {
  const littleEndian = bytes.reduceRight((total, byte) => total * 256n + BigInt(byte), 0n);
  const y = BigInt.asUintN(255, littleEndian) % P;
  const y2 = (y * y) % P;
  let base = ((y2 + P - 1n) * (D * y2 + 1n)) % P;
  let result = 1n;
  for (let exponent = (P - 1n) / 2n; exponent > 0n; exponent >>= 1n) {
    if (exponent & 1n) result = (result * base) % P;
    base = (base * base) % P;
  }
  return result !== P - 1n;
}

export function isSolanaAddress(text: string): boolean {
  return decodeAddress(text) !== null;
}

/** A wallet that may send a payment. Multisig vaults are off the curve, and teams do pay from them. */
export function isPayerWallet(text: string): boolean {
  return isSolanaAddress(text) && !NOT_A_WALLET.has(text);
}

/** A wallet that may receive one. A pasted token account looks just like a multisig, so both are refused. */
export function isPayableWallet(text: string): boolean {
  const bytes = decodeAddress(text);
  return bytes !== null && !NOT_A_WALLET.has(text) && isOnCurve(bytes);
}

export function shortAddress(address: string): string {
  return `${address.slice(0, 4)}...${address.slice(-4)}`;
}
