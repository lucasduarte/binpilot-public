/**
 * What may travel between the tabs of one browser (tab-leader.ts): an
 * allow-list of topics built only here, and for each kind the shape the UI
 * needs. The tab coordinator refuses any other topic and drops data of a
 * known topic that does not fit its shape, so a tab of another build or a
 * foreign script on the origin can neither read secrets through this channel
 * nor feed the render tree something it would crash on.
 *
 * `SHARE_VERSION` is part of every topic: bump it when a shape changes and
 * tabs of the older build stop hearing (and being heard by) the new ones.
 */
import type { Operation, Position, WalletClosedPosition } from "./types";
import type { TokenMarketCap } from "./token-market";

export const SHARE_VERSION = "v3";

const ADDRESS = "[1-9A-HJ-NP-Za-km-z]{32,44}";
const NETWORK = "[a-z][a-z0-9-]{0,24}";
const KINDS: { kind: string; pattern: RegExp }[] = [
  {
    kind: "portfolio",
    pattern: new RegExp(`^portfolio:(private|public):${ADDRESS}$`),
  },
  { kind: "operations", pattern: new RegExp(`^operations:${ADDRESS}$`) },
  { kind: "wallet-closed", pattern: new RegExp(`^wallet-closed:${ADDRESS}$`) },
  {
    kind: "wallet-performance",
    pattern: new RegExp(`^wallet-performance:${ADDRESS}$`),
  },
  {
    kind: "token-market",
    pattern: new RegExp(`^token-market:${ADDRESS}(,${ADDRESS}){0,29}$`),
  },
  {
    kind: "wallet-watch",
    pattern: new RegExp(`^wallet-watch:${NETWORK}:${ADDRESS}$`),
  },
];
const PREFIX = `${SHARE_VERSION}:`;

export const portfolioTopic = (connected: boolean, address: string) =>
  `${PREFIX}portfolio:${connected ? "private" : "public"}:${address}`;
export const operationsTopic = (address: string) =>
  `${PREFIX}operations:${address}`;
export const walletClosedTopic = (address: string) =>
  `${PREFIX}wallet-closed:${address}`;
export const walletPerformanceTopic = (address: string) =>
  `${PREFIX}wallet-performance:${address}`;
/** `mints` sorted: the same screen gives the same name in every tab. */
export const tokenMarketTopic = (mints: string[]) =>
  `${PREFIX}token-market:${[...mints].sort().join(",")}`;
export const walletWatchTopic = (network: string, address: string) =>
  `${PREFIX}wallet-watch:${network}:${address}`;

/** The kind of a topic, or undefined when it is not on the allow-list. */
export function topicKind(topic: unknown): string | undefined {
  if (typeof topic !== "string" || topic.length > 1600) return undefined;
  if (!topic.startsWith(PREFIX)) return undefined;
  const rest = topic.slice(PREFIX.length);
  return KINDS.find((entry) => entry.pattern.test(rest))?.kind;
}
export const isShareableTopic = (topic: string) => !!topicKind(topic);

const obj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";
const num = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
// JSON turns NaN into null and drops undefined: both mean "unknown" here.
const optNum = (v: unknown) => v == null || num(v);
const optStr = (v: unknown) => v == null || str(v);
const list = <T>(v: unknown, check: (item: unknown) => item is T): v is T[] =>
  Array.isArray(v) && v.length <= 5000 && v.every(check);

const isToken = (v: unknown) =>
  obj(v) && str(v.mint) && str(v.symbol) && num(v.decimals);
const isPoolRef = (v: unknown) =>
  obj(v) &&
  str(v.address) &&
  str(v.name) &&
  isToken(v.x) &&
  isToken(v.y) &&
  num(v.binStep) &&
  optNum(v.price);

export const isPosition = (v: unknown): v is Position =>
  obj(v) &&
  str(v.address) &&
  isPoolRef(v.pool) &&
  num(v.minBin) &&
  num(v.maxBin) &&
  num(v.activeId) &&
  str(v.amountX) &&
  str(v.amountY) &&
  str(v.feeX) &&
  str(v.feeY) &&
  typeof v.inRange === "boolean" &&
  typeof v.imported === "boolean" &&
  optNum(v.valueUsd) &&
  optNum(v.feesUsd) &&
  optNum(v.valueSol) &&
  optNum(v.feesSol) &&
  optNum(v.snapshotSlot) &&
  optStr(v.openedAt) &&
  (v.bins === undefined || Array.isArray(v.bins)) &&
  (v.rewards === undefined || Array.isArray(v.rewards)) &&
  (v.pnl === undefined || (obj(v.pnl) && str(v.pnl.status)));

export const isOperation = (v: unknown): v is Operation =>
  obj(v) &&
  str(v.id) &&
  str(v.wallet) &&
  optStr(v.network) &&
  str(v.createdAt) &&
  str(v.status) &&
  obj(v.input) &&
  str(v.input.action) &&
  Array.isArray(v.steps) &&
  v.steps.every((step) => obj(step) && str(step.status)) &&
  optStr(v.summary);

const isClosedPosition = (v: unknown): v is WalletClosedPosition =>
  obj(v) &&
  str(v.address) &&
  obj(v.pool) &&
  str(v.pool.address) &&
  str(v.pool.name) &&
  str(v.pool.tokenX) &&
  str(v.pool.tokenY) &&
  str(v.pool.symbolX) &&
  str(v.pool.symbolY) &&
  num(v.pool.binStep) &&
  obj(v.pnl) &&
  str(v.pnl.status) &&
  optStr(v.pnl.closedAt) &&
  optStr(v.pnl.openedAt) &&
  optNum(v.pnl.usd) &&
  optNum(v.pnl.sol);

const isMarketCap = (v: unknown): v is TokenMarketCap =>
  obj(v) &&
  str(v.mint) &&
  optNum(v.marketCap) &&
  (v.insight === undefined || obj(v.insight));

export type PortfolioShape = {
  positions: Position[];
  sol: number;
  updatedAt: string;
};
export const isPortfolioSnapshot = (v: unknown): v is PortfolioShape =>
  obj(v) && list(v.positions, isPosition) && num(v.sol) && str(v.updatedAt);
export const isOperationsSnapshot = (
  v: unknown,
): v is { operations: Operation[] } =>
  obj(v) && list(v.operations, isOperation);
export type ClosedRead = { positions: WalletClosedPosition[]; failed: number };
const isClosedRead = (v: unknown): v is ClosedRead =>
  obj(v) && list(v.positions, isClosedPosition) && num(v.failed);
export type PerformanceRead = {
  positions: WalletClosedPosition[];
  partial: boolean;
  failed: number;
  /** When it was read (ms): the tab that reuses it says so too. */
  readAt: number;
};
const isPerformanceRead = (v: unknown): v is PerformanceRead =>
  obj(v) &&
  list(v.positions, isClosedPosition) &&
  typeof v.partial === "boolean" &&
  num(v.failed) &&
  num(v.readAt);
const isMarketCaps = (v: unknown): v is TokenMarketCap[] =>
  list(v, isMarketCap);

const SHAPES: Record<string, (data: unknown) => boolean> = {
  portfolio: isPortfolioSnapshot,
  operations: isOperationsSnapshot,
  "wallet-closed": isClosedRead,
  "wallet-performance": isPerformanceRead,
  "token-market": isMarketCaps,
  "wallet-watch": isPortfolioSnapshot,
};
/** Whether `data` fits what the UI reads for this topic. */
export function fitsTopic(topic: string, data: unknown): boolean {
  const kind = topicKind(topic);
  return !!kind && SHAPES[kind](data);
}
