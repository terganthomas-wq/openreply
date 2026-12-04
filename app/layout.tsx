import type { Metadata, Viewport } from "next";
import { PRODUCT_NAME } from "@/lib/brand";
import "./globals.css";

// B9: the product's own name (lib/brand.ts) in the tab and on the home screen.
export const metadata: Metadata = {
  title: PRODUCT_NAME,
  description:
    "Automatic DMs when someone comments a keyword on your posts and reels, through the official Meta API.",
  manifest: "/manifest.webmanifest",
  appleWebApp: {
    capable: true,
    title: PRODUCT_NAME,
    statusBarStyle: "black-translucent",
  },
  icons: {
    icon: [
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: "/apple-touch-icon.png",
  },
};

export const viewport: Viewport = {
  themeColor: "#18181b",
  width: "device-width",
  initialScale: 1,
  // Installed on iOS the app owns the full screen, notch included; the safe
  // area insets below keep content clear of the system UI.
  viewportFit: "cover",
};

// No visitor statistics on any page: upstream's Vercel Web Analytics is left
// out on purpose (docs/stack.md, __tests__/no-visitor-statistics.test.ts).
export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="h-full dark">
      <body
        className="min-h-full bg-background text-foreground font-sans antialiased"
        // Clears the home indicator when installed; 0 everywhere else.
        style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      >
        {children}
      </body>
    </html>
  );
}
