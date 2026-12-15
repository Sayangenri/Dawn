"use client";

import Link from "next/link";
import { useId, type CSSProperties } from "react";
import { Wordmark } from "@/components/brand";
import { useAuth } from "@/lib/auth";
import "./landing.css";

/** Colour theme for the landing page: "dawn" (the brand), "solana" or "fomo". Colours live in landing.css. */
const THEME: "dawn" | "solana" | "fomo" = "dawn";

const MUTED = "text-(--c-muted)";
const delay = (ms: number) => ({ "--d": `${ms}ms` }) as CSSProperties;

/** Real pages in the app. All of them can be browsed before signing in. */
const NAV = [
  { href: "/discovery", label: "Markets" },
  { href: "/stocks", label: "Stocks" },
  { href: "/perps", label: "Perps" },
  { href: "/lend", label: "Lend" },
  { href: "/leaderboard", label: "Leaderboard" },
];

const FEATURES = [
  { href: "/discovery", title: "Any token", body: "Solana and 8 more chains." },
  { href: "/stocks", title: "Stocks", body: "Tokenized shares, 24/7." },
  { href: "/perps", title: "Perps", body: "Long or short with leverage." },
  { href: "/lend", title: "Lend", body: "Earn yield on your USDC." },
];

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

function Header() {
  const { login } = useAuth();
  return (
    <header className="sol-fade-in relative z-20 mx-auto flex max-w-6xl items-center justify-between gap-4 px-5 py-5 md:px-8" style={delay(100)}>
      <Link href="/" aria-label="Dawn Markets home" className="shrink-0">
        <Wordmark />
      </Link>
      <nav aria-label="Main" className="hidden items-center gap-7 md:flex">
        {NAV.map((n) => (
          <Link key={n.href} href={n.href} className={`text-sm ${MUTED} transition-colors hover:text-white`}>
            {n.label}
          </Link>
        ))}
      </nav>
      <button onClick={login} className="shrink-0 rounded-full border border-white/15 px-4 py-2 text-sm font-medium transition-colors hover:border-white/40">
        Sign in
      </button>
    </header>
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

function Hero() {
  const { login } = useAuth();
  return (
    <section className="relative isolate overflow-hidden">
      <Header />
      <div className="relative mx-auto flex max-w-3xl flex-col items-center px-5 pt-20 pb-40 text-center md:pt-28 md:pb-52">
        <span className={`sol-in flex items-center gap-2 text-xs tracking-[0.14em] uppercase ${MUTED}`} style={delay(200)}>
          Built on <SolanaMark size={12} /> Solana
        </span>
        <h1 className="font-display sol-in mt-6 text-[48px] leading-[1] font-light tracking-[-0.04em] sm:text-[72px] md:text-[88px]" style={delay(350)}>
          Be early to <span className="sol-text">everything.</span>
        </h1>
        <p className={`sol-in mt-6 max-w-[36ch] text-base sm:text-lg ${MUTED}`} style={delay(500)}>
          Trade tokens, stocks and perps from one USDC balance. Every trade settles on Solana.
        </p>
        <div className="sol-in mt-10 flex flex-wrap items-center justify-center gap-3" style={delay(650)}>
          <button onClick={login} className="sol-grad font-display flex items-center gap-2 rounded-full px-6 py-3 font-semibold text-(--c-on-grad) transition-[filter] hover:brightness-110">
            Start trading <ArrowUpRight size={16} />
          </button>
          <Link href="/discovery" className="rounded-full border border-white/15 px-6 py-3 font-medium transition-colors hover:border-white/40">
            Explore markets
          </Link>
        </div>
        <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 -z-10 flex justify-center">
          <Horizon />
        </div>
      </div>
    </section>
  );
}

function Features() {
  return (
    <section aria-label="What you can trade" className="mx-auto grid max-w-6xl grid-cols-2 gap-px overflow-hidden border-y border-white/[0.07] bg-white/[0.07] md:grid-cols-4">
      {FEATURES.map((f) => (
        <Link key={f.href} href={f.href} className="group bg-(--c-bg) px-5 py-8 transition-colors hover:bg-white/[0.03] md:px-8">
          <span className="font-display flex items-center justify-between text-lg">
            {f.title}
            <span className={`${MUTED} transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5`}>
              <ArrowUpRight size={16} />
            </span>
          </span>
          <span className={`mt-1 block text-sm ${MUTED}`}>{f.body}</span>
        </Link>
      ))}
    </section>
  );
}

function Footer() {
  return (
    <footer className="mx-auto flex max-w-6xl flex-col gap-4 px-5 py-8 text-sm md:flex-row md:items-center md:justify-between md:px-8">
      <span className={`flex items-center gap-2 ${MUTED}`}>
        <GeckoMark size={14} /> Market data by CoinGecko
      </span>
      <nav aria-label="Legal" className={`flex flex-wrap gap-x-6 gap-y-2 ${MUTED}`}>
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
    </footer>
  );
}

export function Landing() {
  return (
    <div className={`sol-landing theme-${THEME} flex min-h-dvh flex-col overflow-x-clip text-(--c-ink)`}>
      <main className="flex-1">
        <Hero />
        <Features />
      </main>
      <Footer />
      <p className="mx-auto w-full max-w-6xl px-5 pb-8 text-xs text-white/35 md:px-8">Trading involves risk, including the loss of principal. Nothing here is financial advice.</p>
    </div>
  );
}
