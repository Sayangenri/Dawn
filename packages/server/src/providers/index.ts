import { HOME_CHAIN } from "@dawn/core";
import type { ProviderId } from "@dawn/core";
import { flashProvider } from "./flash";
import { jupiterProvider } from "./jupiter";
import { lifiProvider } from "./lifi";
import { paperProvider } from "./paper";
import type { RouteProvider, RouteRequest } from "./types";

export const PROVIDERS: Record<ProviderId, RouteProvider> = {
  jupiter: jupiterProvider,
  flash: flashProvider,
  lifi: lifiProvider,
  paper: paperProvider,
};

/**
 * Solana tokens: Jupiter against Flash, both settling in the wallet's Solana USDC. Tokens on other chains: Flash
 * bridges from Solana USDC and back, with LI.FI as the fallback.
 */
export function providersFor(req: RouteRequest): RouteProvider[] {
  // Solana-to-Solana trades go through Jupiter only. It already routes across every Solana DEX, the fee payer covers
  // it, and it never asks for a spending approval. Flash's Solana setup asks for an unlimited USDC delegation, which
  // the server won't sign, so racing it here only ever made the trade fail.
  const order: ProviderId[] = req.chain === HOME_CHAIN && !req.contra ? ["jupiter"] : ["flash", "lifi"];
  return order.map((id) => PROVIDERS[id]).filter((p) => p.enabled() && p.supports(req));
}

export function providerAvailability(): Record<ProviderId, boolean> {
  return {
    jupiter: jupiterProvider.enabled(),
    flash: flashProvider.enabled(),
    lifi: lifiProvider.enabled(),
    paper: false,
  };
}

export * from "./types";
export * from "./flash";
export * from "./jupiter";
export * from "./lifi";
export * from "./paper";
