import type { ChainKey } from "./chains";
import type { AgentActivity, AgentDecisionView, AgentDetailView, AgentMessageView, AgentModelView, AgentRunView, AgentsView, PublicAgentView } from "./agents";
import type { OrderType } from "./routing";
import type { LendingActionInput, LendingActionView, LendingMarketView, LendingPositionView, LendingSummaryView } from "./lending";
import type { StocksView } from "./stocks";
import type { PerpAccountView, PerpAssetClass, PerpMarketView, PerpOpenInput, PerpPositionView } from "./perps";
import type { CreateAgentInput, UpdateAgentInput } from "./schemas";
import type { CopySettingInput } from "./schemas";
import type {
  ApiErrorBody,
  BalanceView,
  Candle,
  BasketToken,
  CopySettingsView,
  LandingVoices,
  LeaderboardNewcomer, LeaderboardRow,
  LeaderboardVersus,
  TokenTweets,
  MeView,
  NotificationView,
  OrderView,
  Page,
  PortfolioView,
  ProfileView,
  PublicConfig,
  QuoteView,
  ReplyView,
  SignerStatus,
  StepResult,
  TapeTrade,
  ThesisProof,
  StatsView,
  TrackerPostKind,
  TrackerPostView,
  TrackerSource,
  ThesisView,
  Timeframe,
  TokenDetail,
  PreparedSolanaTxView,
  TokenListItem,
  TraderResult,
  TradeView,
} from "./types";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ApiClientOptions {
  baseUrl: string;
  getToken?: () => Promise<string | null> | string | null;
  fetch?: typeof fetch;
}

type Query = Record<string, string | number | boolean | undefined | null>;

/** Typed client for the API. No DOM or Node dependencies, so a later Expo app reuses it as is. */
export class ApiClient {
  constructor(private readonly options: ApiClientOptions) {}

  private async request<T>(method: string, path: string, opts: { query?: Query; body?: unknown } = {}): Promise<T> {
    const url = new URL(path, this.options.baseUrl);
    for (const [key, value] of Object.entries(opts.query ?? {})) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = { accept: "application/json" };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const token = await this.options.getToken?.();
    if (token) headers.authorization = `Bearer ${token}`;
    const doFetch = this.options.fetch ?? fetch;
    const res = await doFetch(url.toString(), {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      throw new ApiError(res.status, "bad_response", "The server sent an unreadable response.");
    }
    if (!res.ok) {
      const err = (json as ApiErrorBody | undefined)?.error;
      throw new ApiError(res.status, err?.code ?? "error", err?.message ?? `Request failed (${res.status})`, err?.details);
    }
    return json as T;
  }

  config = () => this.request<PublicConfig>("GET", "/v1/config");

  devLogin = (handle: string) => this.request<{ token: string }>("POST", "/v1/auth/dev", { body: { handle } });
  me = () => this.request<MeView>("GET", "/v1/me");
  syncMe = () => this.request<MeView>("POST", "/v1/me/sync", { body: {} });
  updateMe = (body: { username?: string; avatarUrl?: string | null }) => this.request<MeView>("PATCH", "/v1/me", { body });
  balance = () => this.request<BalanceView>("GET", "/v1/me/balance");
  prepareWithdrawal = (body: { to: string; amountUsd: string }) => this.request<PreparedSolanaTxView>("POST", "/v1/me/withdraw/prepare", { body });
  submitSolanaTx = (signedTransaction: string) => this.request<{ signature: string; kind: string }>("POST", "/v1/me/solana/submit", { body: { signedTransaction } });
  perpMarkets = (query: { assetClass?: PerpAssetClass; q?: string } = {}) => this.request<{ items: PerpMarketView[] }>("GET", "/v1/perps/markets", { query });
  perpMarket = (symbol: string) => this.request<PerpMarketView>("GET", `/v1/perps/markets/${encodeURIComponent(symbol)}`);
  perpCandles = (symbol: string, tf: Timeframe) => this.request<{ items: Candle[] }>("GET", `/v1/perps/markets/${encodeURIComponent(symbol)}/candles`, { query: { tf } });
  perpAccount = () => this.request<PerpAccountView>("GET", "/v1/perps/account");
  withdrawPerpBalance = (body: { amountUsd?: string; max?: boolean }) => this.request<PerpAccountView>("POST", "/v1/perps/account/withdraw", { body });
  depositPerpBalance = (body: { amountUsd?: string; max?: boolean }) => this.request<PerpAccountView>("POST", "/v1/perps/account/deposit", { body });
  perpPositions = (status?: "open" | "closed") => this.request<{ items: PerpPositionView[] }>("GET", "/v1/perps/positions", { query: status ? { status } : {} });
  openPerp = (body: PerpOpenInput) => this.request<PerpPositionView>("POST", "/v1/perps/positions", { body });
  closePerp = (id: string, percent = 100) => this.request<PerpPositionView>("POST", `/v1/perps/positions/${id}/close`, { body: { percent } });
  updatePerpTpSl = (id: string, body: { takeProfit?: number | null; stopLoss?: number | null }) => this.request<PerpPositionView>("PUT", `/v1/perps/positions/${id}/tpsl`, { body });
  updatePerpMargin = (id: string, body: { action: "add" | "remove"; amountUsd: number }) => this.request<PerpPositionView>("POST", `/v1/perps/positions/${id}/margin`, { body });
  stocks = () => this.request<StocksView>("GET", "/v1/stocks");
  lendingMarkets = () => this.request<{ items: LendingMarketView[] }>("GET", "/v1/lending/markets");
  lendingMe = () => this.request<LendingSummaryView>("GET", "/v1/lending/me");
  lendingActions = () => this.request<{ items: LendingActionView[] }>("GET", "/v1/lending/actions");
  previewLending = (body: LendingActionInput) => this.request<{ asset: string; amount: string; steps: string[] }>("POST", "/v1/lending/preview", { body });
  lend = (body: LendingActionInput) => this.request<LendingActionView>("POST", "/v1/lending/actions", { body });
  userLending = (username: string) =>
    this.request<{ positions: LendingPositionView[]; totalSuppliedUsd: string; totalBorrowedUsd: string; actions: LendingActionView[] }>("GET", `/v1/users/${username}/lending`);
  acceptTerms = (version: string) => this.request<MeView>("POST", "/v1/me/terms", { body: { version } });

  marketList = (query: { tab: "trending" | "new"; chain?: ChainKey }) =>
    this.request<{ items: TokenListItem[]; attribution: string }>("GET", "/v1/market/tokens", { query });
  search = (q: string, chain?: ChainKey) =>
    this.request<{ items: TokenListItem[] }>("GET", "/v1/market/search", { query: { q, chain } });
  searchUsers = (q: string) => this.request<{ items: TraderResult[] }>("GET", "/v1/users/search", { query: { q } });
  token = (chain: ChainKey, address: string) => this.request<TokenDetail>("GET", `/v1/tokens/${chain}/${address}`);
  candles = (chain: ChainKey, address: string, tf: Timeframe) =>
    this.request<{ candles: Candle[]; attribution: string }>("GET", `/v1/tokens/${chain}/${address}/candles`, { query: { tf } });
  tape = (chain: ChainKey, address: string) =>
    this.request<{ items: TapeTrade[] }>("GET", `/v1/tokens/${chain}/${address}/trades`);
  myPosition = (chain: ChainKey, address: string) =>
    this.request<{ position: PortfolioView["open"][number] | null }>("GET", `/v1/tokens/${chain}/${address}/position`);

  quote = (body: { chain: ChainKey; address: string; side: "buy" | "sell"; amountUsd?: string; sellPct?: number; copyThesisId?: string }) =>
    this.request<QuoteView>("POST", "/v1/quotes", { body });
  executeTrade = (body: { quoteId: string; idempotencyKey: string; confirmed?: boolean }) =>
    this.request<TradeView>("POST", "/v1/trades", { body });
  submitSteps = (tradeId: string, results: StepResult[]) =>
    this.request<TradeView>("POST", `/v1/trades/${tradeId}/steps`, { body: { results } });
  trade = (id: string) => this.request<TradeView>("GET", `/v1/trades/${id}`);
  trades = (query: { cursor?: string } = {}) => this.request<Page<TradeView>>("GET", "/v1/trades", { query });

  portfolio = () => this.request<PortfolioView>("GET", "/v1/portfolio");

  stats = () => this.request<StatsView>("GET", "/v1/stats");

  tokenTweets = (chain: ChainKey, address: string) => this.request<TokenTweets>("GET", `/v1/tokens/${chain}/${address}/tweets`);

  marketBasket = () => this.request<{ items: BasketToken[] }>("GET", "/v1/market/basket");

  landingVoices = () => this.request<LandingVoices>("GET", "/v1/landing/voices");

  tracker = (source: TrackerSource, opts: { before?: string; kind?: TrackerPostKind } = {}) =>
    this.request<{ items: TrackerPostView[]; configured: boolean }>("GET", `/v1/trackers/${source}`, { query: opts });

  orders = (query: { status?: "open" | "all"; chain?: ChainKey; address?: string } = {}) =>
    this.request<{ items: OrderView[] }>("GET", "/v1/orders", { query });
  createOrder = (body: { chain: ChainKey; address: string; type: OrderType; triggerPriceUsd: string; amountUsd?: string; sellPct?: number }) =>
    this.request<OrderView>("POST", "/v1/orders", { body });
  cancelOrder = (id: string) => this.request<OrderView>("DELETE", `/v1/orders/${id}`);

  theses = (query: {
    tab?: "top" | "recent" | "following";
    chain?: ChainKey;
    address?: string;
    username?: string;
    minPosition?: number;
    sort?: "liked" | "recent";
    includeUnverified?: boolean;
    cursor?: string;
    limit?: number;
  }) => this.request<Page<ThesisView>>("GET", "/v1/theses", { query });
  thesis = (id: string) => this.request<ThesisView>("GET", `/v1/theses/${id}`);
  thesisProof = (id: string) => this.request<ThesisProof>("GET", `/v1/theses/${id}/proof`);
  createThesis = (body: { chain: ChainKey; address: string; body: string }) =>
    this.request<ThesisView>("POST", "/v1/theses", { body });
  deleteThesis = (id: string) => this.request<void>("DELETE", `/v1/theses/${id}`);
  likeThesis = (id: string) => this.request<void>("POST", `/v1/theses/${id}/like`, { body: {} });
  unlikeThesis = (id: string) => this.request<void>("DELETE", `/v1/theses/${id}/like`);
  replies = (id: string) => this.request<{ items: ReplyView[] }>("GET", `/v1/theses/${id}/replies`);
  reply = (id: string, body: string) => this.request<ReplyView>("POST", `/v1/theses/${id}/replies`, { body: { body } });
  deleteReply = (thesisId: string, replyId: string) =>
    this.request<void>("DELETE", `/v1/theses/${thesisId}/replies/${replyId}`);

  profile = (username: string) => this.request<ProfileView>("GET", `/v1/users/${username}`);
  userPerps = (username: string) => this.request<{ items: PerpPositionView[] }>("GET", `/v1/users/${username}/perps`);
  userPositions = (username: string) => this.request<{ open: PortfolioView["open"]; closed: PortfolioView["closed"] }>("GET", `/v1/users/${username}/positions`);
  agents = () => this.request<AgentsView>("GET", "/v1/agents");
  allAgents = () => this.request<{ items: PublicAgentView[] }>("GET", "/v1/agents/all");
  agentDecisions = (username: string) => this.request<{ activities: AgentActivity[]; items: AgentDecisionView[] }>("GET", `/v1/users/${encodeURIComponent(username)}/agent-decisions`);
  agentModels = () => this.request<{ items: AgentModelView[] }>("GET", "/v1/agents/models");
  createAgent = (body: CreateAgentInput) => this.request<AgentDetailView>("POST", "/v1/agents", { body });
  agent = (id: string) => this.request<AgentDetailView>("GET", `/v1/agents/${id}`);
  updateAgent = (id: string, body: UpdateAgentInput) => this.request<AgentDetailView>("PATCH", `/v1/agents/${id}`, { body });
  agentRuns = (id: string) => this.request<{ items: AgentRunView[] }>("GET", `/v1/agents/${id}/runs`);
  agentMessages = (id: string) => this.request<{ items: AgentMessageView[] }>("GET", `/v1/agents/${id}/messages`);
  sendAgentMessage = (id: string, body: string) => this.request<{ items: AgentMessageView[] }>("POST", `/v1/agents/${id}/messages`, { body: { body } });
  runAgentNow = (id: string) => this.request<AgentDetailView>("POST", `/v1/agents/${id}/run`);
  withdrawFromAgent = (id: string, amountUsd: string) => this.request<AgentDetailView>("POST", `/v1/agents/${id}/withdraw`, { body: { amountUsd } });
  fundAgentPaper = (id: string, amountUsd: string) => this.request<AgentDetailView>("POST", `/v1/agents/${id}/paper-fund`, { body: { amountUsd } });

  copySettings = () => this.request<CopySettingsView>("GET", "/v1/copy");

  saveCopySetting = (username: string, body: CopySettingInput) => this.request<CopySettingsView>("PUT", `/v1/copy/${username}`, { body });

  deleteCopySetting = (username: string) => this.request<CopySettingsView>("DELETE", `/v1/copy/${username}`);

  follow = (username: string) => this.request<void>("POST", `/v1/users/${username}/follow`, { body: {} });
  unfollow = (username: string) => this.request<void>("DELETE", `/v1/users/${username}/follow`);
  block = (username: string) => this.request<void>("POST", `/v1/users/${username}/block`, { body: {} });
  unblock = (username: string) => this.request<void>("DELETE", `/v1/users/${username}/block`);
  blocks = () => this.request<{ items: Array<{ id: string; username: string; avatarUrl: string | null }> }>("GET", "/v1/me/blocks");
  report = (body: { thesisId?: string; username?: string; reason: "spam" | "scam" | "abuse" | "other"; note?: string }) =>
    this.request<void>("POST", "/v1/reports", { body });

  leaderboard = () => this.request<{ items: LeaderboardRow[]; provisional: LeaderboardRow[]; newcomers: LeaderboardNewcomer[]; versus: LeaderboardVersus; minResolved: number }>("GET", "/v1/leaderboard");

  notifications = () => this.request<{ items: NotificationView[]; unread: number }>("GET", "/v1/notifications");
  markNotificationsRead = () => this.request<void>("POST", "/v1/notifications/read", { body: {} });
  pushSubscribe = (body: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
    this.request<void>("POST", "/v1/push/subscribe", { body });
  pushUnsubscribe = (endpoint: string) => this.request<void>("DELETE", "/v1/push/subscribe", { query: { endpoint } });

  signer = () => this.request<SignerStatus>("GET", "/v1/signer");
  grantSigner = (body: { perTradeCapUsd?: string; dailyCapUsd?: string }) =>
    this.request<SignerStatus>("POST", "/v1/signer/grant", { body });
  approveFlash = () => this.request<SignerStatus>("POST", "/v1/signer/approve", { body: {} });
  updateCaps = (body: { perTradeCapUsd: string; dailyCapUsd: string }) =>
    this.request<SignerStatus>("PATCH", "/v1/signer/caps", { body });
  revokeSigner = () => this.request<SignerStatus>("DELETE", "/v1/signer");
  revokeApprovals = () => this.request<{ txHash: string | null; steps: unknown[] }>("POST", "/v1/signer/revoke-approvals", { body: {} });

  paperWithdraw = (body: { to: string; amountUsd: string }) => this.request<BalanceView>("POST", "/v1/paper/withdraw", { body });
  paperDeposit = () => this.request<BalanceView>("POST", "/v1/paper/deposit", { body: {} });
}
