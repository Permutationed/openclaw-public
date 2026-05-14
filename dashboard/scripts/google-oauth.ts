#!/usr/bin/env bun
/**
 * One-shot Google OAuth bootstrap for the dashboard's calendar slot fetcher.
 *
 * Uses Google's "OAuth 2.0 for installed apps" loopback redirect flow, so
 * it works without a registered domain or HTTPS callback. The user creates
 * a Desktop-app OAuth client at https://console.cloud.google.com/apis/credentials,
 * exports the client id + secret, and runs this script. We:
 *   1. Spin up a tiny local HTTP listener on 127.0.0.1.
 *   2. Open the consent screen in the user's default browser, scoped read-only
 *      to calendar.readonly, with `access_type=offline&prompt=consent` so we
 *      get a refresh_token back.
 *   3. Catch the redirect with the auth code.
 *   4. Exchange the code for a refresh token at oauth2.googleapis.com/token.
 *   5. Persist `{ refreshToken, clientId, clientSecret }` to
 *      `~/.openclaw/dashboard/email/google-calendar.json` (mode 0600).
 *
 * Usage:
 *   GOOGLE_OAUTH_CLIENT_ID=xxx.apps.googleusercontent.com \
 *   GOOGLE_OAUTH_CLIENT_SECRET=yyy \
 *   bun scripts/google-oauth.ts
 *
 * Or pass them as flags:
 *   bun scripts/google-oauth.ts --client-id=xxx --client-secret=yyy
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { AddressInfo } from "node:net";
import {
  CALENDAR_CREDS_PATH,
  persistCalendarCredentials,
} from "../src/lib/email/calendar";

// M16 fix: PKCE (RFC 7636) — generate a 64-char base64url verifier and its
// S256 challenge. Sending the challenge with the auth request and the
// verifier with the token exchange means an attacker who intercepts the
// authorization code (e.g. via a misconfigured loopback proxy or browser
// extension) cannot exchange it for tokens without also stealing the
// verifier from this process's memory.
function makePkcePair(): { verifier: string; challenge: string } {
  // 48 random bytes → 64 base64url chars (no padding). RFC 7636 §4.1 caps the
  // verifier at 128 chars and requires ≥43.
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

const SETUP_DOC =
  "https://console.cloud.google.com/apis/credentials";
const SCOPE = "https://www.googleapis.com/auth/calendar.readonly";

interface ParsedArgs {
  clientId: string;
  clientSecret: string;
}

function parseArgs(argv: string[]): ParsedArgs | null {
  const flags: Record<string, string> = {};
  for (const arg of argv) {
    const m = arg.match(/^--([^=]+)=(.*)$/);
    if (m) flags[m[1]] = m[2];
  }
  const clientId =
    flags["client-id"] ?? process.env.GOOGLE_OAUTH_CLIENT_ID ?? "";
  const clientSecret =
    flags["client-secret"] ?? process.env.GOOGLE_OAUTH_CLIENT_SECRET ?? "";
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

function printSetupHelp(): void {
  console.error("Missing GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET.");
  console.error("");
  console.error("Setup steps:");
  console.error(`  1. Open ${SETUP_DOC}`);
  console.error('  2. Enable the "Google Calendar API" for your project.');
  console.error('  3. Create credentials → "OAuth client ID" → "Desktop app".');
  console.error("  4. Copy the client id + client secret.");
  console.error("  5. Re-run with:");
  console.error("       GOOGLE_OAUTH_CLIENT_ID=… \\");
  console.error("       GOOGLE_OAUTH_CLIENT_SECRET=… \\");
  console.error("       bun scripts/google-oauth.ts");
}

/** Open `url` in the default browser; on macOS uses `open`, on Linux `xdg-open`. */
function openBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args =
    process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(cmd, args, { stdio: "ignore", detached: true });
  child.on("error", (err) => {
    console.warn(`[google-oauth] could not auto-open browser: ${err.message}`);
    console.warn(`[google-oauth] visit this URL manually:\n  ${url}`);
  });
  child.unref();
}

interface AwaitedCode {
  code: string;
  state: string;
}

/**
 * Listen on a free loopback port; resolve once Google redirects with `code`.
 * The browser sees a tiny success page so the user doesn't stare at a
 * raw JSON response.
 */
function waitForAuthCode(opts: {
  state: string;
  redirectPath: string;
}): Promise<{ port: number; result: Promise<AwaitedCode> }> {
  return new Promise((resolveOuter, rejectOuter) => {
    let resolveResult: (v: AwaitedCode) => void;
    let rejectResult: (e: Error) => void;
    const result = new Promise<AwaitedCode>((res, rej) => {
      resolveResult = res;
      rejectResult = rej;
    });

    const server = createServer((req, res) => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        if (url.pathname !== opts.redirectPath) {
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("not found");
          return;
        }
        const code = url.searchParams.get("code");
        const state = url.searchParams.get("state");
        const errParam = url.searchParams.get("error");
        if (errParam) {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end(`OAuth error: ${errParam}`);
          rejectResult(new Error(`OAuth provider returned error: ${errParam}`));
          server.close();
          return;
        }
        if (!code || !state) {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("missing code/state");
          rejectResult(new Error("redirect missing code/state"));
          server.close();
          return;
        }
        if (state !== opts.state) {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("state mismatch");
          rejectResult(new Error("state mismatch (possible CSRF)"));
          server.close();
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><meta charset="utf-8"><title>Google Calendar connected</title><body style="font:16px system-ui;padding:32px"><h2>Calendar connected.</h2><p>You can close this tab and return to the terminal.</p>`,
        );
        resolveResult({ code, state });
        // Close after the response flushes.
        setTimeout(() => server.close(), 50);
      } catch (err) {
        rejectResult(err as Error);
        server.close();
      }
    });
    server.on("error", (err) => {
      rejectOuter(err);
      rejectResult(err);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolveOuter({ port: addr.port, result });
    });
  });
}

async function exchangeCodeForTokens(opts: {
  code: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<{ refreshToken: string }> {
  const body = new URLSearchParams({
    code: opts.code,
    client_id: opts.clientId,
    client_secret: opts.clientSecret,
    redirect_uri: opts.redirectUri,
    grant_type: "authorization_code",
    // M16 fix: include the PKCE verifier so Google can hash + compare against
    // the challenge sent at authorization time.
    code_verifier: opts.codeVerifier,
  });
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (!res.ok) {
    throw new Error(`token exchange failed: HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    refresh_token?: string;
    access_token?: string;
  };
  if (!json.refresh_token) {
    throw new Error(
      "no refresh_token in response — try revoking the existing grant at https://myaccount.google.com/permissions and re-running",
    );
  }
  return { refreshToken: json.refresh_token };
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    printSetupHelp();
    return 1;
  }
  const { clientId, clientSecret } = args;

  const state = randomBytes(16).toString("hex");
  const redirectPath = "/oauth/callback";
  // M16 fix: PKCE verifier/challenge pair. Generated up-front so the same
  // verifier is reused across the auth-URL build and the token exchange.
  const { verifier: codeVerifier, challenge: codeChallenge } = makePkcePair();

  console.log("[google-oauth] starting loopback redirect listener…");
  const { port, result } = await waitForAuthCode({ state, redirectPath });
  const redirectUri = `http://127.0.0.1:${port}${redirectPath}`;

  const consentUrl = (() => {
    const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    u.searchParams.set("client_id", clientId);
    u.searchParams.set("redirect_uri", redirectUri);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("scope", SCOPE);
    u.searchParams.set("access_type", "offline");
    u.searchParams.set("prompt", "consent");
    u.searchParams.set("state", state);
    // M16 fix: PKCE — bind the auth code to this process's verifier so a
    // stolen code can't be redeemed elsewhere.
    u.searchParams.set("code_challenge", codeChallenge);
    u.searchParams.set("code_challenge_method", "S256");
    // M16 fix: drop include_granted_scopes — incremental consent silently
    // grants any scope previously authorized for this client across other
    // contexts ("scope drift"). We want exactly the scope we requested.
    return u.toString();
  })();

  console.log(`[google-oauth] opening consent URL in your browser…`);
  console.log(`[google-oauth] redirect_uri = ${redirectUri}`);
  openBrowser(consentUrl);

  const TIMEOUT_MS = 5 * 60 * 1000;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("timed out waiting for OAuth redirect (5 min)")),
      TIMEOUT_MS,
    );
  });

  let code: string;
  try {
    const r = await Promise.race([result, timeout]);
    code = r.code;
  } finally {
    if (timer) clearTimeout(timer);
  }

  console.log("[google-oauth] received auth code, exchanging for refresh token…");
  const { refreshToken } = await exchangeCodeForTokens({
    code,
    clientId,
    clientSecret,
    redirectUri,
    codeVerifier,
  });

  await persistCalendarCredentials({
    refreshToken,
    clientId,
    clientSecret,
  });

  console.log(`[google-oauth] credentials written to ${CALENDAR_CREDS_PATH}`);
  console.log("[google-oauth] Done. Calendar integration is ready.");
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(`[google-oauth] failed: ${(err as Error).message}`);
    process.exit(1);
  });
