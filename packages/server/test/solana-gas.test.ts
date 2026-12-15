import { describe, expect, it } from "vitest";
import { isSolShortfall, mayBeEmptyPayer } from "../src/trading/solana-gas";

describe("Solana gas top-ups", () => {
  it("tops up a wallet that holds no SOL, which validators report as InvalidAccountForFee", () => {
    expect(mayBeEmptyPayer("InvalidAccountForFee")).toBe(true);
    expect(isSolShortfall("InvalidAccountForFee", [], true)).toBe(true);
  });
  it("doesn't top up for InvalidAccountForFee when the wallet has SOL, since SOL wouldn't fix it", () => {
    expect(isSolShortfall("InvalidAccountForFee", [], false)).toBe(false);
  });
  it("still recognises the other ways a SOL shortfall shows", () => {
    expect(isSolShortfall("InsufficientFundsForFee", [])).toBe(true);
    expect(isSolShortfall({ InstructionError: [0, { Custom: 1 }] }, ["Transfer: insufficient lamports 1000, need 24000000"])).toBe(true);
  });
  it("doesn't top up for a short USDC balance", () => {
    expect(isSolShortfall({ InstructionError: [2, { Custom: 1 }] }, ["Program log: Error: insufficient funds"])).toBe(false);
  });
});
