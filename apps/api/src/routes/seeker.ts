import { seekerHome, seekerPortfolio, seekerSwapExecute, seekerSwapOrder, seekerToken } from "@dawn/server";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

/** Public routes for Dawn Scan, the native Seeker app. No account needed: the phone's own wallet signs. */
export async function registerSeekerRoutes(app: FastifyInstance) {
  app.get("/v1/seeker/home", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async () => seekerHome());

  app.get("/v1/seeker/tokens/:mint", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const { mint } = z.object({ mint: z.string().min(32).max(44) }).parse(req.params);
    return seekerToken(mint);
  });

  app.get("/v1/seeker/wallets/:wallet", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req) => {
    const { wallet } = z.object({ wallet: z.string().min(32).max(44) }).parse(req.params);
    return seekerPortfolio(wallet);
  });

  app.post("/v1/seeker/swap/order", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const body = z.object({ wallet: z.string(), inputMint: z.string(), outputMint: z.string(), amount: z.string() }).parse(req.body);
    return seekerSwapOrder(body);
  });

  app.post("/v1/seeker/swap/execute", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req) => {
    const body = z.object({ signedTransaction: z.string(), requestId: z.string() }).parse(req.body);
    return seekerSwapExecute(body);
  });
}
