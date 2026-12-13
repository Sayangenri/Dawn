import { useId } from "react";

/** The logo: the first sliver of sun over the horizon, violet sky into peach light, with three short rays. */
export function LogoMark({ width = 24, className = "" }: { width?: number; className?: string }) {
  const id = useId();
  return (
    <svg width={width} height={width * (30 / 40)} viewBox="0 0 40 30" aria-hidden className={className}>
      <defs>
        <linearGradient id={id} gradientUnits="userSpaceOnUse" x1="0" y1="2" x2="0" y2="23">
          <stop offset="0" stopColor="#b8a2ff" />
          <stop offset="1" stopColor="#ffb37a" />
        </linearGradient>
      </defs>
      <path fill={`url(#${id})`} d="M9 23a11 11 0 0 1 22 0Z" />
      <g stroke={`url(#${id})`} strokeWidth="2.4" strokeLinecap="round">
        <path d="M20 2.5v4" />
        <path d="M7.6 7.6l2.8 2.8" />
        <path d="M32.4 7.6l-2.8 2.8" />
      </g>
      <rect fill="#f6f4fb" x="2" y="24.6" width="36" height="2.8" rx="1.4" />
    </svg>
  );
}

export function XLogo({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden className="shrink-0">
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.714 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  );
}

export function TelegramLogo({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden className="shrink-0">
      <circle cx="12" cy="12" r="12" fill="#29a9eb" />
      <path fill="#fff" d="M5.4 11.8c3.5-1.5 5.8-2.5 7-3 3.3-1.4 4-1.6 4.5-1.6.1 0 .3 0 .5.2.1.1.2.3.2.4v.6c-.2 1.9-1 6.6-1.4 8.7-.2.9-.5 1.2-.8 1.2-.7.1-1.3-.5-1.9-.9-1-.7-1.6-1-2.6-1.7-1.1-.7-.4-1.1.3-1.8.2-.2 3-2.8 3.1-3 0 0 0-.1-.1-.2h-.3c-.1 0-1.8 1.1-5 3.3-.5.3-.9.5-1.3.5-.4 0-1.2-.2-1.8-.4-.7-.2-1.3-.4-1.2-.8 0-.2.3-.4.8-.6z" />
    </svg>
  );
}

export function Wordmark({ size = 22 }: { size?: number }) {
  return (
    <span className="flex items-center gap-2">
      <LogoMark width={size} />
      <span className="font-display text-lg tracking-tight">
        <span className="font-semibold">dawn</span> <span className="font-normal text-muted">markets</span>
      </span>
    </span>
  );
}
