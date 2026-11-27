import type { MetadataRoute } from "next";
import { PRODUCT_NAME } from "@/lib/brand";

// Lets the dashboard be installed to the home screen: on iOS via Share ->
// "Add to Home Screen", on Android through the install prompt. It then opens
// standalone, without browser chrome, which makes checking campaigns from a
// phone practical. The full product name on the home screen too (B9); some
// phones cut a name this long.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: PRODUCT_NAME,
    short_name: PRODUCT_NAME,
    description: "Comment-to-DM automation",
    start_url: "/overview",
    display: "standalone",
    orientation: "portrait",
    background_color: "#18181b",
    theme_color: "#18181b",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
