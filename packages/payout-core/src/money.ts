/** USDC amounts are bigints in the smallest unit (6 decimals). No floats touch money. */
export const USDC_DECIMALS = 6;
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** Devnet refuses the production mint with MH_122. */
export const DEVNET_USDC_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

const UNIT = 10n ** BigInt(USDC_DECIMALS);
const PLAIN = /^\d+(\.\d+)?$/;
const GROUPED = /^\d{1,3}(,\d{3})+(\.\d+)?$/;

/** Parses "2400", "2400.5" or "2,400.50". Returns null for anything ambiguous, such as "1,50" or "1e3". */
export function parseUsdc(text: string): bigint | null {
  const value = text.trim();
  if (!PLAIN.test(value) && !GROUPED.test(value)) return null;
  const [whole = "0", fraction = ""] = value.replaceAll(",", "").split(".");
  if (fraction.length > USDC_DECIMALS) return null;
  return BigInt(whole) * UNIT + BigInt(fraction.padEnd(USDC_DECIMALS, "0"));
}

/** Shows at least two decimals and never rounds: 4437.075 stays 4,437.075. */
export function formatUsdc(raw: bigint): string {
  const sign = raw < 0n ? "-" : "";
  const abs = raw < 0n ? -raw : raw;
  const whole = (abs / UNIT).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = (abs % UNIT).toString().padStart(USDC_DECIMALS, "0").replace(/0+$/, "");
  return `${sign}${whole}.${fraction.padEnd(2, "0")}`;
}

export function sum(values: readonly bigint[]): bigint {
  return values.reduce((total, value) => total + value, 0n);
}
