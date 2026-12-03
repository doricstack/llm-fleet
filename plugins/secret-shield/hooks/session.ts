import { positiveInteger, validRevision, type Catalog } from "./logic.js";

type Disabled = { enabled: false };
type Enabled = {
  enabled: true;
  revision: string;
  refreshMs: number;
  retryMs: number;
  collectTimeoutMs: number;
  storePaths?: string[];
};
export type Settings = Enabled | Disabled;
type Reading =
  | { state: "disabled" }
  | { state: "unavailable" }
  | { state: "ready"; catalog: Catalog; storePaths: readonly string[] };

export function parseSettings(stdout: string): Settings | null {
  try {
    const data = JSON.parse(stdout);
    if (data?.enabled === false) return { enabled: false };
    if (data?.enabled !== true || !validRevision(data.revision) || !positiveInteger(data.refreshMs) || !positiveInteger(data.retryMs)
        || !positiveInteger(data.collectTimeoutMs) || !Array.isArray(data.storePaths)
        || !data.storePaths.every((path: unknown) => typeof path === "string")) return null;
    return {
      enabled: true, revision: data.revision, refreshMs: data.refreshMs, retryMs: data.retryMs,
      collectTimeoutMs: data.collectTimeoutMs, storePaths: data.storePaths,
    };
  } catch {
    return null;
  }
}

export class ShieldSession {
  private settings: Settings | null = null;
  private pending: Promise<Reading> | null = null;
  private catalog: Catalog | null = null;
  private ready = false;
  private lastTry = -Infinity;

  async check(now: number, force: boolean, settings: () => Promise<Settings | null>,
              collect: (timeout: number) => Promise<Catalog | null>): Promise<Reading> {
    if (this.pending) {
      const result = await this.pending;
      // A store read may have finished after the in-flight collection read it.
      if (force && result.state === "ready") return this.check(now, true, settings, collect);
      return result;
    }
    if (this.settings?.enabled === false) return { state: "disabled" };
    const interval = this.ready ? this.settings?.refreshMs : this.settings?.retryMs;
    if (interval !== undefined && now - this.lastTry < interval && !force) {
      return this.reading();
    }
    this.lastTry = now;
    this.pending = this.refresh(settings, collect);
    try {
      return await this.pending;
    } finally {
      this.pending = null;
    }
  }

  private reading(): Reading {
    if (this.settings?.enabled === false) return { state: "disabled" };
    if (!this.ready || this.catalog === null) return { state: "unavailable" };
    return { state: "ready", catalog: this.catalog, storePaths: this.settings?.storePaths ?? [] };
  }

  private async refresh(settings: () => Promise<Settings | null>,
                        collect: (timeout: number) => Promise<Catalog | null>): Promise<Reading> {
    this.ready = false;
    try {
      this.settings ??= await settings();
      if (this.settings?.enabled) {
        const fresh = await collect(this.settings.collectTimeoutMs);
        if (fresh !== null && fresh.revision === this.settings.revision) {
          const variants = new Set([...(this.catalog?.variants ?? []), ...fresh.variants]);
          const encodedVariants = new Set([...(this.catalog?.encodedVariants ?? []), ...fresh.encodedVariants]);
          this.catalog = { ...fresh, variants: [...variants], encodedVariants: [...encodedVariants] };
          this.ready = true;
        }
      }
    } catch {
      return { state: "unavailable" };
    }
    return this.reading();
  }
}
