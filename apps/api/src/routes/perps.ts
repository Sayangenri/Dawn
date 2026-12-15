import {
  perpCloseSchema,
  perpMarginSchema,
  perpOpenSchema,
  perpSymbolSchema,
  perpTpSlSchema,
  perpTransferSchema,
  perpWithdrawSchema,
} from "@dawn/core";
import {
  badRequest,
  closePerp,
  depositPerpBalance,
  listPerps,
  notFound,
  openPerp,
  perpAccount,
  perpCandles,
  perpMarket,
  perpMarkets,
  updatePerpMargin,
  updatePerpTpSl,
  withdrawPerpBalance,
} from "@dawn/server";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireTrader, requireUser } from "../auth";

const assetClasses = [
  "crypto",
  "equity",
  "fx",
  "metal",
  "commodity",
  "index",
  "other",
] as const;

/** Perpetuals on Pacifica, on Solana. Markets are public; positions and the margin account belong to the signed-in person. */
export async function registerPerpRoutes(app: FastifyInstance) {
  app.get("/v1/perps/markets", async (req) => {
    const q = z
      .object({
        assetClass: z.enum(assetClasses).optional(),
        q: z.string().max(40).optional(),
      })
      .parse(req.query);
    return {
      items: await perpMarkets({ assetClass: q.assetClass, query: q.q }),
    };
  });

  app.get("/v1/perps/markets/:symbol", async (req) => {
    const { symbol } = z.object({ symbol: perpSymbolSchema }).parse(req.params);
    const market = await perpMarket(symbol);
    if (!market) throw notFound("That market");
    return market;
  });

  app.get("/v1/perps/markets/:symbol/candles", async (req) => {
    const { symbol } = z.object({ symbol: perpSymbolSchema }).parse(req.params);
    const { tf } = z
      .object({
        tf: z.enum(["1m", "5m", "15m", "1h", "4h", "1d"]).default("15m"),
      })
      .parse(req.query);
    return { items: await perpCandles(symbol, tf) };
  });

  app.get("/v1/perps/account", async (req) => {
    const user = await requireUser(req);
    return perpAccount(user.id);
  });

  app.post(
    "/v1/perps/account/withdraw",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req) => {
      const user = await requireTrader(req);
      return withdrawPerpBalance(user.id, perpWithdrawSchema.parse(req.body));
    },
  );

  app.post(
    "/v1/perps/account/deposit",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req) => {
      const user = await requireTrader(req);
      return depositPerpBalance(user.id, perpTransferSchema.parse(req.body));
    },
  );

  app.get("/v1/perps/positions", async (req) => {
    const user = await requireUser(req);
    const { status } = z
      .object({ status: z.enum(["open", "closed"]).optional() })
      .parse(req.query);
    return { items: await listPerps(user.id, { status }) };
  });

  app.post(
    "/v1/perps/positions",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (req) => {
      const user = await requireTrader(req);
      return openPerp(user.id, perpOpenSchema.parse(req.body));
    },
  );

  app.post(
    "/v1/perps/positions/:id/close",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req) => {
      const user = await requireUser(req);
      const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
      const { percent } = perpCloseSchema.parse(req.body ?? {});
      return closePerp(user.id, id, percent);
    },
  );

  app.put("/v1/perps/positions/:id/tpsl", async (req) => {
    const user = await requireUser(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return updatePerpTpSl(user.id, id, perpTpSlSchema.parse(req.body));
  });

  app.post("/v1/perps/positions/:id/margin", async (req) => {
    const user = await requireTrader(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const body = perpMarginSchema.parse(req.body);
    if (!body.amountUsd) throw badRequest("invalid_amount", "Enter an amount.");
    return updatePerpMargin(user.id, id, body.action, body.amountUsd);
  });
}
