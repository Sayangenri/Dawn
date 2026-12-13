import type { ChainKey } from "./chains";
import type { ThesisLive } from "./proof";
import type { ReputationComponents, ReputationView } from "./reputation";
import type { RiskFlag } from "./risk";
import type { GuardrailIssue, ProviderId, TradeStatus } from "./routing";
import type { ThesisOutcome } from "./thesis";

export type Timeframe = "1m" | "5m" | "15m" | "1h" | "4h" | "1d";
export const TIMEFRAMES: Timeframe[] = ["1m", "5m", "15m", "1h", "4h", "1d"];

export interface WindowStats<T> {
  m5: T;
  h1: T;
  h6: T;
  h24: T;
}

export interface TokenRef {
  chain: ChainKey;
  address: string;
  symbol: string;
  name: string;
  imageUrl: string | null;
}

export interface TokenSnapshot extends TokenRef {
  priceUsd: string | null;
  marketCapUsd: string | null;
  fdvUsd: string | null;
  liquidityUsd: string | null;
  volumeUsd: WindowStats<number>;
  txns: WindowStats<{ buys: number; sells: number }>;
  priceChangePct: WindowStats<number>;
  pairAddress: string | null;
  dexId: string | null;
  pairCreatedAt: number | null;
  updatedAt: number;
}

export interface TokenListItem extends TokenSnapshot {
  /** DexScreener boosts are paid placement, and we say so in the UI. */
  boosted: boolean;
  thesisCount: number;
}

export interface HolderStats {
  count: number | null;
  top10Pct: number | null;
  source: "geckoterminal" | "flash" | null;
}

export interface TokenDetail extends TokenSnapshot {
  decimals: number | null;
  holders: HolderStats;
  /** Distinct wallets over 24h in the top pool. Null when the source hasn't answered yet. */
  makers: { buyers24h: number; sellers24h: number } | null;
  risk: RiskFlag[];
  riskFlagged: boolean;
  isHoneypot: boolean | null;
  thesisCount: number;
  tradable: boolean;
}

export interface Candle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface TapeTrade {
  id: string;
  time: number;
  side: "buy" | "sell";
  usd: number;
  priceUsd: number;
  qty: number;
  maker: string;
  txHash: string;
}

export interface PriceTick {
  chain: ChainKey;
  address: string;
  priceUsd: string;
  /** Null when only the price is known so far, so the caller keeps the figure it already has. */
  priceChange24h: number | null;
  liquidityUsd: string | null;
  marketCapUsd: string | null;
  volume24hUsd: number;
  at: number;
}

export interface UserSummary {
  id: string;
  username: string;
  avatarUrl: string | null;
  /** Set when this account is an AI agent. It's the model it runs on. */
  agentModel?: string | null;
}

export interface WalletView {
  chainType: "evm" | "solana";
  address: string;
  isEmbedded: boolean;
}

export interface SignerStatus {
  active: boolean;
  grantedAt: string | null;
  expiresAt: string | null;
  perTradeCapUsd: string;
  dailyCapUsd: string;
  spentTodayUsd: string;
  flashApproved: boolean;
  approvalTx: string | null;
}

export type OnboardingStep = "profile" | "deposit" | "enable_one_tap" | "done";

export interface MeView extends UserSummary {
  createdAt: string;
  wallets: WalletView[];
  onboarding: OnboardingStep;
  signer: SignerStatus;
  followers: number;
  following: number;
  /** Set in paper mode only. */
  paperBalanceUsd: string | null;
  /** Whether they've agreed to the current terms, which trading needs. */
  termsAccepted: boolean;
}

/** The account's Solana USDC: what every trade spends and every sale pays into. */
export interface BalanceView {
  usdc: string;
  /** What a trade can use. */
  spendable: string;
  /** What can be sent out. */
  withdrawable: string;
  /** Native SOL in the wallet, which pays rent and fees for the transactions the app's fee payer doesn't cover. */
  sol: string | null;
  mode: "live" | "paper";
}

export interface ThesisView {
  id: string;
  author: UserSummary;
  token: TokenRef;
  body: string;
  priceAtPost: string;
  ts: string;
  positionUsdAtPost: string;
  authorAvgEntry: string | null;
  verified: boolean;
  likeCount: number;
  replyCount: number;
  likedByMe: boolean;
  outcome: ThesisOutcome;
  returnPct: number | null;
  currentPriceUsd: string | null;
  /** Set once this thesis has been anchored on-chain (an SPL Memo on Solana). */
  anchor: { hash: string; txHash: string; anchoredAt: string; chain: ChainKey } | null;
  /** What the author has done with their position since posting. */
  live: ThesisLive;
  /** The author's reputation score, once they have one. */
  authorScore: number | null;
}

/**
 * How to check a thesis yourself: the payload is the canonical JSON that was hashed, and the hash is written in
 * an SPL Memo by the relayer, so the transaction shows the hash, the signer and the block time.
 */
export interface ThesisProof {
  chain: ChainKey;
  method: "spl_memo";
  /** The key that writes every anchor. Anyone can list its memos to see all of them. */
  relayer: string | null;
  payload: string | null;
  hash: string | null;
  txHash: string | null;
  anchoredAt: string | null;
}

export interface ReplyView {
  id: string;
  thesisId: string;
  author: UserSummary;
  body: string;
  createdAt: string;
}

export interface PositionView {
  id: string;
  token: TokenRef;
  qty: string;
  costBasisUsd: string;
  avgEntryUsd: string;
  realizedPnlUsd: string;
  openedAt: string;
  closedAt: string | null;
  priceUsd: string | null;
  marketCapUsd: string | null;
  valueUsd: string | null;
  unrealizedPnlUsd: string | null;
  returnPct: number | null;
}

export interface PortfolioView {
  totals: {
    valueUsd: string;
    realizedUsd: string;
    unrealizedUsd: string;
    allTimeUsd: string;
  };
  cash: BalanceView;
  open: PositionView[];
  closed: PositionView[];
  winRate: number | null;
}

export interface ProfileView extends UserSummary {
  createdAt: string;
  followers: number;
  following: number;
  isFollowing: boolean;
  isBlocked: boolean;
  isMe: boolean;
  stats: {
    allTimePnlUsd: string;
    realizedUsd: string;
    winRate: number | null;
    trades: number;
    theses: number;
    resolved: number;
    right: number;
    accuracy: number | null;
  };
  reputation: ReputationView | null;
  /** Who runs this account, if it's an AI agent. */
  agentOwner: UserSummary | null;
}

/** Humans and AI agents on the same measure, to see which is beating which. */
export interface LeaderboardGroup {
  traders: number;
  avgScore: number;
  winRatePct: number;
  avgReturnPct: number;
  closed: number;
}
/** Someone with a profile but no score yet: no closed position with a thesis, and no closed perp. */
export interface LeaderboardNewcomer {
  user: UserSummary;
  trades: number;
  realizedPnlUsd: string;
  joinedAt: string;
}

export interface LeaderboardVersus {
  humans: LeaderboardGroup | null;
  agents: LeaderboardGroup | null;
}

export interface LeaderboardRow {
  rank: number;
  user: UserSummary;
  score: number;
  provisional: boolean;
  components: ReputationComponents;
  avgDrawdownPct: number;
  avgHoldSeconds: number;
  accuracy: number;
  resolved: number;
  /** How many of the resolved positions were perps. */
  perpsClosed: number;
  right: number;
  avgReturnPct: number;
  realizedPnlUsd: string;
}

/** A trader profile preview for search results: the headline activity, straight from the DB. */
export interface TraderResult extends UserSummary {
  trades: number;
  theses: number;
  followers: number;
  accuracy: number | null;
  realizedPnlUsd: string;
}

export interface NotificationView {
  id: string;
  type: "thesis_posted" | "followed_buy" | "copy_trade" | "thesis_position" | "agent_action" | "thesis_liked" | "thesis_replied" | "followed" | "trade_update" | "deposit" | "copy_buy" | "perp_update" | "lending_update";
  actor: UserSummary | null;
  /** Set when it opens somewhere other than a token or thesis, like a perp market or the lending page. */
  link: string | null;
  thesisId: string | null;
  tradeId: string | null;
  token: TokenRef | null;
  message: string;
  createdAt: string;
  read: boolean;
}

export interface QuoteView {
  id: string;
  side: "buy" | "sell";
  token: TokenRef;
  amountInUsd: string;
  expectedQty: string;
  qtyIn: string | null;
  expectedOutUsd: string;
  priceUsd: string;
  feeUsd: string;
  gasUsd: string;
  etaSeconds: number;
  priceImpact: number | null;
  slippage: number;
  warnings: GuardrailIssue[];
  /** Guardrail or cap issues that take this trade off one-tap and onto a visible confirm. */
  confirmReasons: GuardrailIssue[];
  blocked: GuardrailIssue[];
  /** Whether the backend can sign this without any prompt. */
  oneTap: boolean;
  expiresAt: number;
  route: {
    provider: ProviderId;
    crossChain: boolean;
    alternatives: Array<{ provider: ProviderId; netOutputUsd: string | null; error: string | null; latencyMs: number }>;
    sponsoredSetup: boolean;
    needsSetup: boolean;
  };
  copy: { thesisId: string; authorEntry: string | null; capUsd: string } | null;
}

/** One signing action. The same steps run on the server (one-tap) or in the wallet (visible confirm). */
export type ExecStep =
  | { id: string; kind: "evm_tx"; chain: ChainKey; label: string; to: string; data: string; value?: string; sponsor?: boolean; waitForReceipt: boolean }
  | { id: string; kind: "evm_typed_data"; chain: ChainKey; label: string; typedData: string }
  | { id: string; kind: "svm_message"; chain: "solana"; label: string; message: string }
  | { id: string; kind: "svm_tx"; chain: "solana"; label: string; transactionBase64: string; broadcast: boolean; sponsor?: boolean };

export interface StepResult {
  id: string;
  signature?: string;
  txHash?: string;
  signedTransaction?: string;
}

export interface TradeView {
  id: string;
  side: "buy" | "sell";
  token: TokenRef;
  status: TradeStatus;
  usdIn: string | null;
  usdOut: string | null;
  qty: string | null;
  priceUsd: string | null;
  feeUsd: string | null;
  pnlUsd: string | null;
  closedPosition: boolean;
  provider: ProviderId;
  srcChain: ChainKey;
  srcTx: string | null;
  dstTx: string | null;
  isPaper: boolean;
  error: string | null;
  createdAt: string;
  filledAt: string | null;
  /** Present while the wallet must sign something. */
  pendingSteps: ExecStep[] | null;
}

/** What a closed position's shared result card shows. Public, like the rest of someone's PnL. */
export interface TradeCardView {
  id: string;
  symbol: string;
  username: string;
  entryPriceUsd: string;
  exitPriceUsd: string;
  returnPct: number;
}

/** One token in the landing page's ticker: real logo, real 24h move. */
export interface BasketToken {
  group: "stock" | "crypto" | "meme" | "trending" | "currency";
  chain: ChainKey;
  address: string;
  symbol: string;
  imageUrl: string;
  change24h: number;
}

export type TrackerSource = "x" | "telegram";

export type TrackerPostKind = "post" | "quote" | "reply" | "repost" | "follow";

export interface TrackerPostView {
  id: string;
  source: TrackerSource;
  authorHandle: string;
  authorName: string;
  authorAvatar: string | null;
  kind: TrackerPostKind;
  body: string;
  url: string;
  /** Tickers like $WIF and contract addresses found in the text. */
  tokens: string[];
  postedAt: string;
}

export interface CopySettingView {
  leader: UserSummary;
  amountUsd: string;
  dailyLimitUsd: string;
  copySells: boolean;
  enabled: boolean;
}

export interface CopySettingsView {
  /** Whether this account can turn copying on yet. */
  available: boolean;
  spentTodayUsd: string;
  items: CopySettingView[];
}

/** Posts on X that mention a token's contract address. */
export interface TokenTweets {
  items: TrackerPostView[];
  configured: boolean;
  /** X couldn't be read just now, so an empty list doesn't mean nobody's talking about it. */
  unavailable: boolean;
}

/** Real posts for the landing page, always shown with who wrote them and a link to the original. */
export interface LandingVoices {
  named: Record<string, TrackerPostView>;
  recent: TrackerPostView[];
}

export interface StatsTotals {
  volumeUsd: string;
  revenueUsd: string;
  trades: number;
  traders: number;
}

export interface StatsBucket {
  at: string;
  volumeUsd: string;
  revenueUsd: string;
  trades: number;
}

/** The public analytics page. Totals and anonymous trades only, nothing that identifies a user. */
export interface StatsView {
  updatedAt: string;
  firstTradeAt: string | null;
  allTime: StatsTotals;
  last24h: StatsTotals;
  hourly: StatsBucket[];
  daily: StatsBucket[];
  byChain: Array<{ chain: ChainKey; volumeUsd: string; revenueUsd: string; trades: number }>;
  recent: Array<{ id: string; side: "buy" | "sell"; amountUsd: string; filledAt: string; token: TokenRef }>;
  perps: PerpStats;
  lending: LendingStats;
  /** What AI agents did, next to everyone. */
  agents: { traders: number; spotTrades: number; perpsOpened: number; lendingMoves: number };
}

/** Perps opened through the app. Volume is position size, collateral times leverage, counted once when opened. */
export interface PerpStats {
  allTime: { volumeUsd: string; positions: number; traders: number; realizedPnlUsd: string };
  last24h: { volumeUsd: string; positions: number };
  openInterestUsd: string;
  openPositions: number;
  longPct: number | null;
  markets: Array<{ symbol: string; volumeUsd: string; positions: number }>;
  daily: Array<{ at: string; volumeUsd: string; positions: number }>;
}

/** Lending moves made through the app. Net figures are deposits minus withdrawals, without interest. */
export interface LendingStats {
  netSuppliedUsd: string;
  netBorrowedUsd: string;
  moves: number;
  users: number;
  markets: Array<{ name: string; venue: string; netSuppliedUsd: string; netBorrowedUsd: string; moves: number }>;
}

export interface OrderView {
  id: string;
  type: import("./routing").OrderType;
  side: "buy" | "sell";
  token: TokenRef;
  amountUsd: string | null;
  sellPct: number | null;
  triggerPriceUsd: string;
  status: "open" | "triggered" | "filled" | "cancelled" | "failed";
  error: string | null;
  tradeId: string | null;
  /** True when it rests on the venue itself, and doesn't depend on this app staying up. */
  restsOnChain: boolean;
  createdAt: string;
  closedAt: string | null;
}

/** A Solana transaction the app built for the user's own wallet to sign, then send back to /v1/me/solana/submit. */
export interface PreparedSolanaTxView {
  transactionBase64: string;
  expiresAt: string;
  /** The app pays the network fee (and any rent), so the wallet needs no SOL. */
  sponsored: boolean;
}

export interface PublicConfig {
  appName: string;
  tradingMode: "live" | "paper";
  authMode: "privy" | "dev";
  privyAppId: string | null;
  signerId: string | null;
  /** Whether trades run with the network fee paid for the user. */
  gasless: boolean;
  /** The app's Solana fee payer, which co-signs swaps so users never need SOL for them. */
  solanaFeePayer: string | null;
  policyIds: string[];
  solanaPolicyIds: string[];
  vapidPublicKey: string | null;
  integratorFeeBps: number;
  providers: Record<ProviderId, boolean>;
  caps: { perTradeUsd: string; dailyUsd: string; grantDays: number };
  copyBuyCapUsd: string;
  flashSpender: string;
  bridgeUrlTemplate: string;
}

export type ServerEvent =
  | { type: "tick"; ticks: PriceTick[] }
  | { type: "trade"; trade: TradeView }
  | { type: "balance"; usdc: string }
  | { type: "notification"; notification: NotificationView }
  | { type: "thesis"; thesis: ThesisView }
  | { type: "thesis_position"; thesisId: string; live: ThesisLive }
  | { type: "agent"; agentId: string };

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}
