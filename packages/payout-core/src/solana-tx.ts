import {
  ASSOCIATED_TOKEN_PROGRAM,
  TOKEN_PROGRAM,
  decodeAddress,
  encodeAddress,
  isOnCurve,
  isPayerWallet,
  isSolanaAddress,
} from "./address.ts";
import { USDC_DECIMALS } from "./money.ts";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const PDA_MARKER = new TextEncoder().encode("ProgramDerivedAddress");
const MAX_SOLANA_TX_BYTES = 1232;

/** Encodes arbitrary bytes in Bitcoin/Solana Base58 (used for keys, signatures and serialized transactions). */
export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) leadingZeros += 1;
  let value = 0n;
  for (const byte of bytes) value = value * 256n + BigInt(byte);
  let text = "";
  for (; value > 0n; value /= 58n) text = ALPHABET.charAt(Number(value % 58n)) + text;
  return "1".repeat(leadingZeros) + text;
}

/** Decodes a Base58 string to bytes, or returns null if any character is outside the alphabet. */
export function decodeBase58(text: string): Uint8Array | null {
  if (text.length === 0) return null;
  let leadingZeros = 0;
  while (leadingZeros < text.length && text[leadingZeros] === "1") leadingZeros += 1;
  let value = 0n;
  for (const char of text) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) return null;
    value = value * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  for (; value > 0n; value /= 256n) bytes.push(Number(value % 256n));
  bytes.reverse();
  const out = new Uint8Array(leadingZeros + bytes.length);
  out.set(bytes, leadingZeros);
  return out;
}

/** Derives the canonical SPL Associated Token Account PDA for `(owner, mint)` using Web Crypto SHA-256. */
export async function findAssociatedTokenAddress(owner: string, mint: string): Promise<string> {
  const ownerBytes = requireAddressBytes(owner, "owner");
  const tokenProgramBytes = requireAddressBytes(TOKEN_PROGRAM, "token program");
  const mintBytes = requireAddressBytes(mint, "mint");
  const ataProgramBytes = requireAddressBytes(ASSOCIATED_TOKEN_PROGRAM, "associated token program");

  for (let nonce = 255; nonce >= 0; nonce -= 1) {
    const payload = concatBytes([ownerBytes, tokenProgramBytes, mintBytes, new Uint8Array([nonce]), ataProgramBytes, PDA_MARKER]);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBuffer(payload)));
    if (!isOnCurve(digest)) return encodeAddress(digest);
  }
  throw new Error("Could not derive associated token account.");
}

export interface DepositTxParams {
  payer: string;
  depositAddress: string;
  /** Optional explicit token account returned by MultiHopper; defaults to the depositAddress USDC ATA. */
  depositTokenAccount?: string | undefined;
  usdcMint: string;
  usdcAmountRaw: bigint;
  solAmountLamports: bigint;
  recentBlockhash: string;
  decimals?: number;
}

export interface CompiledInstruction {
  programIdIndex: number;
  accountKeyIndexes: number[];
  data: Uint8Array;
}

export interface VersionedMessageV0 {
  readonly version: 0;
  readonly header: {
    numRequiredSignatures: number;
    numReadonlySignedAccounts: number;
    numReadonlyUnsignedAccounts: number;
  };
  readonly staticAccountKeys: string[];
  readonly recentBlockhash: string;
  readonly compiledInstructions: CompiledInstruction[];
  readonly addressTableLookups: readonly never[];
  serialize(): Uint8Array;
}

export interface DepositTxSummary {
  payer: string;
  depositAddress: string;
  payerUsdcAta: string;
  depositUsdcAta: string;
  usdcMint: string;
  usdcAmountRaw: string;
  solAmountLamports: string;
  createsDestinationAta: boolean;
  instructionCount: number;
  byteLength: number;
}

/**
 * Solana v0 VersionedTransaction-compatible deposit transaction.
 * Phantom and other modern Solana wallets check `"version" in tx` and call `tx.serialize()`.
 */
export interface SolanaDepositTransaction {
  readonly version: 0;
  readonly signatures: Uint8Array[];
  readonly message: VersionedMessageV0;
  readonly summary: DepositTxSummary;
  serialize(): Uint8Array;
  toBase58(): string;
}

interface AccountMeta {
  address: string;
  isSigner: boolean;
  isWritable: boolean;
}

interface RawInstruction {
  programId: string;
  keys: AccountMeta[];
  data: Uint8Array;
}

/**
 * Builds one unsigned Solana v0 transaction that funds a MultiHopper v2 deposit address with:
 * 1) SOL for hop, network and screening fees (SystemProgram.Transfer), when solAmountLamports > 0
 * 2) Idempotent USDC ATA creation for the deposit address, when targeting its canonical ATA
 * 3) SPL Token TransferChecked for the exact USDC amount (delivered + 0.5% routing fee)
 */
export async function buildMultiHopperDepositTx(params: DepositTxParams): Promise<SolanaDepositTransaction> {
  const { payer, depositAddress, depositTokenAccount, usdcMint, usdcAmountRaw, solAmountLamports, recentBlockhash } = params;
  const decimals = params.decimals ?? USDC_DECIMALS;

  if (!isPayerWallet(payer)) throw new Error("Payer must be a valid Solana wallet address.");
  if (!isSolanaAddress(depositAddress)) throw new Error("Deposit address must be a valid Solana address.");
  if (payer === depositAddress) throw new Error("Deposit address cannot equal the payer wallet.");
  if (!isSolanaAddress(usdcMint)) throw new Error("USDC mint must be a valid Solana address.");
  if (depositTokenAccount !== undefined && !isSolanaAddress(depositTokenAccount)) {
    throw new Error("Deposit token account must be a valid Solana address.");
  }
  const blockhashBytes = decodeAddress(recentBlockhash);
  if (!blockhashBytes) throw new Error("Recent blockhash must be a valid 32-byte Base58 string.");
  if (usdcAmountRaw <= 0n || usdcAmountRaw > 0xffff_ffff_ffff_ffffn) throw new Error("USDC amount must be a positive u64.");
  if (solAmountLamports < 0n || solAmountLamports > 0xffff_ffff_ffff_ffffn) throw new Error("SOL amount must be a non-negative u64.");
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error("Invalid token decimals.");

  const payerUsdcAta = await findAssociatedTokenAddress(payer, usdcMint);
  const derivedDepositAta = await findAssociatedTokenAddress(depositAddress, usdcMint);
  const depositUsdcAta = depositTokenAccount ?? derivedDepositAta;
  const createsDestinationAta = depositUsdcAta === derivedDepositAta;

  const instructions: RawInstruction[] = [];

  if (solAmountLamports > 0n) {
    // SystemInstruction::Transfer = u32le(2) || u64le(lamports)
    const data = new Uint8Array(12);
    const view = new DataView(data.buffer);
    view.setUint32(0, 2, true);
    view.setBigUint64(4, solAmountLamports, true);
    instructions.push({
      programId: SYSTEM_PROGRAM,
      keys: [
        { address: payer, isSigner: true, isWritable: true },
        { address: depositAddress, isSigner: false, isWritable: true },
      ],
      data,
    });
  }

  if (createsDestinationAta) {
    // AssociatedTokenAccountInstruction::CreateIdempotent = u8(1)
    instructions.push({
      programId: ASSOCIATED_TOKEN_PROGRAM,
      keys: [
        { address: payer, isSigner: true, isWritable: true },
        { address: depositUsdcAta, isSigner: false, isWritable: true },
        { address: depositAddress, isSigner: false, isWritable: false },
        { address: usdcMint, isSigner: false, isWritable: false },
        { address: SYSTEM_PROGRAM, isSigner: false, isWritable: false },
        { address: TOKEN_PROGRAM, isSigner: false, isWritable: false },
      ],
      data: new Uint8Array([1]),
    });
  }

  // TokenInstruction::TransferChecked = u8(12) || u64le(amount) || u8(decimals)
  const transferData = new Uint8Array(10);
  const transferView = new DataView(transferData.buffer);
  transferView.setUint8(0, 12);
  transferView.setBigUint64(1, usdcAmountRaw, true);
  transferView.setUint8(9, decimals);
  instructions.push({
    programId: TOKEN_PROGRAM,
    keys: [
      { address: payerUsdcAta, isSigner: false, isWritable: true },
      { address: usdcMint, isSigner: false, isWritable: false },
      { address: depositUsdcAta, isSigner: false, isWritable: true },
      { address: payer, isSigner: true, isWritable: false },
    ],
    data: transferData,
  });

  const message = compileV0Message(payer, recentBlockhash, blockhashBytes, instructions);
  const messageBytes = message.serialize();
  const signatures = [new Uint8Array(64)];
  const wire = concatBytes([encodeCompactU16(signatures.length), ...signatures, messageBytes]);
  if (wire.length > MAX_SOLANA_TX_BYTES) {
    throw new Error(`Serialized transaction is ${wire.length} bytes, over Solana's ${MAX_SOLANA_TX_BYTES}-byte limit.`);
  }

  const summary: DepositTxSummary = {
    payer,
    depositAddress,
    payerUsdcAta,
    depositUsdcAta,
    usdcMint,
    usdcAmountRaw: usdcAmountRaw.toString(),
    solAmountLamports: solAmountLamports.toString(),
    createsDestinationAta,
    instructionCount: instructions.length,
    byteLength: wire.length,
  };

  return {
    version: 0,
    signatures,
    message,
    summary,
    serialize: () => new Uint8Array(wire),
    toBase58: () => encodeBase58(wire),
  };
}

function compileV0Message(
  payer: string,
  recentBlockhash: string,
  blockhashBytes: Uint8Array,
  instructions: readonly RawInstruction[],
): VersionedMessageV0 {
  const privileges = new Map<string, { isSigner: boolean; isWritable: boolean }>();
  const add = (address: string, isSigner: boolean, isWritable: boolean) => {
    const existing = privileges.get(address);
    if (existing) {
      existing.isSigner ||= isSigner;
      existing.isWritable ||= isWritable;
    } else {
      privileges.set(address, { isSigner, isWritable });
    }
  };

  // Fee payer is always writable signer at index 0.
  add(payer, true, true);
  for (const ix of instructions) {
    for (const key of ix.keys) add(key.address, key.isSigner, key.isWritable);
    add(ix.programId, false, false);
  }

  const writableSigners: string[] = [payer];
  const readonlySigners: string[] = [];
  const writableNonSigners: string[] = [];
  const readonlyNonSigners: string[] = [];

  for (const [address, meta] of privileges) {
    if (address === payer) continue;
    if (meta.isSigner && meta.isWritable) writableSigners.push(address);
    else if (meta.isSigner) readonlySigners.push(address);
    else if (meta.isWritable) writableNonSigners.push(address);
    else readonlyNonSigners.push(address);
  }

  const staticAccountKeys = [...writableSigners, ...readonlySigners, ...writableNonSigners, ...readonlyNonSigners];
  const indexOf = new Map(staticAccountKeys.map((address, index) => [address, index]));
  const header = {
    numRequiredSignatures: writableSigners.length + readonlySigners.length,
    numReadonlySignedAccounts: readonlySigners.length,
    numReadonlyUnsignedAccounts: readonlyNonSigners.length,
  };

  const compiledInstructions: CompiledInstruction[] = instructions.map((ix) => ({
    programIdIndex: indexOf.get(ix.programId) ?? 0,
    accountKeyIndexes: ix.keys.map((key) => indexOf.get(key.address) ?? 0),
    data: ix.data,
  }));

  const parts: Uint8Array[] = [
    // v0 message prefix: 0x80 | 0
    new Uint8Array([0x80, header.numRequiredSignatures, header.numReadonlySignedAccounts, header.numReadonlyUnsignedAccounts]),
    encodeCompactU16(staticAccountKeys.length),
    ...staticAccountKeys.map((address) => requireAddressBytes(address, "account key")),
    blockhashBytes,
    encodeCompactU16(compiledInstructions.length),
    ...compiledInstructions.map((ix) =>
      concatBytes([
        new Uint8Array([ix.programIdIndex]),
        encodeCompactU16(ix.accountKeyIndexes.length),
        new Uint8Array(ix.accountKeyIndexes),
        encodeCompactU16(ix.data.length),
        ix.data,
      ]),
    ),
    // 0 address table lookups
    encodeCompactU16(0),
  ];
  const serialized = concatBytes(parts);

  return {
    version: 0,
    header,
    staticAccountKeys,
    recentBlockhash,
    compiledInstructions,
    addressTableLookups: [],
    serialize: () => new Uint8Array(serialized),
  };
}

function requireAddressBytes(address: string, label: string): Uint8Array {
  const bytes = decodeAddress(address);
  if (!bytes) throw new Error(`Invalid Solana ${label} address.`);
  return bytes;
}

function encodeCompactU16(value: number): Uint8Array {
  const bytes: number[] = [];
  let rem = value;
  for (;;) {
    let elem = rem & 0x7f;
    rem >>= 7;
    if (rem === 0) {
      bytes.push(elem);
      break;
    }
    elem |= 0x80;
    bytes.push(elem);
  }
  return new Uint8Array(bytes);
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}
