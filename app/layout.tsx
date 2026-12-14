import type { Metadata } from "next";
import localFont from "next/font/local";
import { GeistSans } from "geist/font/sans";
import "./globals.css";

// Fonts are self-hosted from npm packages (both OFL-1.1) through next/font/local,
// so builds and the kiosk itself never depend on reaching Google Fonts.
const geistSans = GeistSans; // sets --font-geist-sans

const plexArabic = localFont({
  variable: "--font-plex-arabic",
  src: [
    {
      path: "../node_modules/@fontsource/ibm-plex-sans-arabic/files/ibm-plex-sans-arabic-arabic-400-normal.woff2",
      weight: "400",
      style: "normal",
    },
    {
      path: "../node_modules/@fontsource/ibm-plex-sans-arabic/files/ibm-plex-sans-arabic-arabic-600-normal.woff2",
      weight: "600",
      style: "normal",
    },
  ],
});

export const metadata: Metadata = {
  title: "Dunebridge Tech Summit 2027 · Concierge",
  description: "Voice concierge kiosk for the Dunebridge Tech Summit 2027.",
};

// The page shell is English and left-to-right. Arabic blocks set lang="ar" and
// dir="rtl" themselves; mixed messages will use dir="auto" (see CLAUDE.md).
export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      dir="ltr"
      className={`${geistSans.variable} ${plexArabic.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">{children}</body>
    </html>
  );
}
