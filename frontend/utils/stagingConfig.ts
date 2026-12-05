const FORBIDDEN_PROD_HOSTS = [
  "pos-v-30-production.up.railway.app",
  "online-qr-production.up.railway.app",
  "kiosk-app-production-a0fa7bd1.up.railway.app",
  "yeahpay-demo-production.up.railway.app",
];

function parseAllowedHosts(raw?: string): Set<string> {
  if (!raw || typeof raw !== "string") return new Set();
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

export function assertStagingFrontendEnv(): string {
  const appEnv = String(process.env.EXPO_PUBLIC_APP_ENV || "").trim().toLowerCase();
  return appEnv || "production";
}

export function assertAllowedStagingUrl(url: string, label: string): string {
  const env = assertStagingFrontendEnv();
  const trimmed = String(url || "").trim();
  if (!trimmed) {
    throw new Error(`FATAL [StagingGuard]: ${label} is required.`);
  }
  if (env !== "staging") {
    return trimmed.replace(/\/+$/, "");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`FATAL [StagingGuard]: ${label} is not a valid URL ("${trimmed}").`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `FATAL [StagingGuard]: ${label} must use http or https protocol (received: "${parsed.protocol}").`
    );
  }

  const allowedHosts = parseAllowedHosts(process.env.EXPO_PUBLIC_ALLOWED_API_HOSTS);
  if (allowedHosts.size === 0) {
    throw new Error(
      `FATAL [StagingGuard]: EXPO_PUBLIC_ALLOWED_API_HOSTS must be a non-empty allowlist in staging.`
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts.has(host)) {
    throw new Error(
      `FATAL [StagingGuard]: ${label} host "${host}" is not in EXPO_PUBLIC_ALLOWED_API_HOSTS.`
    );
  }

  if (FORBIDDEN_PROD_HOSTS.includes(host) && !allowedHosts.has(host)) {
    throw new Error(
      `FATAL [StagingGuard]: ${label} cannot target production host "${host}".`
    );
  }

  return trimmed.replace(/\/+$/, "");
}

// Callers pass static process.env.EXPO_PUBLIC_* dot-notation value so Expo Metro inlines it.
export function resolveStagingApiUrl(
  explicitValue: string | undefined,
  label: string,
  devLocalUrl?: string
): string {
  assertStagingFrontendEnv();
  const explicit = String(explicitValue || "").trim();
  if (explicit) {
    return assertAllowedStagingUrl(explicit, label);
  }

  const isDev = typeof __DEV__ !== "undefined" && __DEV__;
  if (isDev && devLocalUrl) {
    return assertAllowedStagingUrl(devLocalUrl, `${label} (dev local)`);
  }

  throw new Error(
    `FATAL [StagingGuard]: ${label} must be explicitly configured in staging (no production fallback).`
  );
}

export function isFrontendPrinterSinkMode(): boolean {
  const env = assertStagingFrontendEnv();
  const mode = String(process.env.EXPO_PUBLIC_PRINTER_MODE || (env === "staging" ? "sink" : "live")).trim().toLowerCase();
  return mode === "sink";
}

export function getStagingHostedPaymentUrl(): string {
  const env = assertStagingFrontendEnv();
  const url = String(process.env.EXPO_PUBLIC_YEAHPAY_HOSTED_URL || "").trim();
  if (env !== "staging") {
    return url || "https://yeahpay-demo-production.up.railway.app";
  }
  if (!url) {
    throw new Error(
      "FATAL [StagingGuard]: EXPO_PUBLIC_YEAHPAY_HOSTED_URL is not configured in staging."
    );
  }
  return assertAllowedStagingUrl(url, "EXPO_PUBLIC_YEAHPAY_HOSTED_URL");
}
