/**
 * Rewrites each AI agent's Solana wallet policy with the current agent rules, so existing agents get the same
 * rules as new ones: the app's usual Solana rules, plus one way out, USDC back to the owner's own USDC account.
 *   pnpm agents:policies
 */
import { and, eq } from "drizzle-orm";
import { closeDb, db, schema } from "../src/db/client";
import { env } from "../src/env";
import { agentSolanaRules } from "../src/trading/policy";
import { privy } from "../src/trading/signer";
import { feePayerAddress } from "../src/trading/solana-gas";
import { ownerUsdcAccount } from "../src/trading/solana-wallet";

async function main() {
  const e = env();
  if (!e.PRIVY_AUTHORIZATION_KEY) throw new Error("PRIVY_AUTHORIZATION_KEY is needed to change policies.");
  const authorization_context = { authorization_private_keys: [e.PRIVY_AUTHORIZATION_KEY] };
  const shared = new Set((e.PRIVY_SOLANA_POLICY_IDS ?? "").split(",").map((p) => p.trim()).filter(Boolean));
  const payer = await feePayerAddress();
  const agents = await db().select().from(schema.agents);
  for (const agent of agents) {
    const [wallet, owner] = await Promise.all([
      db().query.wallets.findFirst({ where: and(eq(schema.wallets.userId, agent.userId), eq(schema.wallets.chainType, "solana"), eq(schema.wallets.isEmbedded, true)) }),
      db().query.wallets.findFirst({ where: and(eq(schema.wallets.userId, agent.ownerId), eq(schema.wallets.chainType, "solana"), eq(schema.wallets.isEmbedded, true)) }),
    ]);
    if (!wallet?.privyWalletId || !owner) {
      console.log(`${agent.id}: no signable Solana wallet or owner wallet, skipped`);
      continue;
    }
    const privyWallet = await privy().wallets().get(wallet.privyWalletId);
    const policyId = privyWallet.policy_ids?.[0];
    if (!policyId) {
      console.log(`${wallet.address}: no policy attached, skipped`);
      continue;
    }
    // An agent made before it had a policy of its own uses the shared one. Rewriting that would give every
    // user's wallet this agent's way out, so it's left for a person to move by hand.
    if (shared.has(policyId)) {
      console.log(`${wallet.address}: still on the shared Solana policy, skipped. Give it its own policy first.`);
      continue;
    }
    const returnTo = await ownerUsdcAccount(owner.address);
    const updated = await privy().policies().update(policyId, { rules: agentSolanaRules(returnTo, payer), authorization_context });
    console.log(`${wallet.address}: policy updated, ${updated.rules.length} rules, USDC returns to ${returnTo}`);
  }
  await closeDb();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
