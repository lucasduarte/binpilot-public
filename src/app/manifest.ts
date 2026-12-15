import type { MetadataRoute } from "next";

/** Lets Android install the page as an app (own window and home-screen icon). */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "BinPilot Community",
    short_name: "BinPilot",
    description: "Meteora DLMM terminal",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#0B0E13",
    theme_color: "#0B0E13",
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
      {
        src: "/icons/icon-maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  };
}
