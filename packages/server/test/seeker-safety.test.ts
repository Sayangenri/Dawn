import { describe, expect, it } from "vitest";
import { assertSolanaAddress, safetyChecks } from "../src/seeker";

describe("Seeker scan safety checks", () => {
  it("passes a fixed-supply, widely held, liquid, older token", () => {
    const r = safetyChecks({
      info: { gt_score: 80, mint_authority: "no", freeze_authority: "no", is_honeypot: "no", holders: { count: 50_000, distribution_percentage: { top_10: "20" } } },
      liquidityUsd: 2_000_000,
      ageHours: 24 * 90,
      isMajor: false,
    });
    expect(r.verdict).toBe("looks_ok");
    expect(r.checks.every((c) => c.status === "good")).toBe(true);
  });

  it("flags a mintable, brand-new, thin token as high risk", () => {
    const r = safetyChecks({
      info: { gt_score: 20, mint_authority: "yes", freeze_authority: "yes", holders: { count: 40, distribution_percentage: { top_10: "92" } } },
      liquidityUsd: 3_000,
      ageHours: 2,
      isMajor: false,
    });
    expect(r.verdict).toBe("high_risk");
    expect(r.checks.find((c) => c.label === "Supply can grow")?.status).toBe("bad");
    expect(r.checks.find((c) => c.label === "Brand new")?.status).toBe("bad");
  });

  it("says when CoinGecko has no info rather than guessing", () => {
    const r = safetyChecks({ info: null, liquidityUsd: null, ageHours: null, isMajor: false });
    expect(r.checks.map((c) => c.status)).toEqual(["unknown", "unknown"]);
    expect(r.score).toBeNull();
  });

  it("rejects anything that isn't a Solana address", () => {
    expect(() => assertSolanaAddress("0xabc")).toThrow();
    expect(assertSolanaAddress("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263")).toBe("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263");
  });
});
