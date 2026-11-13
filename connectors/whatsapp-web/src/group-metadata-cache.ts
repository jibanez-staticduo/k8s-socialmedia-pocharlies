/** Bounded metadata shared by permission checks and Baileys' encryption path. */
export class GroupMetadataCache<T> {
  private context: unknown;
  private entries = new Map<
    string,
    {
      value?: T;
      expires?: number;
      pending?: Promise<T>;
      error?: unknown;
      retryAt?: number;
    }
  >();
  private cooldownUntil = 0;
  private rateFailures = 0;
  private cooldownError: unknown;

  constructor(
    private readonly ttlMs = 30_000,
    private readonly now = Date.now,
    private readonly maxEntries = 1_000
  ) {}

  private scope(context: unknown): void {
    if (this.context === context) return;
    this.context = context;
    this.entries.clear();
    this.cooldownUntil = 0;
    this.rateFailures = 0;
  }

  invalidate(key: string): void {
    this.entries.delete(key);
  }

  set(key: string, value: T, context: unknown): void {
    this.scope(context);
    this.entries.set(key, { value, expires: this.now() + this.ttlMs });
    this.trim();
  }

  private trim(): void {
    while (this.entries.size > this.maxEntries)
      this.entries.delete(this.entries.keys().next().value!);
  }

  async get(key: string, context: unknown, load: () => Promise<T>, force = false): Promise<T> {
    this.scope(context);
    const previous = this.entries.get(key);
    if (!force && previous?.value !== undefined && previous.expires! > this.now())
      return previous.value;
    if (previous?.pending) return previous.pending;
    if (this.cooldownUntil > this.now()) throw this.cooldownError;
    if (previous?.retryAt && previous.retryAt > this.now()) throw previous.error;
    const entry: NonNullable<typeof previous> = {};
    this.entries.set(key, entry);
    this.trim();
    const current = () => this.context === context && this.entries.get(key) === entry;
    entry.pending = Promise.resolve()
      .then(load)
      .then(
        value => {
          // A role event or reconnect also invalidates callers awaiting the old read.
          if (!current()) throw new Error('Group metadata invalidated during lookup');
          entry.value = value;
          entry.expires = this.now() + this.ttlMs;
          if (this.cooldownUntil <= this.now()) this.rateFailures = 0;
          return value;
        },
        error => {
          if (current()) {
            entry.error = error;
            entry.retryAt = this.now() + 2_000;
          }
          if (this.context === context) {
            const candidate = error as {
              message?: string;
              output?: { statusCode?: number };
              data?: { statusCode?: number };
            };
            if (
              /rate[ -]?overlimit|rate.?limit|too many requests/i.test(
                candidate?.message || String(error)
              ) ||
              candidate?.output?.statusCode === 429 ||
              candidate?.data?.statusCode === 429
            ) {
              this.cooldownError = error;
              this.cooldownUntil =
                this.now() + Math.min(300_000, 30_000 * 2 ** Math.min(this.rateFailures++, 4));
            }
          }
          throw error;
        }
      )
      .finally(() => {
        entry.pending = undefined;
      });
    return entry.pending;
  }
}
