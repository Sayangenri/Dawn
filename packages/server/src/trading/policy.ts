import { FLASH_ALLOWANCE, PACIFICA_SIGNED_TYPES, PERMIT2, SOLANA_PROGRAMS, SOLANA_USDC } from "@dawn/core";
import { SMART_ACCOUNT_IMPLEMENTATION } from "./sponsor";

/**
 * What the app's server signer may do with a person's wallets, enforced by Privy. The server checks every
 * transaction itself before signing; these rules are the second line, so a compromised server still can't move
 * funds out.
 *
 * Privy evaluates every Solana instruction on its own: one matching DENY refuses the whole request, and every
 * instruction needs some ALLOW. Program ids and instruction names are checked even when a transaction loads
 * accounts from lookup tables (Jupiter's and Kamino's do); account-address conditions only work on static keys.
 */

/** Privy's docs don't say how addresses are compared, so both spellings are listed. */
const anyCase = (addresses: string[]) => [...new Set(addresses.flatMap((a) => [a, a.toLowerCase()]))];

/** Only Flash and Permit2 ever get an approval: selling a token that lives on an EVM chain goes through Flash. */
const APPROVABLE_SPENDERS = anyCase([FLASH_ALLOWANCE, PERMIT2]);

const APPROVE_ABI = [
  {
    type: "function" as const,
    name: "approve",
    stateMutability: "nonpayable" as const,
    inputs: [
      { name: "spender", type: "address" },
      { name: "amount", type: "uint256" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
];

/** We sign and broadcast through our own RPC, except sponsored sends, so both methods are covered. */
const EVM_TX_METHODS = ["eth_signTransaction", "eth_sendTransaction", "eth_signUserOperation"] as const;
/** Swaps and lending are sign-only (Jupiter or the app sends them); setup transactions are signed and sent. */
const SOLANA_TX_METHODS = ["signAndSendTransaction", "signTransaction"] as const;

/** The programs a wallet's transactions may call at the top level. Routes run inside these. */
export const SOLANA_ALLOWED_PROGRAMS = [
  SOLANA_PROGRAMS.computeBudget,
  SOLANA_PROGRAMS.associatedToken,
  SOLANA_PROGRAMS.token,
  SOLANA_PROGRAMS.token2022,
  SOLANA_PROGRAMS.jupiterV6,
  SOLANA_PROGRAMS.jupiterZ,
  SOLANA_PROGRAMS.jupiterLend,
  SOLANA_PROGRAMS.kaminoLend,
  SOLANA_PROGRAMS.kaminoFarms,
  SOLANA_PROGRAMS.pacifica,
  SOLANA_PROGRAMS.memo,
  // Kamino's first deposit for a wallet creates a lookup table for it. A table only lists addresses; the most a
  // misuse could cost is the table's rent.
  SOLANA_PROGRAMS.addressLookupTable,
] as const;

/** Pacifica's signed requests are its canonical JSON: keys sorted, so every one starts with the data field. */
export const PACIFICA_MESSAGE_PREFIX = '{"data":{';
/** ...and ends with its type, the last key. */
export const pacificaMessageSuffix = (type: string) => `"type":"${type}"}`;

export const evmRules = () => [
  {
    name: "Cancel Flash orders",
    method: "personal_sign" as const,
    action: "ALLOW" as const,
    conditions: [{ field_source: "message" as const, field: "content" as const, operator: "starts_with" as const, value: "Definitive Flash v1 — Cancel Order\nOrder: " }],
  },
  {
    // Gasless wallets upgrade to this one contract, and nothing else.
    name: "Upgrade to the known account only",
    method: "eth_sign7702Authorization" as const,
    action: "ALLOW" as const,
    conditions: [{ field_source: "ethereum_7702_authorization" as const, field: "contract" as const, operator: "in" as const, value: anyCase([SMART_ACCOUNT_IMPLEMENTATION]) }],
  },
  {
    name: "Sign Flash orders",
    method: "eth_signTypedData_v4" as const,
    action: "ALLOW" as const,
    conditions: [{ field_source: "ethereum_typed_data_domain" as const, field: "verifyingContract" as const, operator: "in" as const, value: anyCase([FLASH_ALLOWANCE]) }],
  },
  {
    name: "Sign Permit2 approvals",
    method: "eth_signTypedData_v4" as const,
    action: "ALLOW" as const,
    conditions: [{ field_source: "ethereum_typed_data_domain" as const, field: "verifyingContract" as const, operator: "in" as const, value: anyCase([PERMIT2]) }],
  },
  ...EVM_TX_METHODS.map((method) => ({
    name: `Approve known spenders (${method})`,
    method,
    action: "ALLOW" as const,
    conditions: [
      {
        field_source: "ethereum_calldata" as const,
        field: "approve.spender",
        abi: APPROVE_ABI,
        operator: "in" as const,
        value: APPROVABLE_SPENDERS,
      },
    ],
  })),
];

/** The System Program instruction names Privy's policy engine accepts, as its validation error lists them. */
export const PRIVY_SYSTEM_INSTRUCTIONS = [
  "Create",
  "Assign",
  "Transfer",
  "CreateWithSeed",
  "AdvanceNonceAccount",
  "WithdrawNonceAccount",
  "AuthorizeNonceAccount",
  "Allocate",
  "AllocateWithSeed",
  "AssignWithSeed",
  "TransferWithSeed",
] as const;

/**
 * When the app's payer covers a Jupiter swap, Jupiter has the wallet pay part of that cost back to the payer in SOL
 * (about 0.00075 SOL seen). That's the one SOL transfer a wallet may make, to the payer only, up to this.
 */
export const MAX_PAYER_REFUND_LAMPORTS = 10_000_000n;

/**
 * Token-program instructions venues send at the top level: delegations (Flash), revokes, account setup, and closing
 * the temporary or emptied accounts a swap leaves behind.
 */
const AGENT_TOKEN_INSTRUCTIONS = ["Approve", "ApproveChecked", "Revoke", "SyncNative", "InitializeAccount3", "InitializeImmutableOwner", "CloseAccount"];

/**
 * Solana rules. Privy allows a transaction only when every instruction matches an ALLOW rule and none matches a
 * DENY rule, and it has no "not equal" test, so the two kinds of wallet are built differently:
 *
 * - A person's wallet: every known program is allowed, and the token moves the app never needs (Transfer,
 *   TransferChecked, Burn, SetAuthority) are denied outright. Their own withdrawals are signed by them, not here.
 *
 * CloseAccount is allowed: Jupiter closes the temporary accounts a route passes through, and the token account a
 * full sell empties, on most swaps. The token program only closes an empty account (or a wrapped-SOL one), so the
 * most a close can move is that account's rent and any wrapped SOL in it. The server's own check still refuses a
 * close whose rent goes to anyone but the wallet; Privy can't express "the same wallet" in a shared policy.
 * - An agent's wallet (`returnTo` set, the owner's USDC token account): the token programs aren't allowed as a
 *   whole. Only the setup instructions venues use are, plus exactly one transfer: USDC, to the owner.
 */
export const solanaRules = (opts: { returnTo?: string; payer?: string | null } = {}) => {
  const agent = !!opts.returnTo;
  const tokenPrograms: string[] = [SOLANA_PROGRAMS.token, SOLANA_PROGRAMS.token2022];
  const programs = agent ? SOLANA_ALLOWED_PROGRAMS.filter((p) => !tokenPrograms.includes(p)) : [...SOLANA_ALLOWED_PROGRAMS];
  return [
    // Refused outright. Venues move funds through their own programs; Flash pulls through its own delegation.
    ...SOLANA_TX_METHODS.map((method) => ({
      name: `No direct token moves (${method})`,
      method,
      action: "DENY" as const,
      conditions: [
        {
          field_source: "solana_token_program_instruction" as const,
          field: "instructionName" as const,
          operator: "in" as const,
          // SetAuthority would hand a token account to someone else, which no venue ever needs.
          value: agent ? ["Transfer", "Burn", "SetAuthority"] : ["Transfer", "TransferChecked", "Burn", "SetAuthority"],
        },
      ],
    })),
    // No SOL transfer is ever large. Privy has no "not equal" test, so the one allowed transfer (below) can't be carved
    // out of a deny; instead every transfer over the cap is denied, and any other transfer simply has no ALLOW.
    ...SOLANA_TX_METHODS.map((method) => ({
      name: `No large SOL sends (${method})`,
      method,
      action: "DENY" as const,
      conditions: [
        { field_source: "solana_system_program_instruction" as const, field: "instructionName" as const, operator: "eq" as const, value: "Transfer" },
        { field_source: "solana_system_program_instruction" as const, field: "Transfer.lamports" as const, operator: "gt" as const, value: MAX_PAYER_REFUND_LAMPORTS.toString() },
      ],
    })),
    ...(opts.payer
      ? SOLANA_TX_METHODS.map((method) => ({
          // All three hold at once: a transfer, to the app's own payer, no more than the cap.
          name: `Repay fee payer (${method})`,
          method,
          action: "ALLOW" as const,
          conditions: [
            { field_source: "solana_system_program_instruction" as const, field: "instructionName" as const, operator: "eq" as const, value: "Transfer" },
            { field_source: "solana_system_program_instruction" as const, field: "Transfer.to" as const, operator: "eq" as const, value: opts.payer! },
            { field_source: "solana_system_program_instruction" as const, field: "Transfer.lamports" as const, operator: "lte" as const, value: MAX_PAYER_REFUND_LAMPORTS.toString() },
          ],
        }))
      : []),
    ...SOLANA_TX_METHODS.map((method) => ({
      name: `Known programs only (${method})`,
      method,
      action: "ALLOW" as const,
      conditions: [{ field_source: "solana_program_instruction" as const, field: "programId" as const, operator: "in" as const, value: programs }],
    })),
    ...(agent
      ? SOLANA_TX_METHODS.flatMap((method) => [
          {
            name: `Token setup (${method})`,
            method,
            action: "ALLOW" as const,
            conditions: [{ field_source: "solana_token_program_instruction" as const, field: "instructionName" as const, operator: "in" as const, value: AGENT_TOKEN_INSTRUCTIONS }],
          },
          {
            // All three must hold at once: a transfer, to the owner's USDC account, of USDC.
            name: `USDC to owner only (${method})`,
            method,
            action: "ALLOW" as const,
            conditions: [
              { field_source: "solana_token_program_instruction" as const, field: "instructionName" as const, operator: "eq" as const, value: "TransferChecked" },
              { field_source: "solana_token_program_instruction" as const, field: "TransferChecked.destination" as const, operator: "eq" as const, value: opts.returnTo! },
              { field_source: "solana_token_program_instruction" as const, field: "TransferChecked.mint" as const, operator: "eq" as const, value: SOLANA_USDC },
            ],
          },
        ])
      : []),
    ...SOLANA_TX_METHODS.map((method) => ({
      // Venues open accounts (a lending obligation, a token account) from the wallet. Nothing else on the System Program.
      // Privy names the System Program's instructions itself: CreateAccount is "Create", CreateAccountWithSeed is
      // "CreateWithSeed". Any other spelling fails its validation (see PRIVY_SYSTEM_INSTRUCTIONS).
      name: `Open accounts (${method})`,
      method,
      action: "ALLOW" as const,
      conditions: [{ field_source: "solana_system_program_instruction" as const, field: "instructionName" as const, operator: "in" as const, value: ["Create", "CreateWithSeed"] }],
    })),
    {
      name: "Sign Flash order messages",
      method: "signMessage" as const,
      action: "ALLOW" as const,
      conditions: [{ field_source: "message" as const, field: "content" as const, operator: "starts_with" as const, value: "DFS|" }],
    },
    // Pacifica's canonical JSON sorts its keys, so "type" is always the last one and the message ends with it. One
    // rule per request type the app sends (orders, TP/SL, leverage, margin, the builder fee, and withdrawals, which
    // Pacifica only pays to the account's own wallet). Anything else, like binding an agent key or moving funds to
    // a subaccount, isn't signable even by a compromised server.
    ...PACIFICA_SIGNED_TYPES.map((type) => ({
      name: `Sign Pacifica ${type}`,
      method: "signMessage" as const,
      action: "ALLOW" as const,
      conditions: [
        { field_source: "message" as const, field: "content" as const, operator: "starts_with" as const, value: PACIFICA_MESSAGE_PREFIX },
        { field_source: "message" as const, field: "content" as const, operator: "ends_with" as const, value: pacificaMessageSuffix(type) },
      ],
    })),
  ];
};

/** An agent's wallet: the usual rules, plus one way out, USDC back to its owner. */
export const agentSolanaRules = (ownerUsdcAccount: string, payer?: string | null) => solanaRules({ returnTo: ownerUsdcAccount, payer });
