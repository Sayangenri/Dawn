"use client";

import { API_URL } from "@/lib/api";
import { useToast } from "@/lib/toast";
import { CHAINS, REPUTATION_WEIGHTS, explorerTxUrl, formatPct, shortAddress, timeAgo, type ReputationComponents, type ReputationView } from "@firstlight/core";
import { useQuery } from "@tanstack/react-query";

const PARTS: Array<{ key: keyof ReputationComponents; label: string; detail: (r: ReputationView) => string }> = [
  { key: "win", label: "Win rate", detail: (r) => `${r.wins} of ${r.closed} closed in profit` },
  { key: "return", label: "Return", detail: (r) => `${formatPct(r.avgReturnPct)} average` },
  { key: "risk", label: "Risk taken", detail: (r) => `${formatPct(r.avgDrawdownPct, { sign: false })} ${r.perpsClosed ? "average dip or stake at risk" : "average dip"}` },
  { key: "hold", label: "Holding time", detail: (r) => holdLabel(r.avgHoldSeconds) },
  { key: "fees", label: "Fees", detail: (r) => `${formatPct(r.feePct, { sign: false })} of volume` },
];

export function holdLabel(seconds: number): string {
  if (seconds < 3600) return `${Math.max(Math.round(seconds / 60), 1)}m average`;
  if (seconds < 172_800) return `${Math.round(seconds / 3600)}h average`;
  return `${Math.round(seconds / 86_400)}d average`;
}

export function ScoreGauge({ score, size = 76 }: { score: number; size?: number }) {
  const radius = 42;
  const length = Math.PI * 2 * radius * 0.75;
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" role="img" aria-label={`Score ${score} out of 100`} className="shrink-0">
      <circle cx="50" cy="50" r={radius} fill="none" stroke="var(--color-line)" strokeWidth="8" strokeLinecap="round" strokeDasharray={`${length} 1000`} transform="rotate(135 50 50)" />
      <circle cx="50" cy="50" r={radius} fill="none" stroke="var(--color-signal)" strokeWidth="8" strokeLinecap="round" strokeDasharray={`${(length * score) / 100} 1000`} transform="rotate(135 50 50)" />
      <text x="50" y="58" textAnchor="middle" className="num" fontSize="28" fontWeight="600" fill="var(--color-ink)">
        {score}
      </text>
    </svg>
  );
}

// The same browser-safe endpoint the wallet uses, which the CSP allows. Never the server's private RPC.
const SOLANA_RPC = process.env.NEXT_PUBLIC_SOLANA_RPC_URL || CHAINS.solana.defaultRpc;

/**
 * Reads the score's memo straight from Solana in this browser, so it isn't our word for it. A score is an SPL Memo,
 * "firstlight:reputation:v1:<wallet>:<score>:…", written by the app's relayer key; this checks both the wallet in
 * the memo and who signed it.
 */
async function readScoreOnChain(signature: string, wallet: string, relayer: string): Promise<{ score: number; blockTime: number | null }> {
  const res = await fetch(SOLANA_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }] }),
  });
  type Parsed = { program?: string; parsed?: unknown };
  const { result } = (await res.json()) as {
    result?: { blockTime: number | null; meta: { err: unknown } | null; transaction: { message: { accountKeys: Array<{ pubkey: string; signer: boolean }>; instructions: Parsed[] } } } | null;
  };
  if (!result) throw new Error("No answer from the chain");
  if (result.meta?.err) throw new Error("That transaction failed");
  const signers = result.transaction.message.accountKeys.filter((k) => k.signer).map((k) => k.pubkey);
  if (relayer && !signers.includes(relayer)) throw new Error("Not signed by the app's relayer");
  const memo = result.transaction.message.instructions.find((i) => i.program === "spl-memo" && typeof i.parsed === "string")?.parsed as string | undefined;
  const parts = memo?.split(":") ?? [];
  if (parts[0] !== "firstlight" || parts[1] !== "reputation" || parts[3] !== wallet) throw new Error("No score for this wallet in that transaction");
  const score = Number(parts[4]);
  if (!Number.isInteger(score)) throw new Error("Unreadable score");
  return { score, blockTime: result.blockTime };
}

function Copyable({ label, text }: { label: string; text: string }) {
  const { toast } = useToast();
  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-medium text-muted">{label}</p>
        <button
          className="text-xs text-signal"
          onClick={() => {
            void navigator.clipboard.writeText(text);
            toast("Copied");
          }}
        >
          Copy
        </button>
      </div>
      <pre className="num mt-1 overflow-x-auto rounded-lg bg-bg p-2 text-[11px] leading-relaxed text-muted">{text}</pre>
    </div>
  );
}

export function ReputationCard({ reputation: r }: { reputation: ReputationView }) {
  const onSolana = r.attestChain === "solana";
  const onChain = useQuery({
    queryKey: ["chain-score", r.attestTx, r.wallet],
    queryFn: () => readScoreOnChain(r.attestTx!, r.wallet!, r.registry),
    enabled: onSolana && !!r.wallet && !!r.attestTx,
    staleTime: 30_000,
    retry: 1,
  });
  const cli = r.attestTx ? `solana confirm -v ${r.attestTx} --url mainnet-beta | grep -i memo` : null;
  const history = r.registry ? `solana transaction-history ${r.registry} --url mainnet-beta` : null;

  return (
    <section className="mt-3 rounded-2xl bg-surface p-3">
      <div className="flex items-center gap-3">
        <ScoreGauge score={r.score} />
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold">
            Reputation score
            {r.provisional && <span className="ml-1.5 rounded-md bg-raised px-1.5 py-0.5 text-[10px] font-semibold text-muted">Provisional</span>}
          </h2>
          <p className="text-xs text-muted">
            From {r.closed} closed {r.closed === 1 ? "position" : "positions"}
            {r.perpsClosed ? `: ${r.closed - r.perpsClosed} with a verified thesis and ${r.perpsClosed} ${r.perpsClosed === 1 ? "perp" : "perps"}` : " with a verified thesis"}. {r.provisional ? "A short record is pulled toward the middle." : ""}
          </p>
          {r.attestTx ? (
            <a href={explorerTxUrl(r.attestChain, r.attestTx)} target="_blank" rel="noreferrer" className="mt-1 inline-block text-xs text-signal underline underline-offset-2">
              Attested on {CHAINS[r.attestChain].name}{r.attestedAt ? ` ${timeAgo(r.attestedAt)}` : ""}
            </a>
          ) : (
            <p className="mt-1 text-xs text-faint">Writing to Solana</p>
          )}
        </div>
      </div>

      <ul className="mt-3 space-y-2">
        {PARTS.map((part) => {
          const max = REPUTATION_WEIGHTS[part.key];
          const value = r.components[part.key];
          return (
            <li key={part.key}>
              <div className="flex items-baseline justify-between gap-2 text-xs">
                <span className="font-medium">{part.label}</span>
                <span className="num text-muted">
                  {part.detail(r)} · {Math.round(value)}/{max}
                </span>
              </div>
              <div className="mt-1 h-1 overflow-hidden rounded-full bg-raised">
                <div className="h-full rounded-full bg-signal" style={{ width: `${Math.min((value / max) * 100, 100)}%` }} />
              </div>
            </li>
          );
        })}
      </ul>

      {r.wallet && r.attestTx && onSolana && (
        <details className="mt-3 border-t border-line/70 pt-2">
          <summary className="cursor-pointer text-sm font-medium">Read it yourself</summary>
          <div className="mt-2 space-y-3">
            <p className="text-xs text-muted">
              {onChain.data ? (
                <>
                  Just read from {CHAINS[r.attestChain].name} in your browser: <span className="num font-semibold text-signal">{onChain.data.score}</span> for wallet {shortAddress(r.wallet)}.
                </>
              ) : onChain.isError ? (
                "Couldn't reach the chain from here just now. The commands below read the same record."
              ) : (
                "Reading from the chain in your browser…"
              )}
            </p>
            <p className="text-xs text-muted">
              Each score is a memo on Solana, <span className="num">firstlight:reputation:v1:wallet:score:…</span>, signed by the app&apos;s relayer
              {r.registry ? <> <span className="num">{shortAddress(r.registry)}</span></> : null}. Every score it has ever written is in that key&apos;s history.
            </p>
            {cli && <Copyable label="From a terminal" text={cli} />}
            {history && <Copyable label="Every score the relayer wrote" text={history} />}
            <Copyable label="From an app or bot, no account needed" text={`${API_URL}/v1/reputation/${r.wallet}`} />
          </div>
        </details>
      )}
    </section>
  );
}
