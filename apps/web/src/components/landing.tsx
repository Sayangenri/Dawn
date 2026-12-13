"use client";

import { formatPct, type BasketToken, type TrackerPostView } from "@firstlight/core";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useCallback, useEffect, useId, useRef, type CSSProperties, type ReactNode } from "react";
import { Wordmark } from "@/components/brand";
import { TokenIcon } from "@/components/ui";
import { api } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import "./landing.css";

/** Colour theme for the landing page: "firstlight" (the brand), "solana" or "fomo". Colours live in landing.css. */
const THEME: "firstlight" | "solana" | "fomo" = "firstlight";

const CARD_LABEL = "num text-[11px] tracking-[0.14em] uppercase";
const MUTED = "text-(--c-muted)";
const delay = (ms: number) => ({ "--d": `${ms}ms` }) as CSSProperties;

/** Slides an element up into view whenever it scrolls into the viewport, in either direction, and
 *  resets it once it has fully left, so it plays again next time. `first` is the delay for the
 *  very first reveal (the page-load sequence); later reveals use `ms`. Only toggles a data
 *  attribute on the node, so nothing re-renders and only opacity and transform animate. */
function useReveal<T extends HTMLElement>(ms = 0, first = ms) {
  return useCallback(
    (el: T | null) => {
      if (!el) return;
      el.style.setProperty("--rd", `${first}ms`);
      const io = new IntersectionObserver(
        ([e]) => {
          if (!e) return;
          // Show once a little of it is on screen (or a good slice of anything taller than the
          // screen); hide only when it is completely gone. The gap between the two stops it
          // flickering at the edge, since hiding it nudges it down.
          const tall = e.intersectionRect.height >= window.innerHeight * 0.35;
          if (e.intersectionRatio >= 0.12 || (e.isIntersecting && tall)) {
            el.dataset.shown = "";
          } else if (!e.isIntersecting && "shown" in el.dataset) {
            delete el.dataset.shown;
            el.style.setProperty("--rd", `${ms}ms`);
          }
        },
        { threshold: [0, 0.12, 0.3] },
      );
      io.observe(el);
      return () => io.disconnect();
    },
    [ms, first],
  );
}

const SECTIONS = [
  { id: "alpha", label: "alpha feed" },
  { id: "protect", label: "protect yourself" },
  { id: "auto-copy", label: "auto copy" },
  { id: "reputation", label: "reputation" },
  { id: "one-platform", label: "one platform" },
];

function useVoices() {
  return useQuery({ queryKey: ["landing", "voices"], queryFn: () => api.landingVoices(), refetchInterval: 120_000, staleTime: 60_000 }).data;
}

function useBasket(): BasketToken[] {
  return useQuery({ queryKey: ["market", "basket"], queryFn: () => api.marketBasket(), refetchInterval: 60_000, staleTime: 30_000 }).data?.items ?? [];
}

function short(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

/* ── Small marks and icons ─────────────────────────────────────────────────────────────────── */

function SolanaMark({ size = 18, className = "" }: { size?: number; className?: string }) {
  const id = useId();
  return (
    <svg width={size} height={size * (311.7 / 397.7)} viewBox="0 0 397.7 311.7" aria-hidden className={`shrink-0 ${className}`}>
      <defs>
        <linearGradient id={id} x1="360.9" y1="351.5" x2="141.2" y2="-69.3" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#00ffa3" />
          <stop offset="1" stopColor="#dc1fff" />
        </linearGradient>
      </defs>
      <path fill={`url(#${id})`} d="M64.6 237.9c2.4-2.4 5.7-3.8 9.2-3.8h317.4c5.8 0 8.7 7 4.6 11.1l-62.7 62.7c-2.4 2.4-5.7 3.8-9.2 3.8H6.5c-5.8 0-8.7-7-4.6-11.1l62.7-62.7z" />
      <path fill={`url(#${id})`} d="M64.6 3.8C67.1 1.4 70.4 0 73.8 0h317.4c5.8 0 8.7 7 4.6 11.1l-62.7 62.7c-2.4 2.4-5.7 3.8-9.2 3.8H6.5c-5.8 0-8.7-7-4.6-11.1L64.6 3.8z" />
      <path fill={`url(#${id})`} d="M333.1 120.1c-2.4-2.4-5.7-3.8-9.2-3.8H6.5c-5.8 0-8.7 7-4.6 11.1l62.7 62.7c2.4 2.4 5.7 3.8 9.2 3.8h317.4c5.8 0 8.7-7 4.6-11.1l-62.7-62.7z" />
    </svg>
  );
}

/** A simple gecko badge, for the CoinGecko data credit. */
function GeckoMark({ size = 18 }: { size?: number }) {
  const id = useId();
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" aria-hidden className="shrink-0">
      <defs>
        <clipPath id={id}>
          <circle cx="50" cy="50" r="48" />
        </clipPath>
      </defs>
      <circle cx="50" cy="50" r="48" fill="#f6dd76" />
      <g clipPath={`url(#${id})`}>
        <path fill="#6ac13b" d="M6 100V60C6 36 22 18 44 15c14-2 30 3 37 13 5 7 2 14-7 16-8 2-17 1-21 8-4 7 1 16 5 26 3 8 4 15 2 22Z" />
        <path fill="#8ad65a" d="M44 15c14-2 30 3 37 13 5 7 2 14-7 16-6 1-12 1-17 4 1-10-4-23-13-33Z" opacity="0.6" />
      </g>
      <circle cx="58" cy="30" r="9" fill="#fff" />
      <circle cx="60" cy="31" r="4.5" fill="#111" />
    </svg>
  );
}

const ICON = { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true } as const;

function ArrowUpRight({ size = 18 }: { size?: number }) {
  return (
    <svg {...ICON} width={size} height={size}>
      <path d="M7 17 17 7M8 7h9v9" />
    </svg>
  );
}

function ArrowDown() {
  return (
    <svg {...ICON} width={16} height={16}>
      <path d="M12 5v14M6 13l6 6 6-6" />
    </svg>
  );
}

function Sparkle({ size = 14, className = "" }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden className={className}>
      <path d="M12 0c.6 6.4 5.6 11.4 12 12-6.4.6-11.4 5.6-12 12-.6-6.4-5.6-11.4-12-12C6.4 11.4 11.4 6.4 12 0Z" />
    </svg>
  );
}

/* ── Header ────────────────────────────────────────────────────────────────────────────────── */

function Header() {
  const { login } = useAuth();
  return (
    <header className="sol-fade-in relative z-20 mx-auto flex max-w-7xl items-center justify-between gap-4 px-5 py-5 md:px-8" style={delay(100)}>
      <Link href="/" aria-label="Firstlight home" className="shrink-0">
        <Wordmark />
      </Link>
      <nav aria-label="Sections" className="hidden items-center gap-1 rounded-full border border-white/10 bg-white/[0.03] p-1 backdrop-blur-md lg:flex">
        {SECTIONS.map((s) => (
          <a key={s.id} href={`#${s.id}`} className={`font-display rounded-full px-4 py-1.5 text-[13px] ${MUTED} transition-colors hover:bg-white/[0.06] hover:text-white`}>
            {s.label}
          </a>
        ))}
      </nav>
      <button onClick={login} className="sol-grad font-display shrink-0 rounded-full px-5 py-2.5 text-sm font-semibold text-(--c-on-grad) shadow-[0_0_28px_rgb(var(--rgb-b)/0.25)] transition-[filter,transform] hover:brightness-110 active:scale-[0.98]">
        launch app
      </button>
    </header>
  );
}

/* ── Hero ──────────────────────────────────────────────────────────────────────────────────── */

function PostAvatar({ post, size }: { post: TrackerPostView; size: number }) {
  if (!post.authorAvatar) return <span className="flex shrink-0 items-center justify-center rounded-full bg-white/10 text-xs font-bold" style={{ width: size, height: size }}>{post.authorName.slice(0, 1)}</span>;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={post.authorAvatar} alt="" width={size} height={size} className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />;
}

/** Words that blur in one after another. */
function Words({ words, start, step = 90 }: { words: { text: string; brand?: boolean }[]; start: number; step?: number }) {
  return (
    <>
      {words.map((w, i) => (
        <span key={`${w.text}${i}`}>
          <span className={`sol-in inline-block ${w.brand ? "sol-text" : ""}`} style={delay(start + i * step)}>
            {w.text}
          </span>
          {i < words.length - 1 ? " " : ""}
        </span>
      ))}
    </>
  );
}

/** The horizon glow, drawn around the point it's placed at. */
function Horizon({ beam = true }: { beam?: boolean }) {
  return (
    <div aria-hidden className="pointer-events-none absolute left-1/2 h-0 w-0">
      <div className="sol-floor" />
      <div className="sol-flare" />
      {beam && <div className="sol-beam" />}
      <div className="sol-horizon" />
    </div>
  );
}

const DUST = [
  { x: -150, y: -190, s: 2, d: 0 },
  { x: 120, y: -230, s: 3, d: 600 },
  { x: -60, y: -120, s: 2, d: 1200 },
  { x: 180, y: -110, s: 2, d: 300 },
  { x: -230, y: -70, s: 2, d: 900 },
  { x: 260, y: -170, s: 2, d: 1500 },
  { x: 40, y: -260, s: 2, d: 2000 },
];

/** Faint live market tiles floating behind the hero, like a trading desk in the dark. */
function HeroBackdrop({ tokens }: { tokens: BasketToken[] }) {
  const [a, b, c] = tokens;
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 hidden lg:block">
      {a && (
        <div className="sol-fade-in absolute top-[150px] left-[9%] flex items-center gap-3 opacity-50" style={delay(1300)}>
          <TokenIcon symbol={a.symbol} imageUrl={a.imageUrl} size={30} eager />
          <span>
            <span className="block text-sm font-semibold">{a.symbol}</span>
            <span className={`num block text-[11px] ${a.change24h >= 0 ? "text-(--c-up)" : "text-[#eb5271]"}`}>{formatPct(a.change24h)}</span>
          </span>
        </div>
      )}
      {b && (
        <div className="sol-fade-in absolute top-[232px] left-[20%] opacity-40" style={delay(1500)}>
          <span className={`num block text-[10px] tracking-[0.14em] uppercase ${MUTED}`}>{b.symbol} · 24h</span>
          <span className="font-display block text-3xl font-light">{formatPct(b.change24h)}</span>
        </div>
      )}
      <div className="sol-fade-in absolute top-[140px] right-[12%] w-[170px] opacity-50" style={delay(1400)}>
        {c && (
          <span className={`num flex items-center gap-1.5 text-[11px] ${MUTED}`}>
            <TokenIcon symbol={c.symbol} imageUrl={c.imageUrl} size={16} eager />
            {c.symbol} <span className={c.change24h >= 0 ? "text-(--c-up)" : "text-[#eb5271]"}>{formatPct(c.change24h)}</span>
          </span>
        )}
        <svg viewBox="0 0 170 90" className="mt-2 w-full" fill="none">
          <path d="M8 80 22 66 30 72 44 50" strokeWidth="1.5" style={{ stroke: "var(--c-muted)" }} />
          <path d="M60 78 70 60 78 64 90 40" strokeWidth="1.5" style={{ stroke: "var(--c-muted)" }} />
          <path d="M104 84 116 70 124 74 132 52 142 56 156 10" strokeWidth="1.5" style={{ stroke: "var(--c-muted)" }} />
          {[
            [44, 50],
            [8, 80],
            [90, 40],
            [60, 78],
            [156, 10],
            [104, 84],
          ].map(([x, y]) => (
            <circle key={`${x}${y}`} cx={x} cy={y} r="3" strokeWidth="1.5" style={{ fill: "var(--c-bg)", stroke: "var(--c-muted)" }} />
          ))}
        </svg>
      </div>
      <div className="sol-fade-in absolute top-[250px] right-[22%] opacity-30" style={delay(1600)}>
        <span className={`num block text-[10px] tracking-[0.14em] uppercase ${MUTED}`}>stocks · crypto · memes</span>
      </div>
    </div>
  );
}

const PHONE_BUTTONS = [
  <path key="home" d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z" />,
  <path key="chart" d="M4 19h16M7 15l3-4 3 2 4-6" />,
  <path key="wallet" d="M4 7h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7Zm0 0 2-3h10M16 13h1" />,
  <path key="cog" d="M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm0-6v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1m0-12.8-2.1 2.1m-8.6 8.6-2.1 2.1" />,
];

/** The phone in the middle of the hero: a copied trade, the post it came from, and its chart. */
function HeroPhone() {
  const reveal = useReveal<HTMLDivElement>(80, 600);
  const voices = useVoices();
  const post = voices?.named?.theunipcs ?? voices?.named?.frankdegods ?? voices?.recent?.[0];
  return (
    <div ref={reveal} data-reveal className="relative w-[288px] [--rs:0.94] [--ry:110px] sm:w-[300px]">
      <div className="rounded-[36px] bg-gradient-to-b from-white/25 via-white/[0.06] to-white/10 p-px shadow-[0_40px_120px_-20px_rgba(0,0,0,0.9)]">
        <div className="rounded-[35px] bg-(--c-phone)/80 p-3.5 backdrop-blur-xl">
          <div aria-hidden className="mx-auto mb-4 h-1.5 w-14 rounded-full bg-white/10" />
          <div className="text-center">
            <span className={`num block text-[10px] tracking-[0.14em] uppercase ${MUTED}`}>example: copied it early</span>
            <span className="font-display mt-1 block text-[46px] leading-none font-light tracking-[-0.03em]">
              +424<span className="text-white/35">%</span>
            </span>
            <span className="mt-3 inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.05] px-2.5 py-1 text-[11px]">
              <SolanaMark size={11} /> solana
            </span>
          </div>

          <div className="mt-4 rounded-[22px] border border-white/[0.07] bg-white/[0.04] p-3">
            {post ? (
              <a href={post.url} target="_blank" rel="noreferrer noopener" className="group flex items-center gap-2.5">
                <PostAvatar post={post} size={28} />
                <span className="min-w-0 flex-1">
                  <span className={`num block truncate text-[10px] ${MUTED}`}>@{post.authorHandle} posted this</span>
                  <span className="block truncate text-xs font-semibold group-hover:underline">&ldquo;{short(post.body, 70)}&rdquo;</span>
                </span>
              </a>
            ) : (
              <span className={`num block text-[10px] ${MUTED}`}>example: copied it early</span>
            )}
            <svg viewBox="0 0 520 170" className="mt-3 w-full" fill="none" aria-hidden>
              <defs>
                <linearGradient id="hero-area" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0" stopOpacity="0.3" style={{ stopColor: "var(--c-secondary)" }} />
                  <stop offset="1" stopOpacity="0" style={{ stopColor: "var(--c-primary)" }} />
                </linearGradient>
                <linearGradient id="hero-line" x1="0" y1="0" x2="1" y2="0">
                  <stop offset="0" style={{ stopColor: "var(--c-primary)" }} />
                  <stop offset="1" style={{ stopColor: "var(--c-secondary)" }} />
                </linearGradient>
              </defs>
              <path d="M0 150 52 138 104 148 156 118 208 126 260 92 312 100 364 62 416 34 520 10V170H0Z" fill="url(#hero-area)" />
              <path d="M0 150 52 138 104 148 156 118 208 126 260 92 312 100 364 62 416 34 520 10" stroke="url(#hero-line)" strokeWidth="6" strokeLinejoin="round" />
              <circle cx="104" cy="148" r="11" stroke="#fff" strokeWidth="5" style={{ fill: "var(--c-phone)" }} />
            </svg>
          </div>

          <div aria-hidden className="mt-3 grid grid-cols-4 gap-2">
            {PHONE_BUTTONS.map((icon, i) => (
              <span key={i} className={`flex aspect-square items-center justify-center rounded-full ${i === 0 ? "sol-grad text-(--c-on-grad)" : "bg-white/[0.06] text-white/70"}`}>
                <svg {...ICON}>{icon}</svg>
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function StartButton({ d = 0 }: { d?: number }) {
  const { login } = useAuth();
  return (
    <div className="sol-in rounded-full border border-white/10 bg-white/[0.04] p-1.5 backdrop-blur-md" style={delay(d)}>
      <button onClick={login} className="sol-grad font-display group flex items-center gap-4 rounded-full py-1.5 pr-1.5 pl-7 font-semibold text-(--c-on-grad) shadow-[0_0_40px_rgb(var(--rgb-b)/0.3)] transition-[filter] hover:brightness-110">
        start trading
        <span className="flex h-10 w-10 items-center justify-center rounded-full bg-(--c-bg) text-white transition-transform group-hover:rotate-45">
          <ArrowUpRight />
        </span>
      </button>
    </div>
  );
}

function Hero() {
  const tokens = useBasket().filter((t) => t.group !== "currency");
  const left = useReveal<HTMLDivElement>(160, 800);
  const right = useReveal<HTMLDivElement>(240, 950);
  const cta = useReveal<HTMLDivElement>(320, 1400);
  return (
    <section className="relative isolate overflow-hidden">
      <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 bg-[radial-gradient(ellipse_80%_60%_at_50%_0%,rgb(var(--rgb-a)/0.10),transparent_70%)]" />
      <HeroBackdrop tokens={tokens} />
      <Header />
      <div className="relative mx-auto grid max-w-7xl grid-cols-1 items-start gap-10 px-5 pt-6 pb-16 md:px-8 lg:grid-cols-[1fr_auto_1fr] lg:gap-8 lg:pt-4 lg:pb-24">
        <div ref={left} data-reveal className="text-center lg:order-1 lg:pt-[250px]">
          <h1 className="font-display mx-auto max-w-[12ch] text-[42px] leading-[1.04] font-light tracking-[-0.035em] sm:text-[56px] lg:max-w-none lg:text-[32px] xl:text-[46px]">
            <Words words={[{ text: "be" }, { text: "early" }, { text: "to" }, { text: "everything.", brand: true }]} start={900} />
          </h1>
          <p className={`sol-in mx-auto mt-5 max-w-[30ch] text-[15px] ${MUTED}`} style={delay(1350)}>
            memes, stocks and perps from one USDC balance. every trade settles on solana.
          </p>
          {tokens.length >= 4 && (
            <div className="sol-in mt-6 flex justify-center gap-2" style={delay(1500)}>
              {tokens.slice(0, 5).map((t) => (
                <span key={`${t.chain}:${t.address}`} className="rounded-full border border-white/10 bg-white/[0.04] p-1">
                  <TokenIcon symbol={t.symbol} imageUrl={t.imageUrl} size={26} eager />
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="relative flex flex-col items-center lg:order-2">
          <span className={`sol-in mb-5 flex flex-col items-center gap-2 text-[11px] tracking-[0.14em] uppercase ${MUTED}`} style={delay(500)}>
            <Sparkle size={12} className="text-white" />
            <span className="flex items-center gap-1.5">
              built on <SolanaMark size={12} /> solana
            </span>
          </span>
          <div className="relative">
            {/* The horizon cuts through the phone a third of the way down, like the sun coming up behind it. */}
            <div aria-hidden className="pointer-events-none absolute inset-x-0 top-[150px] -z-10 flex justify-center">
              <Horizon />
              {DUST.map((p) => (
                <span key={`${p.x}${p.y}`} className="sol-twinkle absolute rounded-full bg-white" style={{ left: `calc(50% + ${p.x}px)`, top: p.y, width: p.s, height: p.s, ...delay(p.d) }} />
              ))}
            </div>
            <HeroPhone />
          </div>
          <div ref={cta} data-reveal className="mt-8 [--ry:30px]">
            <StartButton d={1700} />
          </div>
        </div>

        <div ref={right} data-reveal className="text-center lg:order-3 lg:pt-[250px]">
          <p className="font-display text-[34px] leading-[1.04] font-light tracking-[-0.035em] sm:text-[48px] lg:text-[32px] xl:text-[46px]">
            <span className="block whitespace-nowrap">
              <Words words={[{ text: "see" }, { text: "it" }, { text: "at" }, { text: "first", brand: true }]} start={1100} />
            </span>
            <span className="block whitespace-nowrap">
              <Words words={[{ text: "light." }, { text: "trade" }, { text: "it." }]} start={1450} />
            </span>
          </p>
          <a href="#inside" className="sol-in mt-6 inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.05] px-4 py-2 text-[13px] backdrop-blur-md transition-colors hover:border-white/25" style={delay(1800)}>
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-white/10">
              <ArrowDown />
            </span>
            see what&apos;s inside
          </a>
        </div>
      </div>
    </section>
  );
}

/* ── Live tape ─────────────────────────────────────────────────────────────────────────────── */

/** A real mix of stocks, big coins, memes and whatever's trending, with their actual logos and moves. */
function LiveTape() {
  const reveal = useReveal<HTMLDivElement>();
  const row = useBasket().filter((t) => t.group !== "currency");
  if (row.length < 6) return null;
  return (
    <div ref={reveal} data-reveal className="tape-hover relative overflow-hidden [--ry:24px] border-y border-white/[0.06] bg-white/[0.015] py-3.5">
      <div className="animate-tape flex w-max">
        {[...row, ...row].map((t, i) => (
          <Link key={`${t.chain}:${t.address}:${i}`} href={`/token/${t.chain}/${t.address}`} className="num mr-2.5 flex items-center gap-2 rounded-full border border-white/[0.08] bg-white/[0.03] py-1 pr-3.5 pl-1.5 text-xs whitespace-nowrap transition-colors hover:border-white/25">
            <TokenIcon symbol={t.symbol} imageUrl={t.imageUrl} size={22} eager />
            <span className="font-semibold">{t.symbol}</span>
            <span className={t.change24h >= 0 ? "text-(--c-up)" : "text-[#eb5271]"}>{formatPct(t.change24h)}</span>
          </Link>
        ))}
      </div>
      <div aria-hidden className="pointer-events-none absolute inset-y-0 left-0 w-24 bg-gradient-to-r from-(--c-bg) to-transparent" />
      <div aria-hidden className="pointer-events-none absolute inset-y-0 right-0 w-24 bg-gradient-to-l from-(--c-bg) to-transparent" />
    </div>
  );
}

/* ── Feature cards ─────────────────────────────────────────────────────────────────────────── */

const GLOWS = {
  "top-left": "-top-24 -left-24 bg-(--c-secondary)/15",
  "top-right": "-top-24 -right-24 bg-(--c-primary)/25",
  "bottom-center": "-bottom-32 left-1/3 bg-(--c-tertiary)/15",
  "bottom-right": "-right-24 -bottom-28 bg-(--c-primary)/20",
  "bottom-left": "-bottom-28 -left-24 bg-(--c-secondary)/15",
} as const;

function FeatureCard(props: { id: string; eyebrow: string; tone: "mint" | "blue"; title: ReactNode; body: string; art: ReactNode; artFirst?: boolean; glow: keyof typeof GLOWS; badge?: string; live?: boolean }) {
  const card = useReveal<HTMLElement>();
  const copy = useReveal<HTMLDivElement>(140);
  const art = useReveal<HTMLDivElement>(260);
  return (
    <section ref={card} data-reveal id={props.id} className="scroll-mt-24 [--ry:60px] rounded-[32px] bg-gradient-to-br from-white/[0.14] via-white/[0.04] to-white/[0.1] p-px">
      <div className="relative grid items-center gap-8 overflow-hidden rounded-[31px] bg-(--c-card) p-6 sm:p-8 md:grid-cols-2 md:gap-12 md:p-12">
        <div aria-hidden className={`pointer-events-none absolute h-80 w-80 rounded-full blur-[80px] ${GLOWS[props.glow]}`} />
        <div aria-hidden className="pointer-events-none absolute inset-x-16 top-0 h-px bg-gradient-to-r from-transparent via-white/30 to-transparent" />
        <div ref={copy} data-reveal className={`relative [--ry:28px] ${props.artFirst ? "md:order-2" : ""}`}>
          <p className="flex flex-wrap items-center gap-2">
            <span className={`${CARD_LABEL} inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1.5 ${props.tone === "mint" ? "text-(--c-secondary)" : "text-(--c-primary-soft)"}`}>
              <Sparkle size={10} />
              {props.eyebrow}
            </span>
            {props.badge && <span className="rounded-full border border-white/10 bg-white/[0.06] px-2.5 py-1 text-[11px] text-white">{props.badge}</span>}
          </p>
          <h2 className="font-display mt-5 text-[36px] leading-[1.04] font-light tracking-[-0.035em] md:text-[46px]">{props.title}</h2>
          <p className={`mt-4 max-w-md text-base md:text-lg ${MUTED}`}>{props.body}</p>
        </div>
        <div aria-hidden={props.live ? undefined : true} ref={art} data-reveal className={`relative min-w-0 [--rs:0.97] [--ry:70px] ${props.artFirst ? "md:order-1" : ""}`}>
          {props.art}
        </div>
      </div>
    </section>
  );
}

const PANEL = "rounded-2xl border border-white/[0.07] bg-white/[0.035]";

function AlphaFeedArt() {
  const voices = useVoices();
  const posts = [voices?.named?.frankdegods, voices?.named?.iruletrenches, voices?.named?.theunipcs, ...(voices?.recent ?? [])].filter((p): p is TrackerPostView => !!p).slice(0, 2);
  return (
    <div className="space-y-2.5">
      {posts.map((post) => (
        <a key={post.id} href={post.url} target="_blank" rel="noreferrer noopener" className={`block p-3.5 transition-colors hover:border-white/20 ${PANEL}`}>
          <div className="flex items-center gap-2.5">
            <PostAvatar post={post} size={28} />
            <span className="truncate text-sm font-semibold">@{post.authorHandle}</span>
            <span className="num ml-auto shrink-0 rounded-full border border-white/10 bg-white/[0.05] px-2 py-0.5 text-[10px] uppercase">𝕏 live</span>
          </div>
          <p className="mt-2 text-sm">{short(post.body, 110)}</p>
        </a>
      ))}
      <div className={`p-3.5 ${PANEL}`}>
        <div className="flex items-center gap-2.5">
          <span className="sol-grad flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold text-(--c-on-grad)">A</span>
          <span className="text-sm font-semibold">Solana Alpha Group</span>
          <span className="num ml-auto rounded-full bg-(--c-primary)/20 px-2 py-0.5 text-[10px] text-(--c-primary-soft) uppercase">telegram</span>
        </div>
        <p className="mt-2 text-sm">early call: new meme on Solana, liquidity locked.</p>
      </div>
    </div>
  );
}

function SafetyNetArt() {
  return (
    <div className="rounded-2xl border border-white/[0.08] bg-(--c-bg) p-3">
      <div className="relative overflow-hidden rounded-xl">
        <svg viewBox="0 0 400 240" className="w-full" fill="none">
          <defs>
            <linearGradient id="net-area" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopOpacity="0.32" style={{ stopColor: "var(--c-primary)" }} />
              <stop offset="1" stopOpacity="0.02" style={{ stopColor: "var(--c-primary)" }} />
            </linearGradient>
            <linearGradient id="net-line" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0" style={{ stopColor: "var(--c-primary)" }} />
              <stop offset="1" style={{ stopColor: "var(--c-secondary)" }} />
            </linearGradient>
          </defs>
          <rect width="400" height="48" fillOpacity="0.08" style={{ fill: "var(--c-up)" }} />
          <rect y="196" width="400" height="44" fill="#eb5271" fillOpacity="0.1" />
          <path d="M0 48H400" strokeWidth="2" strokeDasharray="4 5" style={{ stroke: "var(--c-up)" }} />
          <path d="M0 140H400" strokeOpacity="0.5" strokeDasharray="4 5" style={{ stroke: "var(--c-muted)" }} />
          <path d="M0 196H400" stroke="#eb5271" strokeWidth="1.5" strokeDasharray="4 5" />
          <path d="M0 128 50 142 80 148 110 142 150 118 190 126 230 92 270 98 310 70 345 76 380 50V240H0Z" fill="url(#net-area)" />
          <path d="M0 128 50 142 80 148 110 142 150 118 190 126 230 92 270 98 310 70 345 76 380 50" stroke="url(#net-line)" strokeWidth="3" strokeLinejoin="round" />
          <circle cx="80" cy="148" r="7" stroke="#f5f4f7" strokeWidth="2.5" style={{ fill: "var(--c-bg)" }} />
          <circle cx="380" cy="50" r="13" strokeOpacity="0.4" strokeWidth="2" style={{ stroke: "var(--c-up)" }} />
          <circle cx="380" cy="50" r="7" style={{ fill: "var(--c-up)" }} />
          <text x="10" y="32" fontFamily="monospace" fontSize="14" style={{ fill: "var(--c-up)" }}>TAKE PROFIT +60%</text>
          <text x="10" y="124" fill="#f5f4f7" fontFamily="monospace" fontSize="13">LIMIT BUY · FILLED</text>
          <text x="10" y="224" fill="#eb5271" fontFamily="monospace" fontSize="14">STOP LOSS -10%</text>
        </svg>
      </div>
      <div className="mt-2.5 flex items-center gap-2 rounded-xl border border-(--c-up)/30 bg-(--c-up)/10 px-3 py-2 text-xs font-semibold">
        <span className="text-(--c-up)">✓</span> position protected
      </div>
    </div>
  );
}

function Toggle({ on }: { on: boolean }) {
  return (
    <span className={`flex h-6 w-11 shrink-0 items-center rounded-full p-0.5 ${on ? "sol-grad justify-end" : "justify-start bg-white/10"}`}>
      <span className="h-5 w-5 rounded-full bg-white" />
    </span>
  );
}

function AutoCopyArt() {
  const rows = [
    { initial: "AI", tile: "sol-grad text-(--c-on-grad)", name: "momentum bot", detail: "AI bot · $50 per trade", gain: "+31%", on: true },
    { initial: "SM", tile: "bg-(--c-up)/15 text-(--c-up)", name: "smart money bot", detail: "AI bot · $100 per trade", gain: "+64%", on: true },
    { initial: "ST", tile: "bg-white/10 text-(--c-muted)", name: "stocks bot", detail: "AI bot · paused", gain: "+12%", on: false },
  ];
  return (
    <div className="space-y-2.5">
      {rows.map((r) => (
        <div key={r.name} className={`flex items-center gap-3 rounded-2xl border p-3 ${r.on ? "border-(--c-primary)/35 bg-white/[0.04]" : "border-white/[0.05] bg-white/[0.02]"}`}>
          <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-sm font-bold ${r.tile}`}>{r.initial}</span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-semibold">{r.name}</span>
            <span className={`block truncate text-xs ${MUTED}`}>{r.detail}</span>
          </span>
          <span className={`num text-xs ${r.on ? "text-(--c-up)" : MUTED}`}>{r.gain}</span>
          <Toggle on={r.on} />
        </div>
      ))}
    </div>
  );
}

function ReputationArt() {
  const others = [
    { rank: "02", name: "runner-up", score: 84, tone: "from-(--c-primary) to-(--c-secondary)" },
    { rank: "03", name: "third place", score: 79, tone: "from-(--c-primary) to-(--c-secondary)" },
    { rank: "—", name: "the loudest account", score: 22, tone: "from-[#eb5271] to-[#eb5271]" },
  ];
  return (
    <div className="space-y-2.5">
      <div className={`flex items-center gap-5 p-4 ${PANEL}`}>
        <div className="relative h-16 w-28 shrink-0">
          <svg viewBox="0 0 120 68" className="w-full" fill="none">
            <defs>
              <linearGradient id="gauge" x1="0" y1="1" x2="1" y2="0">
                <stop offset="0" style={{ stopColor: "var(--c-primary)" }} />
                <stop offset="1" style={{ stopColor: "var(--c-secondary)" }} />
              </linearGradient>
            </defs>
            <path d="M8 62a52 52 0 0 1 104 0" stroke="rgba(255,255,255,0.1)" strokeWidth="9" strokeLinecap="round" />
            <path d="M8 62a52 52 0 0 1 100-20" stroke="url(#gauge)" strokeWidth="9" strokeLinecap="round" />
          </svg>
          <span className="font-display absolute inset-x-0 bottom-0 text-center text-2xl font-semibold">92</span>
        </div>
        <div className="min-w-0">
          <p className="font-semibold">top of the board</p>
          <p className={`text-xs ${MUTED}`}>reputation score</p>
          <p className="num mt-1 text-[11px] text-(--c-up)">TOP 1% · 41 RIGHT CALLS</p>
        </div>
      </div>
      {others.map((o) => (
        <div key={o.name} className="flex items-center gap-3 rounded-xl border border-white/[0.05] bg-white/[0.025] px-3.5 py-2.5">
          <span className={`num w-5 text-xs ${MUTED}`}>{o.rank}</span>
          <span className="min-w-0 flex-1 truncate text-sm font-semibold">{o.name}</span>
          <span className="h-1.5 w-20 overflow-hidden rounded-full bg-white/10">
            <span className={`block h-full rounded-full bg-gradient-to-r ${o.tone}`} style={{ width: `${o.score}%` }} />
          </span>
          <span className={`num w-6 text-right text-sm ${o.score < 50 ? "text-[#eb5271]" : ""}`}>{o.score}</span>
        </div>
      ))}
    </div>
  );
}

function PortfolioArt() {
  const legend = [
    { label: "stocks 47%", color: "bg-(--c-primary)", width: 47 },
    { label: "crypto 36%", color: "bg-(--c-secondary)", width: 36 },
    { label: "currency 8%", color: "bg-white/80", width: 8 },
    { label: "memes 7%", color: "bg-(--c-tertiary)", width: 7 },
  ];
  const rows = [
    { symbol: "NVDA", kind: "stock", value: "$4,820", change: "+12.4%", tint: "text-(--c-primary-soft)" },
    { symbol: "TSLA", kind: "stock", value: "$2,140", change: "+4.2%", tint: "text-(--c-primary-soft)" },
    { symbol: "BTC", kind: "crypto", value: "$3,900", change: "+8.1%", tint: "text-(--c-secondary)" },
    { symbol: "SOL", kind: "crypto", value: "$1,450", change: "+1.8%", tint: "text-(--c-secondary)" },
    { symbol: "EURC", kind: "currency", value: "$1,200", change: "+0.4%", tint: "text-white" },
    { symbol: "BONK", kind: "memecoin", value: "$640", change: "+88%", tint: "text-(--c-tertiary)" },
    { symbol: "WIF", kind: "memecoin", value: "$310", change: "+41%", tint: "text-(--c-tertiary)" },
  ];
  return (
    <div className={`p-4 ${PANEL}`}>
      <p className={`${CARD_LABEL} ${MUTED}`}>portfolio</p>
      <div className="mt-1 flex items-end justify-between gap-2">
        <p className="font-display text-3xl font-light tracking-[-0.03em]">$14,660</p>
        <span className="num rounded-full bg-(--c-up)/15 px-2.5 py-1 text-[11px] text-(--c-up)">+18.4% this month</span>
      </div>
      <div className="mt-3 flex h-1.5 gap-1">
        {legend.map((l) => (
          <span key={l.label} className={`rounded-full ${l.color}`} style={{ width: `${l.width}%` }} />
        ))}
      </div>
      <div className={`num mt-2 flex flex-wrap gap-x-3 gap-y-1 text-[10px] ${MUTED}`}>
        {legend.map((l) => (
          <span key={l.label} className="flex items-center gap-1">
            <span className={`h-1.5 w-1.5 rounded-full ${l.color}`} />
            {l.label}
          </span>
        ))}
      </div>
      <div className="mt-3 divide-y divide-white/[0.06]">
        {rows.map((r) => (
          <div key={r.symbol} className="flex items-center gap-3 py-2">
            <TokenIcon symbol={r.symbol} imageUrl={`/brand/tokens/${r.symbol.toLowerCase()}.png`} size={32} />
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold">{r.symbol}</span>
              <span className={`num block text-[10px] uppercase ${r.tint}`}>{r.kind}</span>
            </span>
            <span className="text-right">
              <span className="num block text-sm">{r.value}</span>
              <span className="num block text-[11px] text-(--c-up)">{r.change}</span>
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ── Core features: a pinned section whose cards swipe left as you scroll down ─────────────── */

function SwipeRow({ on, label, detail }: { on: boolean; label: string; detail: string }) {
  return (
    <div className="flex items-center gap-3 rounded-xl border border-white/[0.06] bg-white/[0.03] px-3 py-2.5">
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold">{label}</span>
        <span className={`num block truncate text-[10px] ${MUTED}`}>{detail}</span>
      </span>
      <Toggle on={on} />
    </div>
  );
}

function AgentSwipeArt() {
  return (
    <div className={`space-y-2.5 p-3.5 ${PANEL}`}>
      <div className="flex items-center gap-2.5">
        <span className="sol-grad flex h-8 w-8 items-center justify-center rounded-lg text-[11px] font-bold text-(--c-on-grad)">AI</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">momentum_ai</span>
          <span className={`num block text-[10px] ${MUTED}`}>thought 2m ago</span>
        </span>
        <span className="num rounded-full bg-(--c-primary)/20 px-2 py-0.5 text-[10px] text-(--c-primary-soft) uppercase">ai</span>
      </div>
      <p className={`rounded-xl border border-white/[0.06] bg-black/30 px-3 py-2 text-xs leading-relaxed ${MUTED}`}>
        &ldquo;look for rising volume and deep liquidity. take profit around +40%, cut losers at -15%.&rdquo;
      </p>
      <div className="num space-y-1.5 text-[11px]">
        <p className="flex items-center gap-2">
          <span className="h-1.5 w-1.5 rounded-full bg-(--c-up)" /> bought BONK · volume rising
        </p>
        <p className={`flex items-center gap-2 ${MUTED}`}>
          <span className="h-1.5 w-1.5 rounded-full bg-white/30" /> no trade this round
        </p>
      </div>
    </div>
  );
}

function ScopeSwipeArt() {
  return (
    <div className="space-y-2">
      <SwipeRow on label="spot" detail="buy and sell tokens and stocks" />
      <SwipeRow on label="perps" detail="long or short, with leverage" />
      <SwipeRow on={false} label="lending" detail="earn on idle USDC" />
      <div className={`num flex justify-between px-1 pt-1 text-[10px] ${MUTED}`}>
        <span>$100 per trade</span>
        <span>$1,000 per day</span>
      </div>
    </div>
  );
}

function CopySwipeArt() {
  return (
    <div className={`space-y-2.5 p-3.5 ${PANEL}`}>
      <div className="flex items-center gap-2.5">
        <span className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 text-xs font-bold">K</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-semibold">@top_caller</span>
          <span className={`num block text-[10px] ${MUTED}`}>$50 per trade</span>
        </span>
        <span className="sol-grad rounded-full px-3 py-1 text-[11px] font-semibold text-(--c-on-grad)">copying</span>
      </div>
      <div className="num space-y-1.5 text-[11px]">
        <p className="flex items-center justify-between rounded-lg bg-(--c-up)/10 px-2.5 py-1.5">
          <span>✓ copied buy · WIF</span>
          <span className="text-(--c-up)">$50</span>
        </p>
        <p className="flex items-center justify-between rounded-lg bg-white/[0.04] px-2.5 py-1.5">
          <span>✓ copied sell · 50%</span>
          <span className="text-(--c-up)">+22%</span>
        </p>
        <p className="flex items-center justify-between rounded-lg bg-[#f5b945]/10 px-2.5 py-1.5 text-[#f5b945]">
          <span>skipped · price impact 7.1%</span>
          <span>!</span>
        </p>
      </div>
    </div>
  );
}

function PerpsSwipeArt() {
  return (
    <div className={`p-3.5 ${PANEL}`}>
      <div className="flex items-center justify-between gap-2">
        <span className="flex rounded-full bg-black/30 p-0.5 text-[11px] font-semibold">
          <span className="rounded-full bg-(--c-up) px-3 py-1 text-(--c-on-grad)">long</span>
          <span className={`px-3 py-1 ${MUTED}`}>short</span>
        </span>
        <span className="num flex gap-1 text-[10px]">
          {["2x", "5x", "10x"].map((x) => (
            <span key={x} className={`rounded-md px-1.5 py-0.5 ${x === "5x" ? "sol-grad text-(--c-on-grad)" : "bg-white/[0.06]"}`}>
              {x}
            </span>
          ))}
        </span>
      </div>
      <svg viewBox="0 0 300 90" className="mt-3 w-full" fill="none" aria-hidden>
        <defs>
          <linearGradient id="perp-area" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopOpacity="0.28" style={{ stopColor: "var(--c-up)" }} />
            <stop offset="1" stopOpacity="0" style={{ stopColor: "var(--c-up)" }} />
          </linearGradient>
        </defs>
        <path d="M0 70 30 64 60 72 90 52 120 58 150 40 180 46 210 28 240 34 270 14 300 18V90H0Z" fill="url(#perp-area)" />
        <path d="M0 70 30 64 60 72 90 52 120 58 150 40 180 46 210 28 240 34 270 14 300 18" strokeWidth="2.5" strokeLinejoin="round" style={{ stroke: "var(--c-up)" }} />
        <path d="M0 60H300" strokeOpacity="0.4" strokeDasharray="4 5" style={{ stroke: "var(--c-muted)" }} />
      </svg>
      <div className="mt-2 flex items-end justify-between">
        <span>
          <span className="block text-sm font-semibold">NVDA · long 5x</span>
          <span className={`num block text-[10px] ${MUTED}`}>entry $182.40</span>
        </span>
        <span className="font-display text-2xl font-light text-(--c-up)">+18.6%</span>
      </div>
    </div>
  );
}

const CORE = [
  {
    eyebrow: "ai agents",
    title: (
      <>
        an agent that
        <br />
        <span className="sol-text">trades for you.</span>
      </>
    ),
    body: "write its strategy in your own words. it reads it every time it thinks, and each round it can decide to do nothing.",
    points: ["pick the model it thinks with", "on the leaderboard with an AI tag"],
    art: <AgentSwipeArt />,
  },
  {
    eyebrow: "agents trade everything",
    title: (
      <>
        spot, perps
        <br />
        <span className="sol-text">and lending.</span>
      </>
    ),
    body: "your agent chooses spot, perps or lending on its own, within what you allow.",
    points: ["you set what it can touch and how much", "only you can fund it, withdraw or talk to it"],
    art: <ScopeSwipeArt />,
  },
  {
    eyebrow: "copy trading",
    title: (
      <>
        copy anyone.
        <br />
        <span className="sol-text">trade for trade.</span>
      </>
    ),
    body: "open someone's profile and press copy. their trades mirror to you, automatically.",
    points: ["sells the same share of what you copied, never your own tokens", "risky buys are skipped, and you're told why"],
    art: <CopySwipeArt />,
  },
  {
    eyebrow: "perps",
    title: (
      <>
        go long or short.
        <br />
        <span className="sol-text">with leverage.</span>
      </>
    ),
    body: "trade perps on stocks and crypto, like NVDA or ETH, right next to spot.",
    points: ["pick your side, size and leverage", "leverage magnifies losses: a position closes if losses reach most of its collateral"],
    art: <PerpsSwipeArt />,
  },
];

/** How many pixels of vertical scroll each pixel of sideways travel takes. Above 1 slows the swipe
 *  down so each card gets a moment in focus. */
const SWIPE_PACE = 1.35;

function SwipeFeatures() {
  const sectionRef = useRef<HTMLElement>(null);
  const stickyRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const countRef = useRef<HTMLSpanElement>(null);
  const barRef = useRef<HTMLSpanElement>(null);
  const head = useReveal<HTMLDivElement>();

  useEffect(() => {
    const section = sectionRef.current;
    const sticky = stickyRef.current;
    const track = trackRef.current;
    if (!section || !sticky || !track) return;
    const cards = [...track.querySelectorAll<HTMLElement>("[data-swipe-card]")];
    let distance = 0;
    let scrollLen = 0;
    let centers: number[] = [];
    let step = 1;
    let frame = 0;

    // Scroll position → sideways travel. Everything is written straight to the DOM in one frame,
    // so scrolling never re-renders React; only transform and opacity change.
    const update = () => {
      frame = 0;
      const p = scrollLen ? Math.min(1, Math.max(0, -section.getBoundingClientRect().top / scrollLen)) : 0;
      track.style.transform = `translate3d(${-p * distance}px,0,0)`;
      const f = p * (cards.length - 1);
      const i = Math.min(cards.length - 2, Math.floor(f));
      const focus = centers[i]! + (centers[i + 1]! - centers[i]!) * (f - i);
      cards.forEach((card, n) => {
        const t = Math.min(1, Math.abs(centers[n]! - focus) / step);
        card.style.opacity = String(1 - 0.5 * t);
        card.style.transform = `scale(${1 - 0.05 * t})`;
      });
      if (countRef.current) countRef.current.textContent = String(Math.round(f) + 1).padStart(2, "0");
      if (barRef.current) barRef.current.style.transform = `scaleX(${0.08 + 0.92 * p})`;
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    const measure = () => {
      distance = Math.max(0, track.scrollWidth - sticky.clientWidth);
      scrollLen = distance * SWIPE_PACE;
      centers = cards.map((c) => c.offsetLeft + c.offsetWidth / 2);
      step = centers.length > 1 ? centers[1]! - centers[0]! : 1;
      section.style.height = `${sticky.clientHeight + scrollLen}px`;
      update();
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(track);
    ro.observe(sticky);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      ro.disconnect();
      window.removeEventListener("scroll", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <section ref={sectionRef} id="core" aria-label="Core features" className="relative">
      <div ref={stickyRef} className="sticky top-0 flex h-[100svh] flex-col justify-center gap-7 overflow-hidden py-8 md:gap-10">
        <div aria-hidden className="pointer-events-none absolute top-1/2 left-1/2 -z-10 h-[60%] w-[80%] -translate-x-1/2 -translate-y-1/2 rounded-full bg-(--c-primary)/10 blur-[120px]" />
        <div ref={head} data-reveal className="mx-auto flex w-full max-w-6xl items-end justify-between gap-6 px-5 [--ry:14px] md:px-8">
          <div>
            <p className={`${CARD_LABEL} inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1.5 text-(--c-secondary)`}>
              <Sparkle size={10} />
              core features
            </p>
            <h2 className="font-display mt-4 text-[34px] leading-[1.04] font-light tracking-[-0.035em] md:text-[52px]">
              trade smarter.
              <br />
              <span className="sol-text">or let it trade for you.</span>
            </h2>
          </div>
          <div className="hidden shrink-0 text-right sm:block">
            <p className="num text-sm">
              <span ref={countRef}>01</span>
              <span className={MUTED}> / {String(CORE.length).padStart(2, "0")}</span>
            </p>
            <span className="mt-3 block h-[2px] w-40 overflow-hidden rounded-full bg-white/10">
              <span ref={barRef} className="sol-grad block h-full w-full origin-left" style={{ transform: "scaleX(0.08)" }} />
            </span>
            <p className={`num mt-3 flex items-center justify-end gap-1.5 text-[10px] tracking-[0.14em] uppercase ${MUTED}`}>
              scroll <ArrowDown />
            </p>
          </div>
        </div>

        <div ref={trackRef} className="relative flex w-max gap-4 pr-5 pl-5 will-change-transform md:gap-6 md:pr-8 md:pl-[max(2rem,calc((100vw-72rem)/2+2rem))]">
          {CORE.map((c, i) => (
            <article key={c.eyebrow} data-swipe-card className="w-[84vw] max-w-[420px] shrink-0 origin-center rounded-[28px] bg-gradient-to-br from-white/[0.16] via-white/[0.04] to-white/[0.1] p-px will-change-transform sm:w-[440px] sm:max-w-none lg:w-[500px]">
              <div className="relative flex h-full flex-col overflow-hidden rounded-[27px] bg-(--c-card) p-5 md:p-7">
                <div aria-hidden className={`pointer-events-none absolute -top-24 -right-24 h-64 w-64 rounded-full blur-[80px] ${i % 2 ? "bg-(--c-secondary)/12" : "bg-(--c-primary)/22"}`} />
                <div className="relative flex items-center justify-between">
                  <span className={`${CARD_LABEL} ${i % 2 ? "text-(--c-secondary)" : "text-(--c-primary-soft)"}`}>{c.eyebrow}</span>
                  <span className="font-display text-sm text-white/25">{String(i + 1).padStart(2, "0")}</span>
                </div>
                <h3 className="font-display relative mt-3 text-[26px] leading-[1.06] font-light tracking-[-0.03em] md:text-[34px]">{c.title}</h3>
                <p className={`relative mt-3 text-sm md:text-[15px] ${MUTED}`}>{c.body}</p>
                <div aria-hidden className="relative mt-4 md:mt-5">
                  {c.art}
                </div>
                <ul className="relative mt-4 space-y-1.5 text-[12px] md:text-[13px]">
                  {c.points.map((pt) => (
                    <li key={pt} className="flex gap-2">
                      <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-(--c-secondary)" />
                      <span className={MUTED}>{pt}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}

function Features() {
  return (
    <div id="inside" className="mx-auto max-w-6xl scroll-mt-6 space-y-5 px-4 py-14 md:px-8 md:py-20">
      <FeatureCard
        id="alpha"
        eyebrow="alpha feed"
        tone="mint"
        glow="top-left"
        title={
          <>
            all the alpha.
            <br />
            <span className="sol-text">one feed.</span>
          </>
        }
        body="theses from your favourite traders, plus live alpha from X and Telegram."
        art={<AlphaFeedArt />}
        live
      />
      <FeatureCard
        id="protect"
        eyebrow="protect yourself"
        tone="blue"
        glow="top-right"
        artFirst
        title={
          <>
            ape in.
            <br />
            <span className="sol-text">with a safety net.</span>
          </>
        }
        body="limit orders, stop losses and take profits on every trade."
        art={<SafetyNetArt />}
      />
      <FeatureCard
        id="auto-copy"
        eyebrow="auto copy"
        badge="coming soon"
        tone="mint"
        glow="bottom-center"
        title={
          <>
            copy the best.
            <br />
            <span className="sol-text">on autopilot.</span>
          </>
        }
        body="follow AI bots or your favourite KOLs. their trades copy to you, automatically."
        art={<AutoCopyArt />}
      />
      <FeatureCard
        id="reputation"
        eyebrow="reputation score"
        tone="blue"
        glow="bottom-right"
        artFirst
        title={
          <>
            ranked for
            <br />
            <span className="sol-text">being right.</span>
          </>
        }
        body="every caller gets a score. loud doesn't count. right does."
        art={<ReputationArt />}
      />
      <FeatureCard
        id="one-platform"
        eyebrow="one platform"
        tone="mint"
        glow="bottom-left"
        title={
          <>
            stocks to memes.
            <br />
            <span className="sol-text">one place.</span>
          </>
        }
        body="your entire portfolio, managed right here."
        art={<PortfolioArt />}
      />
    </div>
  );
}

/* ── Closing ───────────────────────────────────────────────────────────────────────────────── */

function Closing() {
  const words = useReveal<HTMLParagraphElement>();
  const cta = useReveal<HTMLDivElement>(180);
  return (
    <section className="relative isolate overflow-hidden pt-24 pb-24 text-center md:pt-32 md:pb-32">
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-[48%] -z-10 flex justify-center">
        <Horizon />
      </div>
      <div className="relative px-4">
        <p ref={words} data-reveal className="font-display [--ry:60px] text-[15vw] leading-[0.98] font-light tracking-[-0.045em] whitespace-nowrap md:text-[128px]">
          don&rsquo;t fomo.
          <br />
          <span className="sol-text">be early.</span>
        </p>
        <div ref={cta} data-reveal className="mt-12 flex justify-center [--ry:30px] md:mt-16">
          <StartButton />
        </div>
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="border-t border-white/[0.07]">
      <div className="mx-auto flex max-w-7xl flex-col gap-6 px-5 py-8 md:flex-row md:items-center md:justify-between md:px-8">
        <div className="flex flex-wrap items-center gap-4">
          <Wordmark />
          <span className={`flex items-center gap-1.5 rounded-full border border-white/10 px-3 py-1 text-[11px] ${MUTED}`}>
            <SolanaMark size={11} /> solana
            <span className="mx-1 h-3 w-px bg-white/15" />
            <GeckoMark size={12} /> coingecko
          </span>
        </div>
        <nav aria-label="Legal" className={`flex flex-wrap gap-x-6 gap-y-2 text-sm ${MUTED}`}>
          <Link href="/discovery" className="hover:text-white">
            Discover
          </Link>
          <Link href="/analytics" className="hover:text-white">
            Analytics
          </Link>
          <Link href="/legal/terms" className="hover:text-white">
            Terms
          </Link>
          <Link href="/legal/privacy" className="hover:text-white">
            Privacy
          </Link>
          <Link href="/legal/risk" className="hover:text-white">
            Risk
          </Link>
        </nav>
      </div>
      <p className="mx-auto max-w-7xl px-5 pb-8 text-xs text-white/35 md:px-8">Trading involves risk, including the loss of principal. Nothing here is financial advice. Posts marked live are real posts, shortened with links removed, and don&apos;t mean their authors use or endorse this app. All other names and figures are illustrative.</p>
    </footer>
  );
}

export function Landing() {
  return (
    <div className={`sol-landing theme-${THEME} min-h-dvh overflow-x-clip text-(--c-ink)`}>
      <main>
        <Hero />
        <LiveTape />
        <SwipeFeatures />
        <Features />
        <Closing />
      </main>
      <Footer />
    </div>
  );
}
