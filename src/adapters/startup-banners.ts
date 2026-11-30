interface StartupBanners {
  readonly rows: readonly RegExp[];
  readonly unframedOutput?: true;
}

// A form owns an entire LF-delimited row, with optional terminal colour and CRLF.
// Variable fields below are model IDs, provider IDs and request metadata.
function banner(form: RegExp): RegExp {
  return new RegExp(String.raw`^(?:\x1b\[[0-9;]*m)*(?:${form.source})(?:\x1b\[[0-9;]*m)*\r?$`);
}

// Only recorded textual forms enter this table. In particular, Qwen's JSON errors
// belong to its adapter decoder. A missing key has no stream banner verdict.
export const STARTUP_BANNERS: ReadonlyMap<string, StartupBanners> = new Map<string, StartupBanners>([
  ["codex", {
    rows: [
      // tests/fixtures/probe-failures/2026-11-08/unknown-model.stderr and signed-out-empty-home.stderr.
      banner(/(?:ERROR: |■ )The '[A-Za-z0-9._:/-]+' model is not supported when using Codex with a ChatGPT account\./),
      banner(/(?:ERROR: |■ )unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https?:\/\/[^ ,\r\n\u2028\u2029]+, cf-ray: [\w-]+, request id: [\w-]+/),
    ],
  }],
  ["claude-code", {
    rows: [banner(/Not logged in\. Please run \/login to authenticate\./)],
    unframedOutput: true,
  }],
  ["omp", {
    // OBS-1025 records this line from omp's print form.
    rows: [banner(/No API key found for [\w-]+\. Use \/login, set an API key environment variable, or create ~\/\.omp\/agent\/agent\.db/)],
    unframedOutput: true,
  }],
]);

const fixtureBanners = new WeakMap<object, StartupBanners>();

/** Fixture forms belong to one adapter instance, even when other adapters share its ID. */
export function setStartupBannersForTests(adapter: object, rows: readonly RegExp[]): void {
  fixtureBanners.set(adapter, { rows });
}

export function startupBannersFor(adapter: { readonly id: string }): StartupBanners | undefined {
  return fixtureBanners.get(adapter) ?? STARTUP_BANNERS.get(adapter.id);
}

export function matchStartupBanner(rows: readonly RegExp[] | undefined, row: string): RegExpExecArray | undefined {
  for (const form of rows ?? []) {
    const match = form.exec(row);
    if (match) return match;
  }
  return undefined;
}
