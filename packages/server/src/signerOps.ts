import { type ExecStep } from "@firstlight/core";
import { and, eq, isNull } from "drizzle-orm";
import { db, schema } from "./db/client";
import { conflict } from "./errors";
import { activeGrant, isPaperMode, signerStatus } from "./trading/service";
import { loadSigningWallets, performServerStep, solanaSigningConfigured } from "./trading/signer";
import { prepareRevokeDelegates, submitSignedSolanaTx } from "./trading/solana-wallet";

const OPS_CONTEXT = "account-setup";

/**
 * One-tap trading on Solana needs no standing approval: Flash takes a delegation per order, sized to that order,
 * and Jupiter swaps are signed one by one. This records that setup is done, so older clients that still call it
 * (and agents, which call it on creation) carry on.
 */
export async function approveFlash(userId: string) {
  const grant = await activeGrant(userId);
  if (!grant || grant.expiresAt.getTime() < Date.now()) throw conflict("no_grant", "Turn on one-tap trading first.");
  if (!grant.approvalTx) await db().update(schema.signerGrants).set({ approvalTx: isPaperMode() ? "paper" : "solana:none-needed" }).where(eq(schema.signerGrants.id, grant.id));
  return signerStatus(userId);
}

/**
 * Clears delegates left on the wallet's token accounts, which a Flash order that didn't fill completely can leave
 * behind. With a live signer the backend signs it. Without one, the step goes back to the wallet, because revoking
 * must keep working after the user has removed our signer. The app pays the fee either way.
 */
export async function revokeApprovals(userId: string): Promise<{ txHash: string | null; steps: ExecStep[] }> {
  if (isPaperMode()) {
    await db().update(schema.signerGrants).set({ approvalTx: null }).where(and(eq(schema.signerGrants.userId, userId), isNull(schema.signerGrants.revokedAt)));
    return { txHash: "paper", steps: [] };
  }
  const wallets = await loadSigningWallets(userId);
  if (!wallets.solanaAddress) return { txHash: null, steps: [] };
  const prepared = await prepareRevokeDelegates(userId, wallets.solanaAddress);
  if (!prepared) return { txHash: null, steps: [] };
  const step: ExecStep = { id: "revoke-delegates", kind: "svm_tx", chain: "solana", label: "Revoke token delegates", transactionBase64: prepared.transactionBase64, broadcast: false };

  const grant = await activeGrant(userId);
  const canSign = !!grant && grant.expiresAt.getTime() > Date.now() && solanaSigningConfigured() && !!wallets.solanaWalletId;
  if (!canSign) return { txHash: null, steps: [step] };

  const signed = await performServerStep(wallets, step, { userId, tradeId: OPS_CONTEXT });
  const { signature } = await submitSignedSolanaTx(userId, signed.signedTransaction!);
  await db().insert(schema.auditLog).values({ userId, action: "approvals_revoked", detail: { txHash: signature } });
  return { txHash: signature, steps: [] };
}
