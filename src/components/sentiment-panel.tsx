"use client";

import { uiText, uiLocale } from "@/lib/i18n";
import { useState } from "react";
import {
  ArrowSquareOut,
  ArrowUpRight,
  ArrowDownRight,
  ChatCircleText,
  CheckCircle,
  Clock,
  Info,
  Minus,
  XLogo,
} from "@phosphor-icons/react";
import type { TokenSentiment, SentimentPost } from "@/lib/token-sentiment";
import { TokenAvatar } from "./token-avatar";
import "./sentiment-panel.css";

const tones = {
  positive: { label: "Positivos", singular: "Positivo", Icon: ArrowUpRight },
  neutral: { label: "Neutros", singular: "Neutro", Icon: Minus },
  negative: { label: "Negativos", singular: "Negativo", Icon: ArrowDownRight },
};
const time = (at: string) =>
  new Date(at).toLocaleString(uiLocale(), {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });

function PostCard({ post }: { post: SentimentPost }) {
  const [expanded, setExpanded] = useState(false);
  const { Icon, singular } = tones[post.tone];
  return (
    <article className={`social-post social-tone-${post.tone}`}>
      <header>
        <span className="social-author-avatar" aria-hidden="true">
          {(post.author || "X").slice(0, 2).toUpperCase()}
        </span>
        <div className="social-author">
          <strong>@{post.author || uiText("autor")}</strong>
          <time dateTime={post.at}>{time(post.at)}</time>
        </div>
        <span className="social-tone">
          <Icon size={14} />
          {uiText(singular)}
        </span>
      </header>
      <p
        className={
          !expanded && post.text.length > 260
            ? "social-post-text clipped"
            : "social-post-text"
        }
      >
        {post.text}
      </p>
      {post.text.length > 260 && (
        <button
          type="button"
          className="social-text-button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? uiText("Mostrar menos") : uiText("Ler post completo")}
        </button>
      )}
      <footer>
        <span
          className={`social-match ${post.exactMint ? "exact" : ""}`}
          title={
            post.exactMint
              ? uiText("O endereço do token aparece no texto do post.")
              : uiText("Menção ao ticker; pode se referir a outro token.")
          }
        >
          {post.exactMint ? <CheckCircle size={15} /> : <Info size={15} />}
          {post.exactMint ? uiText("Cita o CA") : uiText("Somente ticker")}
        </span>
        <a href={post.url} target="_blank" rel="noopener noreferrer">
          {uiText("Ver no X")} <ArrowSquareOut size={14} />
        </a>
      </footer>
    </article>
  );
}

function SentimentReport({ report: r }: { report: TokenSentiment }) {
  const [filter, setFilter] = useState<"all" | SentimentPost["tone"]>("all");
  const [exactOnly, setExactOnly] = useState(false);
  const posts = r.posts.filter(
    (p) =>
      (filter === "all" || p.tone === filter) && (!exactOnly || p.exactMint),
  );
  const tone =
    r.label === "Viés positivo"
      ? "positive"
      : r.label === "Viés negativo"
        ? "negative"
        : "neutral";
  const VerdictIcon = tones[tone].Icon;
  const percent = (value: number) =>
    r.sample ? Math.round((value / r.sample) * 100) : 0;
  return (
    <div className="social-report">
      <aside
        className="social-overview"
        aria-label={uiText(`Resumo de ${r.symbol}`)}
      >
        <div className="social-token">
          <TokenAvatar token={{ mint: r.mint, symbol: r.symbol }} />
          <div>
            <h3>{r.symbol}</h3>
            <span title={r.mint}>
              {r.mint.slice(0, 6)}…{r.mint.slice(-5)}
            </span>
          </div>
        </div>
        <div className={`social-verdict social-tone-${tone}`}>
          <span className="social-caption">
            {uiText("Sentimento da amostra")}
          </span>
          <strong>
            <VerdictIcon size={26} />
            {uiText(r.label)}
          </strong>
          <span>
            {uiText(r.sample)} {uiText("posts analisados · últimas 24h")}
          </span>
        </div>
        <div
          className="social-distribution"
          role="img"
          aria-label={uiText(
            `${r.positive} positivos, ${r.neutral} neutros e ${r.negative} negativos`,
          )}
        >
          {(["positive", "neutral", "negative"] as const).map((t) => (
            <span
              key={t}
              className={`social-segment ${t}`}
              style={{ width: `${r.sample ? (r[t] / r.sample) * 100 : 0}%` }}
            />
          ))}
        </div>
        <dl className="social-breakdown">
          {(["positive", "neutral", "negative"] as const).map((t) => (
            <div key={t} className={`social-tone-${t}`}>
              <dt>
                <i />
                {uiText(tones[t].label)}
              </dt>
              <dd>
                {uiText(r[t])} <span>{percent(r[t])}%</span>
              </dd>
            </div>
          ))}
        </dl>
        <div className="social-ca-summary">
          <CheckCircle size={20} />
          <div>
            <strong>
              {uiText(r.exactMatches)} {uiText("de")} {uiText(r.sample)}{" "}
              {uiText("citam o CA")}
            </strong>
            <span>{uiText("Menções ao endereço deste token")}</span>
          </div>
        </div>
        <div className="social-updated">
          <Clock size={14} />
          <span>
            {uiText("Consultado em")} <time dateTime={r.at}>{time(r.at)}</time>
          </span>
        </div>
      </aside>
      <div className="social-feed">
        <div className="social-feed-heading">
          <h3>
            <ChatCircleText size={20} />
            {uiText("O que estão falando")}
          </h3>
          <span>
            {uiText(posts.length)}{" "}
            {posts.length === 1 ? uiText("post") : uiText("posts")}
          </span>
        </div>
        <div className="social-filters">
          <div
            className="social-filter-buttons"
            role="group"
            aria-label={uiText("Filtrar posts por sentimento")}
          >
            <button
              type="button"
              aria-pressed={filter === "all"}
              onClick={() => setFilter("all")}
            >
              {uiText("Todos")} <span>{uiText(r.sample)}</span>
            </button>
            {(["positive", "neutral", "negative"] as const).map((t) => (
              <button
                type="button"
                key={t}
                className={`social-tone-${t}`}
                aria-pressed={filter === t}
                onClick={() => setFilter(t)}
              >
                {uiText(tones[t].label)}
                <span>{uiText(r[t])}</span>
              </button>
            ))}
          </div>
          <label className="social-exact-filter">
            <input
              type="checkbox"
              checked={exactOnly}
              onChange={(e) => setExactOnly(e.target.checked)}
            />
            {uiText("Só menções ao CA")}
          </label>
        </div>
        <div
          className="social-posts"
          aria-live="polite"
          aria-label={uiText("Posts encontrados")}
        >
          {posts.map((p) => (
            <PostCard key={p.id} post={p} />
          ))}
          {!posts.length && (
            <div className="social-empty">
              <ChatCircleText size={32} weight="duotone" />
              <strong>
                {r.sample
                  ? uiText("Nenhum post com esses filtros")
                  : uiText("Nenhum post encontrado")}
              </strong>
              {r.sample > 0 && (
                <button
                  type="button"
                  className="button secondary small"
                  onClick={() => {
                    setFilter("all");
                    setExactOnly(false);
                  }}
                >
                  {uiText("Limpar filtros")}
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function SentimentPanel({ reports }: { reports: TokenSentiment[] }) {
  const [selected, setSelected] = useState<string>();
  if (!reports.length) return null;
  const report = reports.find((r) => r.mint === selected) || reports[0];
  return (
    <section
      className="panel social-panel"
      aria-label={uiText("Sentimento dos tokens no Twitter")}
    >
      <header className="social-heading">
        <div className="social-heading-title">
          <span className="social-brand">
            <XLogo size={23} />
          </span>
          <div>
            <h2>{uiText("Pulso social")}</h2>
          </div>
        </div>
        <span className="social-period">
          <Clock size={14} />
          {uiText("Últimas 24h")}
        </span>
      </header>
      <div
        className="social-token-tabs"
        role="group"
        aria-label={uiText("Token da análise")}
      >
        {reports.map((r) => (
          <button
            type="button"
            key={r.mint}
            aria-pressed={report.mint === r.mint}
            onClick={() => setSelected(r.mint)}
          >
            <TokenAvatar token={{ mint: r.mint, symbol: r.symbol }} />
            <strong>{r.symbol}</strong>
            <span>{uiText(r.sample)}</span>
          </button>
        ))}
      </div>
      <SentimentReport key={`${report.mint}:${report.at}`} report={report} />
    </section>
  );
}
