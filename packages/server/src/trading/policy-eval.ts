import { SOLANA_PROGRAMS } from "@dawn/core";
import { getBase58Decoder } from "@solana/kit";
import { decodeTransaction, type DecodedInstruction, type DecodedTransaction } from "../solana";

/**
 * A local model of how Privy evaluates a Solana signer policy, so a transaction can be checked against the rules
 * without asking Privy to sign it. It follows the semantics the policy module documents: every instruction is
 * judged on its own, one matching DENY refuses the whole request, and every instruction needs a matching ALLOW.
 * Account-address fields resolve only from static keys, as Privy's do.
 */

export interface PolicyCondition {
  field_source: string;
  field: string;
  operator: string;
  value: string | string[];
}

export interface PolicyRule {
  name: string;
  method: string;
  action: "ALLOW" | "DENY";
  conditions: PolicyCondition[];
}

export interface PolicyVerdict {
  allowed: boolean;
  /** Why it's refused, naming the instruction, or null when allowed. */
  reason: string | null;
}

const TOKEN_NAMES: Record<number, string> = {
  0: "InitializeMint",
  1: "InitializeAccount",
  2: "InitializeMultisig",
  3: "Transfer",
  4: "Approve",
  5: "Revoke",
  6: "SetAuthority",
  7: "MintTo",
  8: "Burn",
  9: "CloseAccount",
  10: "FreezeAccount",
  11: "ThawAccount",
  12: "TransferChecked",
  13: "ApproveChecked",
  14: "MintToChecked",
  15: "BurnChecked",
  16: "InitializeAccount2",
  17: "SyncNative",
  18: "InitializeAccount3",
  19: "InitializeMultisig2",
  20: "InitializeMint2",
  21: "GetAccountDataSize",
  22: "InitializeImmutableOwner",
  23: "AmountToUiAmount",
  24: "UiAmountToAmount",
};

/** Privy's own names for System Program instructions. */
const SYSTEM_NAMES: Record<number, string> = {
  0: "Create",
  1: "Assign",
  2: "Transfer",
  3: "CreateWithSeed",
  4: "AdvanceNonceAccount",
  5: "WithdrawNonceAccount",
  6: "InitializeNonceAccount",
  7: "AuthorizeNonceAccount",
  8: "Allocate",
  9: "AllocateWithSeed",
  10: "AssignWithSeed",
  11: "TransferWithSeed",
  12: "UpgradeNonceAccount",
};

/** Which account (by position) or data value each named field reads, per instruction. */
const TOKEN_FIELDS: Record<string, Record<string, number | "amount">> = {
  Transfer: { source: 0, destination: 1, authority: 2, amount: "amount" },
  TransferChecked: { source: 0, mint: 1, destination: 2, authority: 3, amount: "amount" },
  Burn: { account: 0, mint: 1, authority: 2, amount: "amount" },
  MintTo: { mint: 0, account: 1, authority: 2, amount: "amount" },
  CloseAccount: { account: 0, destination: 1, authority: 2 },
  InitializeAccount3: { account: 0, mint: 1 },
};

function u64At(data: Uint8Array, at: number): bigint | undefined {
  if (data.length < at + 8) return undefined;
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(at, true);
}

function u32At(data: Uint8Array, at: number): number | undefined {
  if (data.length < at + 4) return undefined;
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(at, true);
}

const isToken = (ix: DecodedInstruction) => ix.programId === SOLANA_PROGRAMS.token || ix.programId === SOLANA_PROGRAMS.token2022;
const isSystem = (ix: DecodedInstruction) => ix.programId === SOLANA_PROGRAMS.system;

/** The instruction's name as Privy would see it, or null when it isn't a token or System Program instruction. */
export function privyInstructionName(ix: DecodedInstruction): string | null {
  if (isToken(ix)) return TOKEN_NAMES[ix.data[0] ?? -1] ?? `TokenInstruction${ix.data[0]}`;
  if (isSystem(ix)) {
    const tag = u32At(ix.data, 0);
    return tag === undefined ? null : (SYSTEM_NAMES[tag] ?? `SystemInstruction${tag}`);
  }
  return null;
}

/** Reads one condition's field from one instruction. Undefined means the field doesn't apply, so the condition fails. */
function fieldValue(tx: DecodedTransaction, ix: DecodedInstruction, c: PolicyCondition): string | undefined {
  const key = (position: number) => {
    const index = ix.accountIndexes[position];
    return index === undefined ? undefined : tx.staticAccounts[index];
  };
  if (c.field_source === "solana_program_instruction") return c.field === "programId" ? (ix.programId ?? undefined) : undefined;
  if (c.field_source === "solana_system_program_instruction") {
    if (!isSystem(ix)) return undefined;
    const name = privyInstructionName(ix);
    if (c.field === "instructionName") return name ?? undefined;
    if (name !== "Transfer") return undefined;
    if (c.field === "Transfer.from") return key(0);
    if (c.field === "Transfer.to") return key(1);
    if (c.field === "Transfer.lamports") return u64At(ix.data, 4)?.toString();
    return undefined;
  }
  if (c.field_source === "solana_token_program_instruction") {
    if (!isToken(ix)) return undefined;
    const name = privyInstructionName(ix);
    if (c.field === "instructionName") return name ?? undefined;
    const [instruction, field] = c.field.split(".");
    if (instruction !== name || !field) return undefined;
    if (instruction === "InitializeAccount3" && field === "owner") {
      if (ix.data.length < 33) return undefined;
      return getBase58Decoder().decode(ix.data.subarray(1, 33));
    }
    const where = TOKEN_FIELDS[instruction]?.[field];
    if (where === undefined) return undefined;
    return where === "amount" ? u64At(ix.data, 1)?.toString() : key(where);
  }
  return undefined;
}

function compare(actual: string, operator: string, expected: string | string[]): boolean {
  const list = Array.isArray(expected) ? expected : [expected];
  const numeric = (a: string, b: string, test: (x: bigint, y: bigint) => boolean) => {
    try {
      return test(BigInt(a), BigInt(b));
    } catch {
      return false;
    }
  };
  switch (operator) {
    case "eq":
      return list.length === 1 && actual === list[0];
    case "in":
      return list.includes(actual);
    case "gt":
      return numeric(actual, list[0]!, (x, y) => x > y);
    case "gte":
      return numeric(actual, list[0]!, (x, y) => x >= y);
    case "lt":
      return numeric(actual, list[0]!, (x, y) => x < y);
    case "lte":
      return numeric(actual, list[0]!, (x, y) => x <= y);
    case "starts_with":
      return actual.startsWith(list[0]!);
    case "ends_with":
      return actual.endsWith(list[0]!);
    case "contains":
      return actual.includes(list[0]!);
    default:
      return false;
  }
}

function ruleMatches(tx: DecodedTransaction, ix: DecodedInstruction, rule: PolicyRule): boolean {
  return rule.conditions.every((c) => {
    const actual = fieldValue(tx, ix, c);
    return actual !== undefined && compare(actual, c.operator, c.value);
  });
}

function describe(tx: DecodedTransaction, ix: DecodedInstruction, position: number): string {
  const name = privyInstructionName(ix);
  return `instruction ${position} (${ix.programId ?? "lookup-table program"}${name ? ` ${name}` : ""})`;
}

/** Would Privy sign this Solana transaction under these rules, with this method? */
export function evaluateSolanaTransaction(rules: PolicyRule[], method: string, base64: string): PolicyVerdict {
  return evaluateDecoded(rules, method, decodeTransaction(base64));
}

export function evaluateDecoded(rules: PolicyRule[], method: string, tx: DecodedTransaction): PolicyVerdict {
  const forMethod = rules.filter((r) => r.method === method);
  for (const [position, ix] of tx.instructions.entries()) {
    const deny = forMethod.find((r) => r.action === "DENY" && ruleMatches(tx, ix, r));
    if (deny) return { allowed: false, reason: `${describe(tx, ix, position)} matches DENY "${deny.name}"` };
  }
  for (const [position, ix] of tx.instructions.entries()) {
    if (!forMethod.some((r) => r.action === "ALLOW" && ruleMatches(tx, ix, r))) return { allowed: false, reason: `${describe(tx, ix, position)} matches no ALLOW rule` };
  }
  return { allowed: true, reason: null };
}

/** Would Privy sign this message under these rules? */
export function evaluateMessage(rules: PolicyRule[], message: string): PolicyVerdict {
  const forMethod = rules.filter((r) => r.method === "signMessage");
  const matches = (r: PolicyRule) => r.conditions.every((c) => c.field_source === "message" && c.field === "content" && compare(message, c.operator, c.value));
  const deny = forMethod.find((r) => r.action === "DENY" && matches(r));
  if (deny) return { allowed: false, reason: `matches DENY "${deny.name}"` };
  return forMethod.some((r) => r.action === "ALLOW" && matches(r)) ? { allowed: true, reason: null } : { allowed: false, reason: "matches no ALLOW rule" };
}
