import type { Metadata } from "next";
import { Inter_Tight, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { Sidebar } from "@/components/Sidebar";
import { TopBar } from "@/components/TopBar";
import { Ticker } from "@/components/shell/Ticker";
import { CommandPalette } from "@/components/command/CommandPalette";
import { ThemeProvider } from "@/lib/theme";

const interTight = Inter_Tight({
  variable: "--font-sans",
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800"],
  display: "swap",
});

const jetBrainsMono = JetBrains_Mono({
  variable: "--font-mono",
  subsets: ["latin"],
  weight: ["400", "500", "700"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "OpenClaw",
  description: "Local orchestrator dashboard",
};

// E2-9: each getItem is wrapped in its own try/catch so a single throwing
// localStorage access (e.g. Safari private mode quota) doesn't blow away the
// other two attributes. Each falls back to its safe default independently.
const NO_FOUC_SCRIPT = `(function(){var d=document.documentElement;function r(k,fb,fn){var v;try{v=localStorage.getItem(k);}catch(_){v=null;}try{fn(v,fb);}catch(_){fn(null,fb);}}r('openclaw-theme','b',function(v){d.setAttribute('data-theme',v==='c'?'c':'b');});r('openclaw-density','comfortable',function(v){d.setAttribute('data-density',v==='compact'?'compact':'comfortable');});r('openclaw-motion','system',function(v){d.setAttribute('data-motion',v==='reduced'?'reduced':'system');});})();`;


export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${interTight.variable} ${jetBrainsMono.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <head>
        {/* prevent flash of wrong theme */}
        <script dangerouslySetInnerHTML={{ __html: NO_FOUC_SCRIPT }} />
      </head>
      <body className="min-h-full">
        <ThemeProvider>
          <div className="flex min-h-screen w-full">
            <Sidebar />
            <main className="flex-1 flex flex-col min-w-0">
              <TopBar />
              {/* Global event ticker — fed by /api/events/stream (Phase 4.4) */}
              <Ticker />
              <div className="flex-1 min-w-0">{children}</div>
            </main>
          </div>
          <CommandPalette />
        </ThemeProvider>
      </body>
    </html>
  );
}
