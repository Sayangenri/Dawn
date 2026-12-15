import { CHAINS, SOLANA_PROGRAMS, WSOL_MINT, effectiveMultiplier } from "@dawn/core";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createKeyPairFromBytes,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase58Decoder,
  getBase58Encoder,
  getBase64EncodedWireTransaction,
  getProgramDerivedAddress,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  signTransactionMessageWithSigners,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import { env } from "./env";
import { fetchJson } from "./http";

/**
 * The Solana plumbing the server needs: RPC, the wire format of a transaction (decode, inspect, co-sign),
 * simulation and confirmation. Transactions arrive from venues (Jupiter, Kamino, Jupiter Lend, Flash) already
 * built, so the server never signs one without decoding it first.
 */

export function solanaRpcUrl(): string {
  return env().SOLANA_RPC_URL ?? CHAINS.solana.defaultRpc;
}

export class SolanaRpcError extends Error {
  constructor(
    readonly method: string,
    message: string,
    readonly data?: unknown,
  ) {
    super(`Solana ${method}: ${message}`);
    this.name = "SolanaRpcError";
  }
}

export async function solanaRpc<T>(method: string, params: unknown[], opts: { timeoutMs?: number; retries?: number } = {}): Promise<T> {
  const data = await fetchJson<{ result?: T; error?: { message?: string; data?: unknown } }>(solanaRpcUrl(), {
    method: "POST",
    body: { jsonrpc: "2.0", id: 1, method, params },
    timeoutMs: opts.timeoutMs ?? 8_000,
    retries: opts.retries ?? 1,
  });
  if (data.error) throw new SolanaRpcError(method, data.error.message ?? "error", data.error.data);
  if (data.result === undefined) throw new SolanaRpcError(method, "no result");
  return data.result;
}

// ---------------------------------------------------------------------------------------------------------
// Base58 and keys

const b58ToBytes = getBase58Encoder();
const bytesToB58 = getBase58Decoder();

export function base58Encode(bytes: Uint8Array): string {
  return bytesToB58.decode(bytes);
}

export function base58Decode(text: string): Uint8Array {
  return new Uint8Array(b58ToBytes.encode(text));
}

/** Accepts the two forms Solana keys come in: base58, or the JSON byte array Solana tools export. The key never goes into an error. */
export function parseSolanaSecretKey(key: string): Uint8Array {
  const text = key.trim();
  let bytes: Uint8Array;
  try {
    bytes = text.startsWith("[") ? Uint8Array.from(JSON.parse(text) as number[]) : base58Decode(text);
  } catch {
    throw new Error("That Solana private key isn't base58 or a JSON byte array.");
  }
  if (bytes.length !== 64) throw new Error("A Solana private key must be 64 bytes.");
  return bytes;
}

export interface SolanaKey {
  address: string;
  keyPair: Awaited<ReturnType<typeof createKeyPairFromBytes>>;
}

const keyCache = new Map<string, Promise<SolanaKey>>();

/** Loads a key once per process. The secret itself is only held by WebCrypto after this. */
export function solanaKey(secret: string): Promise<SolanaKey> {
  let cached = keyCache.get(secret);
  if (!cached) {
    cached = (async () => {
      const keyPair = await createKeyPairFromBytes(parseSolanaSecretKey(secret));
      return { address: await getAddressFromPublicKey(keyPair.publicKey), keyPair };
    })();
    // A bad key shouldn't stay cached as a rejected promise forever.
    cached.catch(() => keyCache.delete(secret));
    keyCache.set(secret, cached);
  }
  return cached;
}

export async function solanaKeyAddress(secret: string): Promise<string> {
  return (await solanaKey(secret)).address;
}

// ---------------------------------------------------------------------------------------------------------
// Transaction wire format

function readShortVec(bytes: Uint8Array, offset: number): [number, number] {
  let value = 0;
  let shift = 0;
  let i = offset;
  for (;;) {
    if (i >= bytes.length) throw new Error("Truncated transaction.");
    const b = bytes[i++]!;
    value |= (b & 0x7f) << shift;
    if (!(b & 0x80)) return [value, i];
    shift += 7;
    if (shift > 21) throw new Error("Malformed transaction length.");
  }
}

function writeShortVec(value: number): number[] {
  const out: number[] = [];
  let v = value;
  for (;;) {
    const b = v & 0x7f;
    v >>= 7;
    if (v === 0) {
      out.push(b);
      return out;
    }
    out.push(b | 0x80);
  }
}

export interface DecodedInstruction {
  /** The program, or null when it's loaded from a lookup table (programs can't be, so that's malformed). */
  programId: string | null;
  accountIndexes: number[];
  data: Uint8Array;
  /** Where `data` starts within the message bytes, so a field can be rewritten before anyone signs. */
  dataOffset?: number;
}

export interface DecodedTransaction {
  signatures: Uint8Array[];
  messageBytes: Uint8Array;
  version: "legacy" | 0;
  numRequiredSignatures: number;
  numReadonlySigned: number;
  numReadonlyUnsigned: number;
  staticAccounts: string[];
  recentBlockhash: string;
  instructions: DecodedInstruction[];
  lookupTables: Array<{ table: string; writable: number[]; readonly: number[] }>;
}

export function decodeTransaction(base64: string): DecodedTransaction {
  const bytes = new Uint8Array(Buffer.from(base64, "base64"));
  let [nsig, i] = readShortVec(bytes, 0);
  const signatures: Uint8Array[] = [];
  for (let k = 0; k < nsig; k++) {
    signatures.push(bytes.slice(i, i + 64));
    i += 64;
  }
  const messageBytes = bytes.slice(i);
  let m = 0;
  const versioned = (messageBytes[0]! & 0x80) !== 0;
  if (versioned) {
    if ((messageBytes[0]! & 0x7f) !== 0) throw new Error("Unsupported transaction version.");
    m = 1;
  }
  const numRequiredSignatures = messageBytes[m]!;
  const numReadonlySigned = messageBytes[m + 1]!;
  const numReadonlyUnsigned = messageBytes[m + 2]!;
  m += 3;
  let nkeys: number;
  [nkeys, m] = readShortVec(messageBytes, m);
  const staticAccounts: string[] = [];
  for (let k = 0; k < nkeys; k++) {
    staticAccounts.push(base58Encode(messageBytes.slice(m, m + 32)));
    m += 32;
  }
  const recentBlockhash = base58Encode(messageBytes.slice(m, m + 32));
  m += 32;
  let nix: number;
  [nix, m] = readShortVec(messageBytes, m);
  const instructions: DecodedInstruction[] = [];
  for (let k = 0; k < nix; k++) {
    const programIndex = messageBytes[m++]!;
    let nacc: number;
    [nacc, m] = readShortVec(messageBytes, m);
    const accountIndexes = Array.from(messageBytes.slice(m, m + nacc));
    m += nacc;
    let dlen: number;
    [dlen, m] = readShortVec(messageBytes, m);
    const data = messageBytes.slice(m, m + dlen);
    instructions.push({ programId: staticAccounts[programIndex] ?? null, accountIndexes, data, dataOffset: m });
    m += dlen;
  }
  const lookupTables: DecodedTransaction["lookupTables"] = [];
  if (versioned) {
    let nl: number;
    [nl, m] = readShortVec(messageBytes, m);
    for (let k = 0; k < nl; k++) {
      const table = base58Encode(messageBytes.slice(m, m + 32));
      m += 32;
      let nw: number;
      [nw, m] = readShortVec(messageBytes, m);
      const writable = Array.from(messageBytes.slice(m, m + nw));
      m += nw;
      let nr: number;
      [nr, m] = readShortVec(messageBytes, m);
      const readonly = Array.from(messageBytes.slice(m, m + nr));
      m += nr;
      lookupTables.push({ table, writable, readonly });
    }
  }
  if (nsig !== numRequiredSignatures) throw new Error("Transaction signature count doesn't match its header.");
  return { signatures, messageBytes, version: versioned ? 0 : "legacy", numRequiredSignatures, numReadonlySigned, numReadonlyUnsigned, staticAccounts, recentBlockhash, instructions, lookupTables };
}

export function encodeTransaction(tx: Pick<DecodedTransaction, "signatures" | "messageBytes">): string {
  const head = Uint8Array.from(writeShortVec(tx.signatures.length));
  const out = new Uint8Array(head.length + tx.signatures.length * 64 + tx.messageBytes.length);
  out.set(head, 0);
  tx.signatures.forEach((s, k) => out.set(s, head.length + k * 64));
  out.set(tx.messageBytes, head.length + tx.signatures.length * 64);
  return Buffer.from(out).toString("base64");
}

/** The accounts that must sign, in signature order. The first one pays the fee. */
export function requiredSigners(tx: DecodedTransaction): string[] {
  return tx.staticAccounts.slice(0, tx.numRequiredSignatures);
}

export function feePayerOf(tx: DecodedTransaction): string {
  return tx.staticAccounts[0]!;
}

const EMPTY_SIG = new Uint8Array(64);

function isEmptySignature(sig: Uint8Array | undefined): boolean {
  return !sig || sig.every((b, k) => b === EMPTY_SIG[k]);
}

export function hasSignatureFrom(tx: DecodedTransaction, signer: string): boolean {
  const index = requiredSigners(tx).indexOf(signer);
  return index >= 0 && !isEmptySignature(tx.signatures[index]);
}

/** The base58 signature in a signer's slot, or null if they haven't signed. */
export function signatureOf(tx: DecodedTransaction, signer: string): string | null {
  const index = requiredSigners(tx).indexOf(signer);
  const sig = index >= 0 ? tx.signatures[index] : undefined;
  return sig && !isEmptySignature(sig) ? base58Encode(sig) : null;
}

/** A landed transaction is known by its first signature, the fee payer's. Null until that's present. */
export function transactionId(tx: DecodedTransaction): string | null {
  return isEmptySignature(tx.signatures[0]) ? null : base58Encode(tx.signatures[0]!);
}

/** Adds this key's signature in its slot. Refuses if the key isn't a required signer, so nothing is signed blind. */
export async function cosignTransaction(base64: string, secret: string): Promise<string> {
  const tx = decodeTransaction(base64);
  const key = await solanaKey(secret);
  const index = requiredSigners(tx).indexOf(key.address);
  if (index < 0) throw new Error("Refusing to sign: the app's key isn't a signer on this transaction.");
  const signature = new Uint8Array(await signBytes(key.keyPair.privateKey, tx.messageBytes));
  const signatures = tx.signatures.map((s, k) => (k === index ? signature : s));
  return encodeTransaction({ signatures, messageBytes: tx.messageBytes });
}

/** Every top-level program the transaction calls. Programs from lookup tables come back as null. */
export function programIdsOf(tx: DecodedTransaction): Array<string | null> {
  return tx.instructions.map((ix) => ix.programId);
}

/**
 * Refuses a transaction that calls anything outside the allowed programs. Inner calls (an AMM a Jupiter route
 * goes through) aren't top-level instructions, so only the programs the signer directly invokes are listed.
 */
export function assertProgramsAllowed(tx: DecodedTransaction, allowed: readonly string[], what: string) {
  for (const program of programIdsOf(tx)) {
    if (!program || !allowed.includes(program)) {
      throw new Error(`Refusing to sign: the ${what} transaction calls a program it shouldn't (${program ?? "from a lookup table"}).`);
    }
  }
}

const SYSTEM_TRANSFER = 2;
const SYSTEM_TRANSFER_WITH_SEED = 11;
const TOKEN_TRANSFER = 3;
const TOKEN_APPROVE = 4;
const TOKEN_SET_AUTHORITY = 6;
const TOKEN_CLOSE_ACCOUNT = 9;
const TOKEN_TRANSFER_CHECKED = 12;
const TOKEN_APPROVE_CHECKED = 13;

/**
 * Refuses top-level instructions that move a given signer's money outright: SOL transfers from it, token
 * transfers or approvals it authorizes, authority changes, and closing its token accounts to someone else.
 * Venue programs move funds through their own instructions, which is what the program allowlist covers.
 */
export function assertNoDirectTransfersFrom(tx: DecodedTransaction, signer: string, opts: { allowSystemTransferTo?: string[]; allowCloseTo?: string[] } = {}) {
  const keyAt = (k: number | undefined) => (k === undefined ? undefined : tx.staticAccounts[k]);
  for (const ix of tx.instructions) {
    const tag = ix.data[0];
    if (ix.programId === SOLANA_PROGRAMS.system && ix.data.length >= 4) {
      const kind = ix.data[0]! | (ix.data[1]! << 8) | (ix.data[2]! << 16) | (ix.data[3]! << 24);
      if ((kind === SYSTEM_TRANSFER || kind === SYSTEM_TRANSFER_WITH_SEED) && keyAt(ix.accountIndexes[0]) === signer) {
        const to = keyAt(ix.accountIndexes[kind === SYSTEM_TRANSFER ? 1 : 2]);
        if (!to || !opts.allowSystemTransferTo?.includes(to)) throw new Error("Refusing to sign: the transaction sends SOL out of the wallet.");
      }
    }
    if (ix.programId === SOLANA_PROGRAMS.token || ix.programId === SOLANA_PROGRAMS.token2022) {
      const authorityIndex = tag === TOKEN_TRANSFER || tag === TOKEN_APPROVE ? 2 : tag === TOKEN_TRANSFER_CHECKED || tag === TOKEN_APPROVE_CHECKED ? 3 : tag === TOKEN_SET_AUTHORITY ? 1 : -1;
      if (authorityIndex >= 0 && keyAt(ix.accountIndexes[authorityIndex]) === signer) {
        throw new Error("Refusing to sign: the transaction moves or delegates the wallet's tokens directly.");
      }
      if (tag === TOKEN_CLOSE_ACCOUNT && keyAt(ix.accountIndexes[2]) === signer) {
        const to = keyAt(ix.accountIndexes[1]);
        if (to !== signer && !opts.allowCloseTo?.includes(to ?? "")) throw new Error("Refusing to sign: the transaction closes a token account to someone else.");
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// RPC helpers

export interface AccountState {
  lamports: bigint;
  owner: string;
  data: Uint8Array;
}

export interface SimulationResult {
  err: unknown;
  logs: string[];
  unitsConsumed: number | null;
  /** Each watched account after the transaction, or null if it wouldn't exist. */
  after: Array<AccountState | null>;
  /** Lamports after the transaction, for each watched address (null if the account wouldn't exist). */
  lamportsAfter: Array<bigint | null>;
}

type RpcAccount = { lamports: number; owner: string; data: [string, string] | string } | null;

function toAccountState(a: RpcAccount | undefined): AccountState | null {
  if (!a) return null;
  const b64 = Array.isArray(a.data) ? a.data[0] : a.data;
  return { lamports: BigInt(a.lamports), owner: a.owner, data: new Uint8Array(Buffer.from(b64, "base64")) };
}

/** Several accounts as they are now, in one call. Missing accounts come back null. */
export async function getAccounts(addresses: string[]): Promise<Array<AccountState | null>> {
  if (!addresses.length) return [];
  const res = await solanaRpc<{ value: RpcAccount[] }>("getMultipleAccounts", [addresses, { encoding: "base64", commitment: "confirmed" }]);
  return addresses.map((_, k) => toAccountState(res.value[k]));
}

/** The amount in an SPL token account (both token programs keep it at byte 64), or 0 if it doesn't exist. */
export function tokenAccountAmount(account: AccountState | null | undefined): bigint {
  if (!account || account.data.length < 72) return 0n;
  if (account.owner !== SOLANA_PROGRAMS.token && account.owner !== SOLANA_PROGRAMS.token2022) return 0n;
  return new DataView(account.data.buffer, account.data.byteOffset, account.data.byteLength).getBigUint64(64, true);
}

/**
 * Runs a transaction against current state without sending it. Signatures aren't checked, so a partly signed
 * transaction (a co-signer still to come) simulates the same as a finished one.
 */
export async function simulateTransaction(base64: string, watch: string[] = []): Promise<SimulationResult> {
  const res = await solanaRpc<{ value: { err: unknown; logs: string[] | null; unitsConsumed?: number; accounts?: RpcAccount[] | null } }>(
    "simulateTransaction",
    [
      base64,
      {
        encoding: "base64",
        sigVerify: false,
        replaceRecentBlockhash: false,
        commitment: "confirmed",
        ...(watch.length ? { accounts: { encoding: "base64", addresses: watch } } : {}),
      },
    ],
    { timeoutMs: 10_000 },
  );
  const after = watch.map((_, k) => toAccountState(res.value.accounts?.[k]));
  return { err: res.value.err, logs: res.value.logs ?? [], unitsConsumed: res.value.unitsConsumed ?? null, after, lamportsAfter: after.map((a) => a?.lamports ?? null) };
}

/** The associated token account for an owner and mint, under the given token program. */
export async function associatedTokenAddress(owner: string, mint: string, tokenProgram: string): Promise<string> {
  const enc = getAddressEncoder();
  const [pda] = await getProgramDerivedAddress({
    programAddress: address(SOLANA_PROGRAMS.associatedToken),
    seeds: [enc.encode(address(owner)), enc.encode(address(tokenProgram)), enc.encode(address(mint))],
  });
  return pda;
}

/** A short, safe reason from a failed simulation, for logs and the person's error. */
export function simulationReason(sim: SimulationResult): string {
  const insufficient = sim.logs.find((l) => /insufficient (funds|lamports)/i.test(l));
  if (insufficient) return "insufficient funds";
  const programError = sim.logs.findLast?.((l) => /Error Message:|failed:/i.test(l));
  return (programError ?? JSON.stringify(sim.err)).slice(0, 200);
}

export async function sendRawTransaction(base64: string): Promise<string> {
  return solanaRpc<string>("sendTransaction", [base64, { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 5 }], { timeoutMs: 12_000, retries: 0 });
}

/** Waits for a transaction to be confirmed. Throws if it failed on-chain or didn't land in time. */
export async function waitForSolanaTx(signature: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await solanaRpc<{ value: Array<{ err: unknown; confirmationStatus?: string } | null> }>("getSignatureStatuses", [[signature], { searchTransactionHistory: false }], { timeoutMs: 6_000 }).catch(() => null);
    const status = res?.value?.[0];
    if (status?.err) throw new Error("The transaction failed on-chain.");
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`Solana transaction ${signature} hasn't landed yet.`);
}

export type SignatureState = "confirmed" | "failed" | "unknown";

export async function signatureState(signature: string): Promise<SignatureState> {
  const res = await solanaRpc<{ value: Array<{ err: unknown; confirmationStatus?: string } | null> }>("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]);
  const status = res.value[0];
  if (!status) return "unknown";
  if (status.err) return "failed";
  return status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized" ? "confirmed" : "unknown";
}

export async function lamportsOf(owner: string): Promise<bigint> {
  const res = await solanaRpc<{ value: number }>("getBalance", [owner, { commitment: "confirmed" }]);
  return BigInt(res.value);
}

export async function latestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: bigint }> {
  const res = await solanaRpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
  return { blockhash: res.value.blockhash, lastValidBlockHeight: BigInt(res.value.lastValidBlockHeight) };
}

interface ParsedTokenAccount {
  pubkey: string;
  account: { owner: string; data: { parsed: { info: { mint: string; owner: string; tokenAmount: { amount: string; decimals: number } } } } };
}

/**
 * Raw token balance across every account the owner holds for a mint, on both token programs. Raw, not the
 * "UI amount": Token-2022 mints with ScaledUiAmount (xStocks) report a UI amount that includes the multiplier,
 * and swaps, transfers and positions here all work in raw units.
 */
export async function tokenBalanceRaw(owner: string, mint: string): Promise<{ raw: bigint; decimals: number | null; program: string | null }> {
  const res = await solanaRpc<{ value: ParsedTokenAccount[] }>("getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }]);
  let raw = 0n;
  let decimals: number | null = null;
  let program: string | null = null;
  for (const entry of res.value) {
    const amount = entry.account.data.parsed.info.tokenAmount;
    raw += BigInt(amount.amount);
    decimals = amount.decimals;
    program = entry.account.owner;
  }
  return { raw, decimals, program };
}

export interface MintInfo {
  decimals: number;
  program: string;
  /** ScaledUiAmount multiplier in force now, or 1 for mints without the extension. */
  multiplier: number;
  /** The issuer can freeze, claw back or pause this token. */
  hasPermanentDelegate: boolean;
  pausable: boolean;
}

const mintCache = new Map<string, { at: number; info: MintInfo }>();
const MINT_CACHE_MS = 10 * 60_000;

/** A mint's decimals, program and multiplier. Cached for a few minutes: none of it changes often. */
export async function mintInfo(mint: string): Promise<MintInfo | null> {
  const hit = mintCache.get(mint);
  if (hit && Date.now() - hit.at < MINT_CACHE_MS) return hit.info;
  const info = await loadMintInfo(mint);
  if (info) mintCache.set(mint, { at: Date.now(), info });
  return info;
}

type ParsedMintAccount = { owner: string; data: { parsed?: { type: string; info: { decimals: number; extensions?: Array<{ extension: string; state?: Record<string, unknown> }> } } } } | null;

const WSOL_INFO: MintInfo = { decimals: 9, program: SOLANA_PROGRAMS.token, multiplier: 1, hasPermanentDelegate: false, pausable: false };

function toMintInfo(account: ParsedMintAccount): MintInfo | null {
  const parsed = account?.data.parsed;
  if (!account || !parsed || parsed.type !== "mint") return null;
  const ext = (name: string) => parsed.info.extensions?.find((e) => e.extension === name)?.state;
  const scaled = ext("scaledUiAmountConfig");
  return {
    decimals: parsed.info.decimals,
    program: account.owner,
    multiplier: scaled ? effectiveMultiplier(scaled as { multiplier: string; newMultiplier?: string; newMultiplierEffectiveTimestamp?: number }) : 1,
    hasPermanentDelegate: !!ext("permanentDelegate"),
    pausable: !!ext("pausableConfig"),
  };
}

async function loadMintInfo(mint: string): Promise<MintInfo | null> {
  if (mint === WSOL_MINT) return WSOL_INFO;
  const res = await solanaRpc<{ value: ParsedMintAccount }>("getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "confirmed" }]);
  return toMintInfo(res.value);
}

/** Many mints at once: one RPC call per hundred instead of one each. Shares mintInfo's cache. */
export async function mintInfos(mints: string[]): Promise<Map<string, MintInfo | null>> {
  const out = new Map<string, MintInfo | null>();
  const missing: string[] = [];
  for (const mint of new Set(mints)) {
    const hit = mintCache.get(mint);
    if (mint === WSOL_MINT) out.set(mint, WSOL_INFO);
    else if (hit && Date.now() - hit.at < MINT_CACHE_MS) out.set(mint, hit.info);
    else missing.push(mint);
  }
  for (let i = 0; i < missing.length; i += 100) {
    const chunk = missing.slice(i, i + 100);
    const res = await solanaRpc<{ value: ParsedMintAccount[] }>("getMultipleAccounts", [chunk, { encoding: "jsonParsed", commitment: "confirmed" }]);
    chunk.forEach((mint, j) => {
      const info = toMintInfo(res.value[j] ?? null);
      if (info) mintCache.set(mint, { at: Date.now(), info });
      out.set(mint, info);
    });
  }
  return out;
}

export interface TransactionDetail {
  slot: number;
  blockTime: number | null;
  err: unknown;
  fee: number;
  accountKeys: string[];
  preBalances: number[];
  postBalances: number[];
  preTokenBalances: Array<{ accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } }>;
  postTokenBalances: Array<{ accountIndex: number; mint: string; owner?: string; uiTokenAmount: { amount: string; decimals: number } }>;
  signatures: string[];
  logMessages: string[];
}

export async function getTransactionDetail(signature: string): Promise<TransactionDetail | null> {
  const res = await solanaRpc<{
    slot: number;
    blockTime: number | null;
    meta: { err: unknown; fee: number; preBalances: number[]; postBalances: number[]; preTokenBalances?: TransactionDetail["preTokenBalances"]; postTokenBalances?: TransactionDetail["postTokenBalances"]; logMessages?: string[]; loadedAddresses?: { writable: string[]; readonly: string[] } } | null;
    transaction: { signatures: string[]; message: { accountKeys: Array<string | { pubkey: string }> } };
  } | null>("getTransaction", [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }], { timeoutMs: 10_000 });
  if (!res || !res.meta) return null;
  return {
    slot: res.slot,
    blockTime: res.blockTime,
    err: res.meta.err,
    fee: res.meta.fee,
    accountKeys: res.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey)),
    preBalances: res.meta.preBalances,
    postBalances: res.meta.postBalances,
    preTokenBalances: res.meta.preTokenBalances ?? [],
    postTokenBalances: res.meta.postTokenBalances ?? [],
    signatures: res.transaction.signatures,
    logMessages: res.meta.logMessages ?? [],
  };
}

/** How much of a mint an owner gained (positive) or lost in a transaction, in raw units. */
export function tokenDelta(detail: TransactionDetail, owner: string, mint: string): bigint {
  const sum = (rows: TransactionDetail["preTokenBalances"]) => rows.filter((r) => r.mint === mint && r.owner === owner).reduce((s, r) => s + BigInt(r.uiTokenAmount.amount), 0n);
  return sum(detail.postTokenBalances) - sum(detail.preTokenBalances);
}

/** How many lamports an account gained (positive) or lost in a transaction. */
export function lamportDelta(detail: TransactionDetail, account: string): bigint {
  const k = detail.accountKeys.indexOf(account);
  if (k < 0) return 0n;
  return BigInt(detail.postBalances[k] ?? 0) - BigInt(detail.preBalances[k] ?? 0);
}

/**
 * Finds a landed transaction that carries this signer's signature, for when the transaction id itself isn't
 * known (a JupiterZ swap gets its fee payer's signature from the market maker, after the user signs).
 */
export async function findTransactionBySignature(owner: string, signature: string, sinceMs: number): Promise<TransactionDetail | null> {
  const recent = await solanaRpc<Array<{ signature: string; blockTime: number | null; err: unknown }>>("getSignaturesForAddress", [owner, { limit: 25, commitment: "confirmed" }]);
  for (const entry of recent) {
    if (entry.blockTime && entry.blockTime * 1000 < sinceMs - 60_000) break;
    if (entry.signature === signature) return getTransactionDetail(entry.signature);
    const detail = await getTransactionDetail(entry.signature).catch(() => null);
    if (detail?.signatures.includes(signature)) return detail;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// Transactions the server builds and signs itself

/** Priority fee bounds for the app's own transactions, in micro-lamports per compute unit. */
const MIN_PRIORITY_MICROLAMPORTS = 1_000_000n;
const MAX_PRIORITY_MICROLAMPORTS = 5_000_000n;

/**
 * A priority fee likely to land now: the 75th percentile of what recent blocks paid to write these accounts,
 * kept within bounds. A transaction with no priority fee is often dropped on mainnet.
 */
export async function priorityFeeMicroLamports(writable: string[]): Promise<bigint> {
  const recent = await solanaRpc<Array<{ prioritizationFee: number }>>("getRecentPrioritizationFees", [writable]).catch(() => []);
  const fees = recent
    .map((r) => BigInt(r.prioritizationFee))
    .filter((f) => f > 0n)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const p75 = fees.length ? fees[Math.floor(fees.length * 0.75)]! : 0n;
  return p75 < MIN_PRIORITY_MICROLAMPORTS ? MIN_PRIORITY_MICROLAMPORTS : p75 > MAX_PRIORITY_MICROLAMPORTS ? MAX_PRIORITY_MICROLAMPORTS : p75;
}

export async function blockHeight(): Promise<bigint> {
  return BigInt(await solanaRpc<number>("getBlockHeight", [{ commitment: "confirmed" }]));
}

/**
 * Builds, signs, sends and confirms a transaction paid for by this key, with a priority fee. The signed
 * transaction is sent again every couple of seconds until it confirms, so a dropped copy doesn't strand it; once
 * its blockhash has expired it can never land, so the error is final and nothing was spent. `units` caps the
 * compute it may use, which also caps the fee. Returns its signature.
 */
export async function sendWithKey(secret: string, instructions: Instruction[], opts: { units?: number } = {}): Promise<string> {
  const { wire, lastValidBlockHeight } = await signWithKey(secret, instructions, opts);
  return broadcastUntilLanded(wire, { lastValidBlockHeight });
}

/**
 * Sends a fully signed transaction and keeps sending it every couple of seconds until it confirms, since a single
 * copy is easily dropped. Stops for good once its blockhash has expired, when it can never land (nothing was spent).
 * The first send runs preflight, so a transaction that can't work fails at once with the reason. Returns its signature.
 */
export async function broadcastUntilLanded(wire: string, opts: { lastValidBlockHeight?: bigint } = {}): Promise<string> {
  const signature = await sendRawTransaction(wire);
  const blockhash = opts.lastValidBlockHeight === undefined ? decodeTransaction(wire).recentBlockhash : null;
  let lastSend = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, 1_000));
    const status = await signatureStatus(signature);
    if (status?.err) throw new Error(`Solana transaction ${signature} failed on-chain.`);
    if (status?.landed) return signature;
    if (await expired(opts.lastValidBlockHeight, blockhash)) {
      // One last look, in case it landed in the block that ended the wait.
      const last = await signatureStatus(signature);
      if (last?.landed && !last.err) return signature;
      throw new SolanaNotLandedError(signature);
    }
    if (Date.now() - lastSend >= 2_000) {
      lastSend = Date.now();
      await solanaRpc<string>("sendTransaction", [wire, { encoding: "base64", skipPreflight: true, maxRetries: 0 }], { timeoutMs: 6_000, retries: 0 }).catch(() => undefined);
    }
  }
}

async function signatureStatus(signature: string): Promise<{ err: unknown; landed: boolean } | null> {
  const res = await solanaRpc<{ value: Array<{ err: unknown; confirmationStatus?: string } | null> }>("getSignatureStatuses", [[signature]], { timeoutMs: 6_000 }).catch(() => null);
  const status = res?.value?.[0];
  if (!status) return null;
  return { err: status.err, landed: status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized" };
}

/** Whether a transaction's blockhash can no longer land: past its last valid block, or no longer valid at all. */
async function expired(lastValidBlockHeight: bigint | undefined, blockhash: string | null): Promise<boolean> {
  if (lastValidBlockHeight !== undefined) {
    const height = await blockHeight().catch(() => null);
    return height !== null && height > lastValidBlockHeight;
  }
  if (!blockhash) return false;
  const res = await solanaRpc<{ value: boolean }>("isBlockhashValid", [blockhash, { commitment: "processed" }], { timeoutMs: 6_000 }).catch(() => null);
  return res?.value === false;
}

/** Builds and signs a transaction paid for by this key, with a compute limit and a current priority fee. */
export async function signWithKey(secret: string, instructions: Instruction[], opts: { units?: number } = {}): Promise<{ wire: string; lastValidBlockHeight: bigint; microLamports: bigint }> {
  const signer = await createKeyPairSignerFromBytes(parseSolanaSecretKey(secret));
  const writable = new Set<string>([signer.address]);
  for (const ix of instructions) for (const acct of ix.accounts ?? []) if (acct.role === AccountRole.WRITABLE || acct.role === AccountRole.WRITABLE_SIGNER) writable.add(acct.address);
  const [{ blockhash, lastValidBlockHeight }, microLamports] = await Promise.all([latestBlockhash(), priorityFeeMicroLamports([...writable])]);
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(signer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash as Blockhash, lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions([...computeBudgetInstructions(opts.units ?? 60_000, microLamports), ...instructions], m),
  );
  return { wire: getBase64EncodedWireTransaction(await signTransactionMessageWithSigners(message)), lastValidBlockHeight, microLamports };
}

/** The transaction's blockhash expired before it landed, so it never will: nothing was spent. */
export class SolanaNotLandedError extends Error {
  constructor(readonly signature: string) {
    super(`Solana transaction ${signature} didn't land before its blockhash expired.`);
    this.name = "SolanaNotLandedError";
  }
}

/** Sends SOL from the wallet behind this key and waits for it to land. */
export async function sendSolanaLamports(secret: string, to: string, lamports: bigint | number): Promise<string> {
  return sendWithKey(secret, [await solTransferInstruction(secret, to, lamports)], { units: TRANSFER_UNITS });
}

/** A transfer needs very little compute, which keeps the priority fee tiny. */
export const TRANSFER_UNITS = 2_000;

/** The System Program transfer of `lamports` from this key's wallet to `to`. */
export async function solTransferInstruction(secret: string, to: string, lamports: bigint | number): Promise<Instruction> {
  const key = await solanaKey(secret);
  const data = new Uint8Array(12);
  const view = new DataView(data.buffer);
  view.setUint32(0, SYSTEM_TRANSFER, true);
  view.setBigUint64(4, BigInt(lamports), true);
  return {
    programAddress: address(SOLANA_PROGRAMS.system),
    accounts: [
      { address: address(key.address), role: AccountRole.WRITABLE_SIGNER },
      { address: address(to), role: AccountRole.WRITABLE },
    ],
    data,
  };
}

/** An SPL Memo instruction signed by the key's own address, so the memo shows who wrote it. */
export async function memoInstruction(secret: string, memo: string): Promise<Instruction> {
  const key = await solanaKey(secret);
  const data = new TextEncoder().encode(memo);
  if (data.length > 566) throw new Error("A memo can be at most 566 bytes.");
  return {
    programAddress: address(SOLANA_PROGRAMS.memo),
    accounts: [{ address: address(key.address), role: AccountRole.READONLY_SIGNER }],
    data,
  };
}

/** Writes a memo on-chain and waits for it to land. */
export async function writeMemo(secret: string, memo: string): Promise<string> {
  return sendWithKey(secret, [await memoInstruction(secret, memo)]);
}

/** Recent memos written by an address, newest first, as `{ signature, memo }`. */
export async function recentMemos(author: string, limit = 100, before?: string): Promise<Array<{ signature: string; memo: string; blockTime: number | null }>> {
  const rows = await solanaRpc<Array<{ signature: string; memo: string | null; err: unknown; blockTime: number | null }>>("getSignaturesForAddress", [author, { limit, commitment: "confirmed", ...(before ? { before } : {}) }]);
  // The RPC prefixes each memo with its byte length in brackets, e.g. "[79] dawn:thesis:...".
  return rows.filter((r) => !r.err && r.memo).map((r) => ({ signature: r.signature, memo: r.memo!.replace(/^\[\d+\]\s*/, ""), blockTime: r.blockTime }));
}

/** Builds an unsigned transaction with a fresh blockhash. The fee payer signs later (the app's key, or the wallet). */
export async function buildTransaction(feePayer: string, instructions: Instruction[]): Promise<string> {
  const { blockhash, lastValidBlockHeight } = await latestBlockhash();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash as Blockhash, lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

export const COMPUTE_UNIT_PRICE_MICROLAMPORTS = 50_000n;

/** Compute budget for a small transaction the app builds: a tight unit limit and a modest priority fee. */
export function computeBudgetInstructions(units: number, microLamports = COMPUTE_UNIT_PRICE_MICROLAMPORTS): Instruction[] {
  const limit = new Uint8Array(5);
  limit[0] = 2;
  new DataView(limit.buffer).setUint32(1, units, true);
  const price = new Uint8Array(9);
  price[0] = 3;
  new DataView(price.buffer).setBigUint64(1, microLamports, true);
  return [
    { programAddress: address(SOLANA_PROGRAMS.computeBudget), data: limit },
    { programAddress: address(SOLANA_PROGRAMS.computeBudget), data: price },
  ];
}

/** Creates an owner's associated token account if it doesn't exist yet; the payer covers its rent. */
export function createAtaIdempotentInstruction(payer: string, ata: string, owner: string, mint: string, tokenProgram: string): Instruction {
  return {
    programAddress: address(SOLANA_PROGRAMS.associatedToken),
    accounts: [
      { address: address(payer), role: AccountRole.WRITABLE_SIGNER },
      { address: address(ata), role: AccountRole.WRITABLE },
      { address: address(owner), role: AccountRole.READONLY },
      { address: address(mint), role: AccountRole.READONLY },
      { address: address(SOLANA_PROGRAMS.system), role: AccountRole.READONLY },
      { address: address(tokenProgram), role: AccountRole.READONLY },
    ],
    data: Uint8Array.of(1),
  };
}

export function transferCheckedInstruction(args: { source: string; mint: string; destination: string; owner: string; amount: bigint; decimals: number; tokenProgram: string }): Instruction {
  const data = new Uint8Array(10);
  data[0] = 12;
  new DataView(data.buffer).setBigUint64(1, args.amount, true);
  data[9] = args.decimals;
  return {
    programAddress: address(args.tokenProgram),
    accounts: [
      { address: address(args.source), role: AccountRole.WRITABLE },
      { address: address(args.mint), role: AccountRole.READONLY },
      { address: address(args.destination), role: AccountRole.WRITABLE },
      { address: address(args.owner), role: AccountRole.READONLY_SIGNER },
    ],
    data,
  };
}

/** Clears a token account's delegate (SPL Revoke). */
export function revokeInstruction(account: string, owner: string, tokenProgram: string): Instruction {
  return {
    programAddress: address(tokenProgram),
    accounts: [
      { address: address(account), role: AccountRole.WRITABLE },
      { address: address(owner), role: AccountRole.READONLY_SIGNER },
    ],
    data: Uint8Array.of(5),
  };
}

/** Token accounts of an owner, on both token programs, with their mint, raw amount and delegate. */
export async function tokenAccountsOf(owner: string): Promise<Array<{ account: string; program: string; mint: string; raw: bigint; delegate: string | null }>> {
  const out: Array<{ account: string; program: string; mint: string; raw: bigint; delegate: string | null }> = [];
  for (const program of [SOLANA_PROGRAMS.token, SOLANA_PROGRAMS.token2022]) {
    const res = await solanaRpc<{ value: Array<{ pubkey: string; account: { data: { parsed: { info: { mint: string; delegate?: string; tokenAmount: { amount: string } } } } } }> }>(
      "getTokenAccountsByOwner",
      [owner, { programId: program }, { encoding: "jsonParsed", commitment: "confirmed" }],
    );
    for (const entry of res.value) {
      const info = entry.account.data.parsed.info;
      out.push({ account: entry.pubkey, program, mint: info.mint, raw: BigInt(info.tokenAmount.amount), delegate: info.delegate ?? null });
    }
  }
  return out;
}
