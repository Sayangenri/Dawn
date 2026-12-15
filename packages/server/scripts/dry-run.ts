/**
 * Dry-runs every kind of trade for one wallet without signing or sending anything:
 *   pnpm trade:dryrun <solana wallet address>
 * For each move it builds the real transaction or message the app would sign, then checks it three ways:
 *   app   - the app's own pre-sign checks, including its simulation (Jupiter and Flash only)
 *   sim   - a Solana simulation of the transaction against the wallet as it is now
 *   live  - the Privy policy as it is set up right now
 *   repo  - the policy rules in this checkout, before they're pushed to Privy
 * A move the wallet can't afford still gets its policy checked; its simulation will say so.
 * Nothing here calls Privy's signing endpoints, sends a transaction, or tops a wallet up.
 */
import { CHAINS, KAMINO, LENDING_MARKETS, PACIFICA_SIGNED_TYPES, SOLANA_PROGRAMS, SOLANA_USDC, STOCK_TOKENS, WSOL_MINT, fromBaseUnits } from "@dawn/core";
import { randomUUID } from "node:crypto";
import { env } from "../src/env";
import { fetchJson } from "../src/http";
import { jupiterLendApi } from "../src/lending/markets";
import { planAction } from "../src/lending/service";
import { buildPacificaDeposit, pacificaMessage } from "../src/perps/pacifica";
import { flashProvider, jupiterProvider, type ExecContext, type RouteProvider, type RouteRequest } from "../src/providers";
import { associatedTokenAddress, getAccounts, lamportsOf, simulateTransaction, simulationReason, tokenAccountAmount } from "../src/solana";
import { isSolShortfall, mayBeEmptyPayer } from "../src/trading/solana-gas";
import { evaluateMessage, evaluateSolanaTransaction, type PolicyRule } from "../src/trading/policy-eval";
import { solanaRules } from "../src/trading/policy";
import { privy } from "../src/trading/signer";
import { feePayerAddress } from "../src/trading/solana-gas";

const wallet: string = process.argv[2] ?? "";
if (!wallet) throw new Error("Usage: pnpm trade:dryrun <solana wallet address>");
const EVM_PLACEHOLDER = "0x000000000000000000000000000000000000dEaD";

type Row = { move: string; app: string; sim: string; live: string; repo: string };
const rows: Row[] = [];
const short = (s: string) => s.replace(/\s+/g, " ").slice(0, 140);
const verdict = (v: { allowed: boolean; reason: string | null }) => (v.allowed ? "ok" : `REFUSED: ${v.reason}`);

async function balanceOf(mint: string, program: string = SOLANA_PROGRAMS.token): Promise<bigint> {
  const [account] = await getAccounts([await associatedTokenAddress(wallet, mint, program)]);
  return tokenAccountAmount(account);
}

async function simulate(base64: string): Promise<string> {
  const sim = await simulateTransaction(base64, []);
  if (!sim.err) return "ok";
  // The same test the app runs before sending: a SOL shortfall gets a top-up from the gas wallet, anything else fails.
  const payerEmpty = mayBeEmptyPayer(sim.err) && (await lamportsOf(wallet).catch(() => null)) === 0n;
  if (isSolShortfall(sim.err, sim.logs, payerEmpty)) return `short of SOL, the app tops up first (${short(simulationReason(sim))})`;
  return `fails: ${short(simulationReason(sim))}`;
}

function policyCells(live: PolicyRule[], repo: PolicyRule[], method: string, base64: string) {
  return { live: verdict(evaluateSolanaTransaction(live, method, base64)), repo: verdict(evaluateSolanaTransaction(repo, method, base64)) };
}

function request(side: "buy" | "sell", chain: RouteRequest["chain"], address: string, decimals: number, amount: string): RouteRequest {
  return { side, chain, address, decimals, evmAddress: EVM_PLACEHOLDER, solanaAddress: wallet, priceUsd: "1", notionalUsd: "1", ...(side === "buy" ? { usdcIn: amount } : { qtyIn: amount }) };
}

/** Quotes, then asks the provider for the first thing it wants signed. That runs every pre-sign check, and signs nothing. */
/** Public RPCs rate-limit hard; a short pause between moves keeps the run from tripping them. */
const pause = () => new Promise((r) => setTimeout(r, Number(process.env.DRYRUN_PAUSE_MS ?? 1500)));

async function swap(move: string, provider: RouteProvider, req: RouteRequest, live: PolicyRule[], repo: PolicyRule[]) {
  await pause();
  let quote;
  try {
    quote = await provider.quote(req);
  } catch (err) {
    rows.push({ move, app: `no quote: ${short(err instanceof Error ? err.message : String(err))}`, sim: "-", live: "-", repo: "-" });
    return;
  }
  // The quote's own transaction, checked before the app's checks run, so a refusal there doesn't hide the policy result.
  const raw = quote.raw as { transaction?: string | null };
  const pre = raw?.transaction ? { ...policyCells(live, repo, "signTransaction", raw.transaction), sim: await simulate(raw.transaction) } : null;
  const ctx: ExecContext = { tradeId: randomUUID(), userId: `dry-run-${randomUUID()}`, request: req, quote, completed: [] };
  try {
    const next = await provider.advance(ctx);
    if (!("steps" in next)) {
      rows.push({ move, app: "unexpected: already done", sim: "-", live: "-", repo: "-" });
      return;
    }
    for (const step of next.steps) {
      const label = `${move} [${step.id}]`;
      if (step.kind === "svm_tx") {
        const method = step.broadcast ? "signAndSendTransaction" : "signTransaction";
        rows.push({ move: label, app: "ok", sim: await simulate(step.transactionBase64), ...policyCells(live, repo, method, step.transactionBase64) });
      } else if (step.kind === "svm_message") {
        rows.push({ move: label, app: "ok", sim: "-", live: verdict(evaluateMessage(live, step.message)), repo: verdict(evaluateMessage(repo, step.message)) });
      } else rows.push({ move: label, app: `ok (${step.kind}, EVM policy not modelled)`, sim: "-", live: "-", repo: "-" });
    }
  } catch (err) {
    rows.push({ move, app: `refused: ${short(err instanceof Error ? err.message : String(err))}`, sim: pre?.sim ?? "-", live: pre?.live ?? "-", repo: pre?.repo ?? "-" });
  }
}

async function main() {
  const payer = await feePayerAddress();
  const liveId = env().PRIVY_SOLANA_POLICY_IDS?.split(",")[0]?.trim();
  if (!liveId) throw new Error("PRIVY_SOLANA_POLICY_IDS isn't set.");
  const live = (await privy().policies().get(liveId)).rules as unknown as PolicyRule[];
  const repo = solanaRules({ payer }) as unknown as PolicyRule[];

  const usdc = await balanceOf(SOLANA_USDC);
  console.log(`Wallet ${wallet}: ${fromBaseUnits(usdc, 6)} USDC. Live policy ${liveId}: ${live.length} rules. Repo rules: ${repo.length}.`);

  // Solana tokens through Jupiter.
  const extra = (process.env.DRYRUN_TOKENS ?? "").split(",").filter(Boolean);
  for (const entry of extra) {
    const [mint, decimalsText] = entry.split(":");
    const decimals = Number(decimalsText ?? 6);
    const program = (await import("../src/solana")).mintInfo;
    const info = await program(mint!);
    const held = await balanceOf(mint!, info?.program ?? SOLANA_PROGRAMS.token);
    await swap(`buy $1 of ${mint!.slice(0, 6)}`, jupiterProvider, request("buy", "solana", mint!, decimals, "1"), live, repo);
    if (held > 0n) {
      await swap(`sell half of ${mint!.slice(0, 6)}`, jupiterProvider, request("sell", "solana", mint!, decimals, fromBaseUnits(held / 2n, decimals)), live, repo);
      await swap(`sell all of ${mint!.slice(0, 6)}`, jupiterProvider, request("sell", "solana", mint!, decimals, fromBaseUnits(held, decimals)), live, repo);
    } else rows.push({ move: `sell ${mint!.slice(0, 6)}`, app: "skipped: wallet holds none", sim: "-", live: "-", repo: "-" });
  }
  await swap("buy $1 of SOL", jupiterProvider, request("buy", "solana", WSOL_MINT, 9, "1"), live, repo);
  await swap("sell 0.002 SOL", jupiterProvider, request("sell", "solana", WSOL_MINT, 9, "0.002"), live, repo);

  // Stocks: one of each issuer.
  for (const issuer of ["xstocks", "backpack"] as const) {
    const stock = STOCK_TOKENS.find((s) => s.issuer === issuer)!;
    await swap(`buy $1 of ${stock.symbol}`, jupiterProvider, request("buy", "solana", stock.address, stock.decimals, "1"), live, repo);
    const held = await balanceOf(stock.address, SOLANA_PROGRAMS.token2022).then((b) => (b > 0n ? b : balanceOf(stock.address)));
    if (held > 0n) await swap(`sell all of ${stock.symbol}`, jupiterProvider, request("sell", "solana", stock.address, stock.decimals, fromBaseUnits(held, stock.decimals)), live, repo);
  }

  // A token on another chain, through Flash.
  const base = process.env.DRYRUN_BASE_TOKEN ?? "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed";
  await swap(`buy $5 of a ${CHAINS.base.name} token (Flash)`, flashProvider, request("buy", "base", base, 18, "5"), live, repo);

  // Lending.
  for (const def of LENDING_MARKETS.filter((m) => m.venue !== "kamino_borrow")) {
    for (const action of ["supply", "withdraw"] as const) {
      const move = `${action} $1 ${def.name}`;
      await pause();
      try {
        const plan = await planAction(wallet, { marketId: def.id, action, amount: "1" } as never);
        const tx = await plan.build();
        rows.push({ move, app: "built", sim: await simulate(tx), ...policyCells(live, repo, "signAndSendTransaction", tx) });
      } catch (err) {
        // The app wouldn't build it (usually no balance). Ask the venue directly, so the policy still gets checked.
        const why = short(err instanceof Error ? err.message : String(err));
        try {
          const venueTx =
            def.venue === "jupiter_earn"
              ? await fetchJson<{ transaction?: string }>(`${jupiterLendApi().base}/earn/${action === "supply" ? "deposit" : "withdraw"}`, { method: "POST", headers: jupiterLendApi().headers, body: { asset: SOLANA_USDC, signer: wallet, amount: "1000000" }, timeoutMs: 15_000 })
              : await fetchJson<{ transaction?: string }>(`${KAMINO.api}/ktx/klend/${action === "supply" ? "deposit" : "withdraw"}`, { method: "POST", body: { wallet, market: def.market!, reserve: def.usdcReserve, amount: "1" }, timeoutMs: 15_000 });
          if (!venueTx.transaction) throw new Error("no transaction");
          rows.push({ move, app: `app refused (${why}); built by the venue`, sim: await simulate(venueTx.transaction), ...policyCells(live, repo, "signAndSendTransaction", venueTx.transaction) });
        } catch (venueErr) {
          rows.push({ move, app: `not built: ${why}; venue: ${short(venueErr instanceof Error ? venueErr.message : String(venueErr))}`, sim: "-", live: "-", repo: "-" });
        }
      }
    }
  }

  // Perps: the margin deposit transaction, and every request type the app signs.
  const deposit = await buildPacificaDeposit(wallet, 10_000_000n);
  rows.push({ move: "perps: deposit $10 margin", app: "built", sim: await simulate(deposit), ...policyCells(live, repo, "signAndSendTransaction", deposit) });
  for (const type of PACIFICA_SIGNED_TYPES) {
    const message = pacificaMessage(type, { symbol: "BTC", amount: "1" }, Date.now());
    rows.push({ move: `perps: sign ${type}`, app: "-", sim: "-", live: verdict(evaluateMessage(live, message)), repo: verdict(evaluateMessage(repo, message)) });
  }
  rows.push({ move: "sign a Flash order message", app: "-", sim: "-", live: verdict(evaluateMessage(live, "DFS|x")), repo: verdict(evaluateMessage(repo, "DFS|x")) });

  for (const r of rows) console.log(`\n${r.move}\n  app:  ${r.app}\n  sim:  ${r.sim}\n  live: ${r.live}\n  repo: ${r.repo}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});
