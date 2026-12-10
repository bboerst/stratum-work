import type { Metadata } from "next";
import "./globals.css";
import { ThemeProvider } from "@/components/theme-provider";
import { DataStreamProvider } from "@/lib/DataStreamContext";
import { BlocksProvider } from "@/lib/BlocksContext";
import { VisualizationProvider } from "@/components/VisualizationContext";
import { TimingDisplayProvider } from "@/components/TimingDisplayContext";
import { HistoricalDataProvider } from "@/lib/HistoricalDataContext";
import { SelectedTemplateProvider } from "@/lib/SelectedTemplateContext";
import { PoolFilterProvider } from "@/components/PoolFilterContext";
import SiteBar from "@/components/SiteBar";
import { redesignEnabled } from "@/lib/redesign";

// Prerendered pages (home, /timing, /sankey, /infra, /v/…) are shells: the data arrives over the stream and the API.
// A short revalidate makes Next send `s-maxage=60, stale-while-revalidate=…` (see expireTime in next.config.mjs)
// instead of its year-long default, so a shared cache in front of the app may hold a shell for a minute, and a new
// deploy's shell replaces it within a minute or so. Request-dependent pages (force-dynamic) stay uncached. A server
// doesn't serve the build's prerendered shells (cache-handler.mjs): they were rendered with ENABLE_REDESIGN off.
export const revalidate = 60;

export const metadata: Metadata = {
  title: "Stratum Work",
  description:
    "The block templates Bitcoin mining pools send their miners, recorded live: what each pool builds on, what it " +
    "pays, which transaction it puts first, and who builds the templates.",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  // The redesign (#437), off by default: with it off, the page is exactly today's (lib/redesign.ts)
  const redesign = redesignEnabled();
  return (
    <html lang="en" suppressHydrationWarning {...(redesign ? { "data-redesign": "" } : {})}>
      <head>
        {/* For clients that don't run JavaScript (AI agents, scripts): where the data and its rules are described. */}
        <link rel="alternate" type="text/plain" href="/llms.txt" title="stratum.work for AI agents and scripts" />
      </head>
      <body>
        {/* The pages render in the browser, so without JavaScript this is all there is to read (app/llms.txt). */}
        <noscript>
          <p style={{ padding: "1rem", maxWidth: "48rem" }}>
            stratum.work records the block templates Bitcoin mining pools send their miners. These pages need
            JavaScript. The same data is a read-only JSON API: <a href="/llms.txt">/llms.txt</a> describes it, for
            AI agents and scripts too.
          </p>
        </noscript>
        <ThemeProvider attribute="class" defaultTheme="dark" storageKey="theme-default-dark">
          <DataStreamProvider>
            <PoolFilterProvider>
            <BlocksProvider>
              <HistoricalDataProvider>
                <SelectedTemplateProvider>
                    <VisualizationProvider>
                    <TimingDisplayProvider>
                      <SiteBar redesign={redesign}>
                        {children}
                      </SiteBar>
                    </TimingDisplayProvider>
                    </VisualizationProvider>
                </SelectedTemplateProvider>
              </HistoricalDataProvider>
            </BlocksProvider>
            </PoolFilterProvider>
          </DataStreamProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}