"use client";

import { uiText, uiLocale } from "@/lib/i18n";
import { useMemo } from "react";
import { ArrowSquareOut } from "@phosphor-icons/react";
import { cardPrice } from "@/lib/card-format";
import { singleTokenFees } from "@/lib/pool-fee-mode";
import { compactUsd, shortDuration } from "@/lib/display-format";
import { poolMarketTokens } from "@/lib/pool-market";
import {
  currentFee,
  poolMomentum,
  type PoolQualityFlag,
} from "@/lib/pool-quality";
import { poolVolume, poolWindows, volumeWindowLabel } from "@/lib/pool-volume";
import {
  projectedDailyFeeYield,
  projectedFeeTrend,
  projectedFeeYieldByWindow,
} from "@/lib/pool-score";
import { feeTvlPercent, poolFees } from "@/lib/scanner-filters";
import { poolVolumeShare, tokenVolume } from "@/lib/token-volume";
import type { Pool } from "@/lib/types";
import { GmgnLink } from "./gmgn-link";
import { TokenTransferTaxes } from "./token-transfer-tax";
import {
  CopyButton,
  PoolActions,
  PoolDepthPanel,
  PoolEdgePanel,
  QualityFlagList,
  SentimentControl,
  SurgeBadge,
  TokenFlow,
  TokenRiskFigures,
  decimal,
  feeTvlText,
  momentumLabel,
  riskStatusText,
  type ScannerPoolData,
} from "./scanner-pool-sections";
import { SENTIMENT_SOURCE_ENDED } from "@/lib/sentiment-source";

const trendMark = { up: "▲", down: "▼", steady: "▬" } as const;
const shareText = (value?: number) =>
  value === undefined ? "—" : `${decimal(value, value < 10 ? 1 : 0)}%`;
const usdPrice = (value?: number) =>
  value === undefined || !Number.isFinite(value) ? "—" : `$${cardPrice(value)}`;

/** Expanded table row: every value of the pool card (and of the row
 * tooltips) as labeled text. Rendered only while the row is expanded. */
export function ScannerPoolDetail({
  id,
  pool,
  flags,
  now,
  data,
}: {
  id: string;
  pool: Pool;
  flags: PoolQualityFlag[];
  now: number;
  data: ScannerPoolData;
}) {
  const { network, volumeWindow, marketCaps, risks, riskLoading } = data;
  const tokens = useMemo(() => poolMarketTokens(pool), [pool]);
  const windows = useMemo(() => {
    const projected = projectedFeeYieldByWindow(pool, now);
    return poolWindows.map((window) => ({
      window,
      volume: poolVolume(pool, window),
      fees: poolFees(pool, window),
      ratio: feeTvlPercent(pool, window),
      projected: projected[window],
    }));
  }, [pool, now]);
  const projected = useMemo(
    () => ({
      value: projectedDailyFeeYield(pool, now),
      trend: projectedFeeTrend(pool, now),
    }),
    [pool, now],
  );
  const momentum = useMemo(() => poolMomentum(pool, now), [pool, now]);
  const feeNow = currentFee(pool);
  const created = pool.createdAt ? Date.parse(pool.createdAt) : NaN;
  const peakAt = pool.tvlPeak ? Date.parse(pool.tvlPeak.at) : NaN;
  const devnet = network === "devnet";
  return (
    <div className="scan-detail" id={id}>
      <section className="scan-detail-pool">
        <h3>{uiText("Pool")}</h3>
        <dl>
          <div className="scan-detail-wide">
            <dt>{uiText("Endereço")}</dt>
            <dd>
              <CopyButton
                className="scan-address"
                value={pool.address}
                label={`Copiar endereço da pool ${pool.name}`}
              >
                {pool.address}
              </CopyButton>
            </dd>
          </div>
          <div>
            <dt>{uiText("Bin step")}</dt>
            <dd>{pool.binStep}</dd>
          </div>
          <div>
            <dt>{uiText("Taxa base")}</dt>
            <dd>{uiText(decimal(pool.fee, 4))}%</dd>
          </div>
          {pool.collectFeeMode !== undefined && (
            <div>
              <dt>{uiText("Token da taxa")}</dt>
              <dd title={uiText(singleTokenFees(pool)?.title)}>
                {uiText(
                  singleTokenFees(pool)
                    ? `só ${pool.y.symbol}`
                    : `${pool.x.symbol} e ${pool.y.symbol}`,
                )}
              </dd>
            </div>
          )}
          {pool.dynamicFee !== undefined && (
            <div>
              <dt>{uiText("Taxa dinâmica")}</dt>
              <dd>{uiText(decimal(pool.dynamicFee, 4))}%</dd>
            </div>
          )}
          {feeNow !== undefined && (
            <div>
              <dt>{uiText("Taxa agora (base + dinâmica)")}</dt>
              <dd className="scan-fee-now">
                {uiText(decimal(feeNow, 3))}% <SurgeBadge pool={pool} />
              </dd>
            </div>
          )}
          <div>
            <dt>
              {uiText("Preço")} {pool.x.symbol}
            </dt>
            <dd>
              {uiText(cardPrice(pool.price))} {pool.y.symbol}
            </dd>
          </div>
          <div>
            <dt>{uiText("Liquidez")}</dt>
            <dd>{uiText(compactUsd(pool.tvl))}</dd>
          </div>
          {pool.tvlPeak && (
            <div>
              <dt>{uiText("Pico de liquidez")}</dt>
              <dd>
                {uiText(compactUsd(pool.tvlPeak.usd))}
                {/* Whole minutes, rounded like the drained-TVL flag. */}
                {Number.isFinite(peakAt) &&
                  uiText(
                    ` · há ${shortDuration(Math.max(1, Math.round((now - peakAt) / 60_000)) * 60_000)}`,
                  )}
              </dd>
            </div>
          )}
          <div>
            <dt>{uiText("Criada")}</dt>
            <dd>
              {Number.isFinite(created)
                ? uiText(
                    `${new Date(created).toLocaleString(uiLocale())} · ${shortDuration(Math.max(0, now - created))}`,
                  )
                : "—"}
            </dd>
          </div>
        </dl>
        {!devnet && (
          <a
            className="scan-meteora-link"
            href={`https://app.meteora.ag/dlmm/${encodeURIComponent(pool.address)}`}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={uiText(`Ver pool ${pool.name} na Meteora`)}
          >
            {uiText("Meteora")} <ArrowSquareOut size={14} />
          </a>
        )}
      </section>
      {tokens.map((token) => {
        const market = marketCaps[token.mint];
        return (
          <section className="scan-detail-token" key={token.mint}>
            <h3>
              {uiText("Token ·")} {token.symbol}
            </h3>
            <dl>
              <div className="scan-detail-wide">
                <dt>{uiText("CA")}</dt>
                <dd>
                  <CopyButton
                    className="scan-address"
                    value={token.mint}
                    label={`Copiar CA de ${token.symbol}`}
                  >
                    {token.mint}
                  </CopyButton>
                </dd>
              </div>
              <div>
                <dt>{uiText("MCap")}</dt>
                <dd>
                  {uiText(compactUsd(market?.marketCap))}
                  {market?.source && (
                    <span className="scan-detail-source">
                      {" "}
                      · {uiText(market.source)}
                    </span>
                  )}
                </dd>
              </div>
              <div>
                <dt>{uiText("Preço")}</dt>
                <dd>{uiText(usdPrice(token.usd))}</dd>
              </div>
            </dl>
            <TokenFlow token={token} insight={market?.insight} complete />
            <dl className="scan-token-flow">
              <div
                title={uiText(
                  `Volume de ${token.symbol} somando todas as pools e mercados onde ele é negociado (Jupiter), não só esta pool.`,
                )}
              >
                <dt>{uiText("Volume em todas as pools 1h · 24h")}</dt>
                <dd>
                  {uiText(compactUsd(tokenVolume(market?.insight, "1h")))} ·{" "}
                  {uiText(compactUsd(tokenVolume(market?.insight, "24h")))}
                </dd>
              </div>
              <div
                title={uiText(
                  `Quanto do volume de ${token.symbol} passa por esta pool. As taxas vêm dessa fatia: alta, a pool é o mercado principal do token.`,
                )}
              >
                <dt>{uiText("Fatia desta pool 1h · 24h")}</dt>
                <dd>
                  {uiText(
                    shareText(poolVolumeShare(pool, market?.insight, "1h")),
                  )}{" "}
                  ·{" "}
                  {uiText(
                    shareText(poolVolumeShare(pool, market?.insight, "24h")),
                  )}
                </dd>
              </div>
            </dl>
            <TokenRiskFigures risk={risks[token.mint]} />
            <TokenTransferTaxes tokens={[token]} compact />
            {!devnet && (
              <div className="scan-detail-links">
                <GmgnLink token={token} network={network} />
                <a
                  className="scan-meteora-link"
                  href={`https://solscan.io/token/${encodeURIComponent(token.mint)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={uiText(`Ver ${token.symbol} no Solscan`)}
                >
                  {uiText("Solscan")} <ArrowSquareOut size={14} />
                </a>
              </div>
            )}
          </section>
        );
      })}
      <section className="scan-detail-activity">
        <h3>{uiText("Atividade")}</h3>
        <table>
          <thead>
            <tr>
              <th scope="col">{uiText("Período")}</th>
              <th scope="col">{uiText("Volume")}</th>
              <th scope="col">{uiText("Taxas")}</th>
              <th scope="col">{uiText("Taxas/TVL")}</th>
              <th scope="col">{uiText("Projetado 24h")}</th>
            </tr>
          </thead>
          <tbody>
            {windows.map((w) => (
              <tr
                key={w.window}
                className={w.window === volumeWindow ? "current" : undefined}
              >
                <th scope="row">{uiText(volumeWindowLabel(w.window))}</th>
                <td>{uiText(compactUsd(w.volume))}</td>
                <td>{uiText(compactUsd(w.fees))}</td>
                <td>{uiText(feeTvlText(w.ratio))}</td>
                <td
                  title={
                    w.projected === undefined
                      ? undefined
                      : uiText(`${feeTvlText(w.projected / 24)} por hora`)
                  }
                >
                  {uiText(feeTvlText(w.projected))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <dl>
          <div>
            <dt>{uiText("Prevista 24h")}</dt>
            <dd>{uiText(feeTvlText(projected.value))}</dd>
          </div>
          <div>
            <dt>{uiText("Projeção 30m–2h vs 24h")}</dt>
            <dd
              className={
                projected.trend ? `scan-momentum ${projected.trend.trend}` : ""
              }
            >
              {projected.trend
                ? uiText(
                    `${trendMark[projected.trend.trend]} ${decimal(projected.trend.ratio, 1)}×`,
                  )
                : "—"}
            </dd>
          </div>
          <div>
            <dt>{uiText("Ritmo 1h vs média 24h")}</dt>
            <dd className={momentum ? `scan-momentum ${momentum.trend}` : ""}>
              {momentum
                ? uiText(
                    `${decimal(momentum.pace, 1)}× · ${momentumLabel[momentum.trend]}`,
                  )
                : "—"}
            </dd>
          </div>
        </dl>
      </section>
      <section className="scan-detail-risks">
        <h3>{uiText("Riscos")}</h3>
        {flags.length ? (
          <QualityFlagList flags={flags} />
        ) : (
          <p>{uiText("Nenhum risco.")}</p>
        )}
        {tokens.map((token) => (
          <div className="scan-detail-token-risk" key={token.mint}>
            <dl>
              <div>
                <dt>
                  {uiText("Solana Tracker ·")} {token.symbol}
                </dt>
                <dd>
                  {uiText(riskStatusText(risks[token.mint], riskLoading))}
                </dd>
              </div>
            </dl>
            {risks[token.mint]?.message && (
              <small>{uiText(risks[token.mint].message)}</small>
            )}
            {!SENTIMENT_SOURCE_ENDED && (
              <SentimentControl
                token={token}
                network={network}
                report={data.sentiments[token.mint]}
                onSentiment={data.onSentiment}
              />
            )}
          </div>
        ))}
      </section>
      <section className="scan-detail-depth">
        <h3>{uiText("Liquidez")}</h3>
        <PoolDepthPanel pool={pool} capitalSol={data.depthCapitalSol} />
        <PoolEdgePanel pool={pool} widthPercent={data.edgeWidthPercent} />
      </section>
      <footer>
        <PoolActions pool={pool} onOpen={data.onOpen} onZapIn={data.onZapIn} />
      </footer>
    </div>
  );
}
