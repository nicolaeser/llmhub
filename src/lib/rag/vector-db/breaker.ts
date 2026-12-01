export type BreakerOptions = { threshold: number; cooldownMs: number; now?: () => number };

export class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;
  private probing = false;
  private readonly now: () => number;

  constructor(private readonly options: BreakerOptions) {
    this.now = options.now ?? Date.now;
  }

  get open(): boolean {
    return this.failures >= this.options.threshold && (this.now() < this.openUntil || this.probing);
  }

  allow(): boolean {
    if (this.failures < this.options.threshold) return true;
    if (this.now() < this.openUntil || this.probing) return false;
    this.probing = true;
    return true;
  }

  success(): void {
    this.failures = 0;
    this.openUntil = 0;
    this.probing = false;
  }

  failure(fatal: boolean): void {
    this.failures = fatal ? Math.max(this.failures + 1, this.options.threshold) : this.failures + 1;
    this.probing = false;
    if (this.failures >= this.options.threshold) this.openUntil = this.now() + this.options.cooldownMs;
  }
}
