import { HOME_CHAIN } from "@firstlight/core";
import type { ProviderId } from "@firstlight/core";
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
  const order: ProviderId[] = req.chain === HOME_CHAIN && !req.contra ? ["jupiter", "flash"] : ["flash", "lifi"];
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
