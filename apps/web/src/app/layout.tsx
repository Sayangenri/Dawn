import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono, Space_Grotesk } from "next/font/google";
import type { ReactNode } from "react";
import "./globals.css";
import { Providers } from "./providers";

const sans = Geist({ subsets: ["latin"], variable: "--font-geist" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono" });
// Display face for the marketing landing's headline and wordmark. Self-hosted by next/font,
// so it stays same-origin and within the font-src CSP.
const display = Space_Grotesk({ subsets: ["latin"], weight: ["300", "400", "500", "600", "700"], variable: "--font-space-grotesk" });

export const metadata: Metadata = {
  metadataBase: new URL(process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3100"),
  title: { default: "Dawn Markets", template: "%s · Dawn Markets" },
  description: "Trade any token, tokenized stock or perp from one USDC balance that settles on Solana, with thesis posts pinned to the chart by people who actually hold.",
  appleWebApp: { capable: true, title: "Dawn Markets", statusBarStyle: "black-translucent" },
  icons: { icon: "/brand/icon-192.png", apple: "/brand/icon-180.png" },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#07060c",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable} ${display.variable}`}>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
