import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Firstlight",
    short_name: "Firstlight",
    description: "Trade anything from one USDC balance that settles on Solana, with thesis posts from people who actually hold.",
    start_url: "/discovery",
    display: "standalone",
    orientation: "portrait",
    background_color: "#07060c",
    theme_color: "#07060c",
    categories: ["finance"],
    icons: [
      { src: "/brand/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/brand/icon-512.png", sizes: "512x512", type: "image/png" },
      { src: "/brand/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
