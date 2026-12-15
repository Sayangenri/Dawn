import { SOLANA_PROGRAMS } from "@dawn/core";
import { describe, expect, it } from "vitest";
import type { DecodedTransaction } from "../src/solana";
import { evaluateDecoded, evaluateMessage, type PolicyRule } from "../src/trading/policy-eval";
import { MAX_PAYER_REFUND_LAMPORTS, solanaRules } from "../src/trading/policy";

const TAKER = "3Y7X2wjhnHbaYPsxbK7WHRvKkXCHQRRRM9Z88XGk2tb3";
const PAYER = "4e1y9WB2DFAxQqGCxuX4zA32fo4XBR1uFM8U5ULQY1sF";
const STRANGER = "AK9funqez7KXpf5MQb7ygvmPtw7AuukLX84cadtwyccV";
const ACCOUNT = "8Kttn5g23DGQUiufb8B8x5uqqPspLPbwkALLUuoCw7yq";
const KEYS = [TAKER, PAYER, STRANGER, ACCOUNT, SOLANA_PROGRAMS.system, SOLANA_PROGRAMS.token, SOLANA_PROGRAMS.jupiterV6];
const rules = solanaRules({ payer: PAYER }) as unknown as PolicyRule[];

const solTransfer = (to: number, lamports: bigint) => {
  const data = new Uint8Array(12);
  new DataView(data.buffer).setUint32(0, 2, true);
  new DataView(data.buffer).setBigUint64(4, lamports, true);
  return { programId: SOLANA_PROGRAMS.system, accountIndexes: [0, to], data };
};
const token = (tag: number, accounts: number[]) => ({ programId: SOLANA_PROGRAMS.token, accountIndexes: accounts, data: Uint8Array.of(tag, 0, 0, 0, 0, 0, 0, 0, 0) });
const jupiter = { programId: SOLANA_PROGRAMS.jupiterV6, accountIndexes: [], data: Uint8Array.of(187) };
const tx = (...instructions: Array<{ programId: string; accountIndexes: number[]; data: Uint8Array }>) => ({ staticAccounts: KEYS, instructions }) as unknown as DecodedTransaction;

describe("local model of Privy's Solana policy", () => {
  it("passes a Jupiter sell that repays the payer and closes the emptied account", () => {
    const sell = tx(jupiter, solTransfer(1, 754_475n), token(9, [3, 0, 0]));
    expect(evaluateDecoded(rules, "signTransaction", sell)).toEqual({ allowed: true, reason: null });
  });

  it("refuses SOL to anyone but the payer, and any SOL over the cap", () => {
    expect(evaluateDecoded(rules, "signTransaction", tx(jupiter, solTransfer(2, 1_000n))).reason).toMatch(/no ALLOW/);
    expect(evaluateDecoded(rules, "signTransaction", tx(jupiter, solTransfer(1, MAX_PAYER_REFUND_LAMPORTS + 1n))).reason).toMatch(/DENY "No large SOL sends/);
  });

  it("refuses direct token transfers and authority changes", () => {
    expect(evaluateDecoded(rules, "signTransaction", tx(jupiter, token(3, [3, 2, 0]))).reason).toMatch(/DENY "No direct token moves/);
    expect(evaluateDecoded(rules, "signTransaction", tx(jupiter, token(6, [3, 0]))).reason).toMatch(/DENY "No direct token moves/);
  });

  it("refuses programs outside the list", () => {
    const unknown = { programId: STRANGER, accountIndexes: [], data: Uint8Array.of(1) };
    expect(evaluateDecoded(rules, "signTransaction", tx(unknown)).reason).toMatch(/no ALLOW/);
  });

  it("applies only the rules for the signing method used", () => {
    expect(evaluateDecoded(rules, "signMessage", tx(jupiter)).allowed).toBe(false);
  });

  it("signs only the messages the app sends", () => {
    expect(evaluateMessage(rules, "DFS|order").allowed).toBe(true);
    expect(evaluateMessage(rules, '{"data":{"symbol":"BTC"},"expiry_window":5000,"timestamp":1,"type":"bind_agent_wallet"}').allowed).toBe(false);
    expect(evaluateMessage(rules, '{"data":{"symbol":"BTC"},"expiry_window":5000,"timestamp":1,"type":"create_market_order"}').allowed).toBe(true);
  });
});
