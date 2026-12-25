import { describe, expect, it } from "vitest";
import {
  ASSOCIATED_TOKEN_PROGRAM,
  SYSTEM_PROGRAM,
  TOKEN_PROGRAM,
  USDC_MINT,
  buildMultiHopperDepositTx,
  decodeAddress,
  decodeBase58,
  encodeBase58,
  findAssociatedTokenAddress,
} from "../src/index.ts";

const PAYER = "FCqVSjGESE8BWF2wyzReuyjffycGWHEfkBrhKib6F1Wt";
const DEPOSIT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const BLOCKHASH = "41QEAxCXDR2Pds5MxYk18raMPhUS5tbPezDtbB99GGSx";

describe("base58", () => {
  it("round-trips bytes including leading zeros", () => {
    const raw = new Uint8Array([0, 0, 1, 2, 3, 255, 0, 42]);
    const encoded = encodeBase58(raw);
    expect(encoded.startsWith("11")).toBe(true);
    expect(decodeBase58(encoded)).toEqual(raw);
  });

  it("returns null for invalid base58 characters", () => {
    expect(decodeBase58("")).toBeNull();
    expect(decodeBase58("0OIl")).toBeNull();
  });
});

describe("associated token account derivation", () => {
  it("matches canonical Solana mainnet USDC ATAs", async () => {
    expect(await findAssociatedTokenAddress(PAYER, USDC_MINT)).toBe("7HJA9Hj2o5j4CSnJzXGE9FNukptR6T9KY2CEXu15jPof");
    expect(await findAssociatedTokenAddress(DEPOSIT, USDC_MINT)).toBe("F4YA4H7HeXLCvjLRKdh56FgE4cyHpPqLP1VCM6fEqEmX");
  });
});

describe("buildMultiHopperDepositTx", () => {
  it("builds a Solana v0 transaction with SOL transfer, idempotent ATA create and USDC TransferChecked", async () => {
    const tx = await buildMultiHopperDepositTx({
      payer: PAYER,
      depositAddress: DEPOSIT,
      usdcMint: USDC_MINT,
      usdcAmountRaw: 10_050_000n,
      solAmountLamports: 6_000_000n,
      recentBlockhash: BLOCKHASH,
    });

    expect(tx.version).toBe(0);
    expect(tx.signatures).toHaveLength(1);
    expect(tx.signatures[0]).toHaveLength(64);
    expect(tx.summary).toMatchObject({
      payer: PAYER,
      depositAddress: DEPOSIT,
      payerUsdcAta: "7HJA9Hj2o5j4CSnJzXGE9FNukptR6T9KY2CEXu15jPof",
      depositUsdcAta: "F4YA4H7HeXLCvjLRKdh56FgE4cyHpPqLP1VCM6fEqEmX",
      usdcMint: USDC_MINT,
      usdcAmountRaw: "10050000",
      solAmountLamports: "6000000",
      createsDestinationAta: true,
      instructionCount: 3,
    });

    // Wire format: 1 signature (0x01) + 64 zero bytes + v0 prefix (0x80) + header
    const wire = tx.serialize();
    expect(wire.length).toBe(tx.summary.byteLength);
    expect(wire.length).toBeLessThan(1232);
    expect(wire[0]).toBe(1);
    expect(wire[65]).toBe(0x80);
    expect(wire[66]).toBe(1); // numRequiredSignatures
    expect(wire[67]).toBe(0); // numReadonlySignedAccounts
    expect(wire.at(-1)).toBe(0); // 0 addressTableLookups
    expect(decodeBase58(tx.toBase58())).toEqual(wire);

    // Payer is always staticAccountKeys[0]
    expect(tx.message.staticAccountKeys[0]).toBe(PAYER);
    expect(tx.message.compiledInstructions).toHaveLength(3);

    const [solIx, ataIx, tokenIx] = tx.message.compiledInstructions;
    expect(tx.message.staticAccountKeys[solIx!.programIdIndex]).toBe(SYSTEM_PROGRAM);
    expect(new DataView(solIx!.data.buffer).getUint32(0, true)).toBe(2);
    expect(new DataView(solIx!.data.buffer).getBigUint64(4, true)).toBe(6_000_000n);

    expect(tx.message.staticAccountKeys[ataIx!.programIdIndex]).toBe(ASSOCIATED_TOKEN_PROGRAM);
    expect([...ataIx!.data]).toEqual([1]);

    expect(tx.message.staticAccountKeys[tokenIx!.programIdIndex]).toBe(TOKEN_PROGRAM);
    expect(tokenIx!.data[0]).toBe(12); // TransferChecked
    expect(new DataView(tokenIx!.data.buffer).getBigUint64(1, true)).toBe(10_050_000n);
    expect(tokenIx!.data[9]).toBe(6);

    // Blockhash bytes appear verbatim in the serialized message
    const blockhashBytes = decodeAddress(BLOCKHASH)!;
    const messageBytes = tx.message.serialize();
    const joined = Buffer.from(messageBytes).indexOf(Buffer.from(blockhashBytes));
    expect(joined).toBeGreaterThan(0);
  });

  it("omits SOL transfer when solAmountLamports is 0 and skips ATA create for a custom deposit token account", async () => {
    const customTokenAccount = "7HJA9Hj2o5j4CSnJzXGE9FNukptR6T9KY2CEXu15jPof";
    const tx = await buildMultiHopperDepositTx({
      payer: PAYER,
      depositAddress: DEPOSIT,
      depositTokenAccount: customTokenAccount,
      usdcMint: USDC_MINT,
      usdcAmountRaw: 5_000_000n,
      solAmountLamports: 0n,
      recentBlockhash: BLOCKHASH,
    });
    expect(tx.summary.createsDestinationAta).toBe(false);
    expect(tx.summary.depositUsdcAta).toBe(customTokenAccount);
    expect(tx.summary.instructionCount).toBe(1);
    expect(tx.message.compiledInstructions).toHaveLength(1);
  });

  it("refuses invalid addresses, self-deposits, zero USDC and bad blockhashes", async () => {
    const base = {
      payer: PAYER,
      depositAddress: DEPOSIT,
      usdcMint: USDC_MINT,
      usdcAmountRaw: 1_000_000n,
      solAmountLamports: 1_000n,
      recentBlockhash: BLOCKHASH,
    };
    await expect(buildMultiHopperDepositTx({ ...base, payer: "not-a-wallet" })).rejects.toThrow("Payer");
    await expect(buildMultiHopperDepositTx({ ...base, depositAddress: PAYER })).rejects.toThrow("cannot equal");
    await expect(buildMultiHopperDepositTx({ ...base, usdcAmountRaw: 0n })).rejects.toThrow("positive u64");
    await expect(buildMultiHopperDepositTx({ ...base, solAmountLamports: -1n })).rejects.toThrow("non-negative");
    await expect(buildMultiHopperDepositTx({ ...base, recentBlockhash: "short" })).rejects.toThrow("blockhash");
  });
});
