import {
  LENDING_MIN_HEALTH,
  PACIFICA_SIGNED_TYPES,
  SOLANA_PROGRAMS,
  SOLANA_USDC,
  fromKaminoSf,
  lendingHealthFactor,
  lendingMaxBorrow,
  lendingMaxCollateralOut,
  pacificaAssetClass,
  roundToLot,
  roundToTick,
} from "@dawn/core";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgres://localhost/unused";
  process.env.REDIS_URL ??= "redis://localhost:6379/15";
});

const { agentSolanaRules, MAX_PAYER_REFUND_LAMPORTS, pacificaMessageSuffix, PRIVY_SYSTEM_INSTRUCTIONS, solanaRules, SOLANA_ALLOWED_PROGRAMS } = await import("../src/trading/policy");
const { pacificaMessage } = await import("../src/perps/pacifica");

type Rule = ReturnType<typeof solanaRules>[number];
const conditionValues = (rule: Rule | undefined) => (rule?.conditions ?? []).map((c) => c.value);

describe("Kamino numbers", () => {
  it("reads scaled fractions, which carry 60 fractional bits", () => {
    expect(fromKaminoSf(1n << 60n)).toBe(1);
    expect(fromKaminoSf((3n << 60n) + (1n << 59n))).toBe(3.5);
    expect(fromKaminoSf("0")).toBe(0);
    expect(fromKaminoSf("")).toBe(0);
    // $1.5m of collateral, the size a whale obligation shows, without losing the cents.
    expect(fromKaminoSf((1_500_000n << 60n) + (1n << 58n))).toBeCloseTo(1_500_000.25, 6);
  });

  it("has no health factor without debt, and liquidation limit over debt with it", () => {
    expect(lendingHealthFactor(1000, 0)).toBeNull();
    expect(lendingHealthFactor(1000, 500)).toBe(2);
  });

  it("borrows no further than Kamino's limit or the app's health floor, whichever is tighter", () => {
    // $1,000 of collateral at 50% max LTV and 60% liquidation LTV.
    expect(lendingMaxBorrow(500, 600, 0)).toBeCloseTo(Math.min(500, 600 / LENDING_MIN_HEALTH), 6);
    expect(lendingMaxBorrow(500, 600, 480)).toBe(0);
    expect(lendingMaxBorrow(500, 600, 600)).toBe(0);
  });

  it("lets all collateral out with no debt, and keeps health at the floor with some", () => {
    const totals = { borrowLimitUsd: 500, liquidationLimitUsd: 600, borrowedUsd: 200 };
    expect(lendingMaxCollateralOut(10, 100, 0.5, 0.6, { ...totals, borrowedUsd: 0 })).toBe(10);
    const out = lendingMaxCollateralOut(10, 100, 0.5, 0.6, totals);
    const after = { liq: 600 - out * 100 * 0.6, limit: 500 - out * 100 * 0.5 };
    expect(after.liq / 200).toBeGreaterThanOrEqual(LENDING_MIN_HEALTH - 1e-9);
    expect(after.limit).toBeGreaterThanOrEqual(200 - 1e-9);
    expect(lendingMaxCollateralOut(10, 0, 0.5, 0.6, totals)).toBe(0);
  });
});

describe("Pacifica requests", () => {
  it("signs canonical JSON: keys sorted at every level, no spaces", () => {
    const message = pacificaMessage("create_market_order", { symbol: "BTC", side: "bid", amount: "0.001", reduce_only: false, slippage_percent: "1" }, 1_765_000_000_000, 5_000);
    expect(message).toBe('{"data":{"amount":"0.001","reduce_only":false,"side":"bid","slippage_percent":"1","symbol":"BTC"},"expiry_window":5000,"timestamp":1765000000000,"type":"create_market_order"}');
  });

  it("ends every message with its type, which the signing policy checks", () => {
    for (const type of PACIFICA_SIGNED_TYPES) expect(pacificaMessage(type, { a: { z: 1, b: 2 } }, 1, 1).endsWith(pacificaMessageSuffix(type))).toBe(true);
  });

  it("rounds sizes down to the lot and prices to the tick, with no float drift", () => {
    expect(roundToLot("0.30000000000000004", "0.1")).toBe("0.3");
    expect(roundToLot(0.0199, "0.01")).toBe("0.01");
    expect(roundToLot(0.009, "0.01")).toBe("0");
    expect(roundToLot(5, "1")).toBe("5");
    expect(roundToTick(101.37, "0.5", "down")).toBe("101.0");
    expect(roundToTick(101.37, "0.5", "up")).toBe("101.5");
    expect(roundToTick(101.37, "0.01")).toBe("101.37");
  });

  it("sorts symbols into the app's asset classes", () => {
    expect(pacificaAssetClass("NVDA")).toBe("equity");
    expect(pacificaAssetClass("XAU")).toBe("metal");
    expect(pacificaAssetClass("EURUSD")).toBe("fx");
    expect(pacificaAssetClass("kPEPE")).toBe("crypto");
  });
});

describe("Solana signing policy", () => {
  it("lets a person's wallet reach every venue, and never move tokens or SOL directly", () => {
    const rules = solanaRules();
    const programs = conditionValues(rules.find((r) => r.name.startsWith("Known programs")))[0] as string[];
    for (const p of [SOLANA_PROGRAMS.jupiterV6, SOLANA_PROGRAMS.kaminoLend, SOLANA_PROGRAMS.jupiterLend, SOLANA_PROGRAMS.pacifica, SOLANA_PROGRAMS.token, SOLANA_PROGRAMS.token2022]) expect(programs).toContain(p);
    expect(programs).not.toContain(SOLANA_PROGRAMS.system);
    const denied = conditionValues(rules.find((r) => r.name.startsWith("No direct token moves")))[0] as string[];
    expect(denied).toEqual(expect.arrayContaining(["Transfer", "TransferChecked", "Burn", "SetAuthority"]));
    // Swaps close temporary and emptied accounts, so closing isn't denied; the server checks where the rent goes.
    expect(denied).not.toContain("CloseAccount");
    expect(rules.some((r) => r.name.startsWith("USDC to owner"))).toBe(false);
  });

  it("gives an agent's wallet exactly one way out: USDC, to its owner's USDC account", () => {
    const owner = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
    const rules = agentSolanaRules(owner);
    const programs = conditionValues(rules.find((r) => r.name.startsWith("Known programs")))[0] as string[];
    // The token programs aren't allowed wholesale for an agent, or any transfer would pass.
    expect(programs).not.toContain(SOLANA_PROGRAMS.token);
    expect(programs).not.toContain(SOLANA_PROGRAMS.token2022);
    expect(programs.length).toBe(SOLANA_ALLOWED_PROGRAMS.length - 2);
    const way = rules.filter((r) => r.name.startsWith("USDC to owner"));
    expect(way.length).toBe(2);
    for (const rule of way) {
      expect(rule.action).toBe("ALLOW");
      // All three conditions sit in one rule, so they must all hold at once.
      expect(rule.conditions).toEqual([
        expect.objectContaining({ field: "instructionName", operator: "eq", value: "TransferChecked" }),
        expect.objectContaining({ field: "TransferChecked.destination", operator: "eq", value: owner }),
        expect.objectContaining({ field: "TransferChecked.mint", operator: "eq", value: SOLANA_USDC }),
      ]);
    }
    const denied = conditionValues(rules.find((r) => r.name.startsWith("No direct token moves")))[0] as string[];
    expect(denied).not.toContain("TransferChecked");
    expect(denied).toContain("Transfer");
  });

  it("allows one SOL transfer: a capped fee repayment to the app's own payer", () => {
    const payer = "4e1y9WB2DFAxQqGCxuX4zA32fo4XBR1uFM8U5ULQY1sF";
    for (const rules of [solanaRules({ payer }), agentSolanaRules("owner-usdc-account", payer)]) {
      const allow = rules.filter((r) => r.name.startsWith("Repay fee payer"));
      expect(allow.length).toBe(2);
      for (const rule of allow) {
        expect(rule.action).toBe("ALLOW");
        expect(rule.conditions).toEqual([
          expect.objectContaining({ field: "instructionName", operator: "eq", value: "Transfer" }),
          expect.objectContaining({ field: "Transfer.to", operator: "eq", value: payer }),
          expect.objectContaining({ field: "Transfer.lamports", operator: "lte", value: MAX_PAYER_REFUND_LAMPORTS.toString() }),
        ]);
      }
      const deny = rules.filter((r) => r.name.startsWith("No large SOL sends"));
      expect(deny.length).toBe(2);
      for (const rule of deny) {
        expect(rule.action).toBe("DENY");
        expect(rule.conditions).toEqual([
          expect.objectContaining({ field: "instructionName", operator: "eq", value: "Transfer" }),
          expect.objectContaining({ field: "Transfer.lamports", operator: "gt", value: MAX_PAYER_REFUND_LAMPORTS.toString() }),
        ]);
      }
    }
    // Without a payer there's no ALLOW for any SOL transfer at all, so Privy refuses every one.
    expect(solanaRules().some((r) => r.name.startsWith("Repay fee payer"))).toBe(false);
  });

  it("keeps every rule name under Privy's 50-character limit", () => {
    const payer = "4e1y9WB2DFAxQqGCxuX4zA32fo4XBR1uFM8U5ULQY1sF";
    for (const rules of [solanaRules({ payer }), agentSolanaRules("owner-usdc-account", payer)]) {
      for (const rule of rules) expect(rule.name.length, rule.name).toBeLessThan(50);
    }
  });

  it("names System Program instructions only as Privy spells them, for people and agents", () => {
    const accepted: readonly string[] = PRIVY_SYSTEM_INSTRUCTIONS;
    for (const rules of [solanaRules(), agentSolanaRules("owner-usdc-account")]) {
      const names = rules.flatMap((r) =>
        (r.conditions as Array<{ field_source: string; field: string; value: unknown }>)
          .filter((c) => c.field_source === "solana_system_program_instruction" && c.field === "instructionName")
          .flatMap((c) => (Array.isArray(c.value) ? c.value : [c.value]) as string[]),
      );
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) expect(accepted, name).toContain(name);
    }
  });

  it("signs only the Pacifica request types the app sends", () => {
    const rules = solanaRules().filter((r) => r.name.startsWith("Sign Pacifica"));
    expect(rules.map((r) => r.name.replace("Sign Pacifica ", "")).sort()).toEqual([...PACIFICA_SIGNED_TYPES].sort());
    for (const r of rules) expect(r.conditions).toHaveLength(2);
  });
});
