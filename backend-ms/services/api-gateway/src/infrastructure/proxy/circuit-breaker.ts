export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

export interface CircuitBreakerStatusSnapshot {
  status: CircuitState;
  failures: number;
  lastFailureTime: number;
  threshold: number;
  cooldownMs: number;
  halfOpenInFlight: number;
}

export interface CircuitBreakerOpenError extends Error {
  isCircuitBreakerOpen: boolean;
  retryAfterSeconds: number;
}

export class CircuitBreakerRegistry<K extends string = string> {
  private readonly states = new Map<K, CircuitBreakerStatusSnapshot>();

  constructor(
    keys: K[],
    private readonly options: { threshold?: number; cooldownMs?: number; maxHalfOpenInFlight?: number } = {}
  ) {
    const threshold = this.options.threshold ?? parseInt(process.env.CIRCUIT_BREAKER_THRESHOLD || '5', 10);
    const cooldownMs = this.options.cooldownMs ?? parseInt(process.env.CIRCUIT_BREAKER_COOLDOWN_MS || '10000', 10);
    for (const k of keys) {
      this.states.set(k, {
        status: 'CLOSED',
        failures: 0,
        lastFailureTime: 0,
        threshold,
        cooldownMs,
        halfOpenInFlight: 0
      });
    }
  }

  public getStatus(key: K): CircuitBreakerStatusSnapshot | undefined {
    return this.states.get(key);
  }

  /**
   * Acquires permission to send a request to `key`.
   * Returns whether this request is a single-flight HALF_OPEN probe so callers can track release on failure.
   */
  public beforeRequest(key: K): { isHalfOpenProbe: boolean } {
    const cb = this.states.get(key);
    if (!cb) return { isHalfOpenProbe: false };

    const maxHalfOpen = this.options.maxHalfOpenInFlight ?? 1;

    if (cb.status === 'OPEN') {
      const elapsed = Date.now() - cb.lastFailureTime;
      if (elapsed > cb.cooldownMs) {
        cb.status = 'HALF_OPEN';
        cb.halfOpenInFlight = 1;
        return { isHalfOpenProbe: true };
      }
      const err = new Error(
        `Circuit breaker is OPEN for service '${key}'. Downstream service is currently degraded.`
      ) as CircuitBreakerOpenError;
      err.isCircuitBreakerOpen = true;
      err.retryAfterSeconds = Math.max(1, Math.ceil((cb.cooldownMs - elapsed) / 1000));
      throw err;
    }

    if (cb.status === 'HALF_OPEN') {
      if (cb.halfOpenInFlight >= maxHalfOpen) {
        const err = new Error(
          `Circuit breaker is HALF_OPEN for service '${key}'; probe already in flight.`
        ) as CircuitBreakerOpenError;
        err.isCircuitBreakerOpen = true;
        err.retryAfterSeconds = 1;
        throw err;
      }
      cb.halfOpenInFlight++;
      return { isHalfOpenProbe: true };
    }

    return { isHalfOpenProbe: false };
  }

  public recordSuccess(key: K): void {
    const cb = this.states.get(key);
    if (!cb) return;
    cb.status = 'CLOSED';
    cb.failures = 0;
    cb.halfOpenInFlight = 0;
  }

  public recordFailure(key: K, isHalfOpenProbe: boolean = false): void {
    const cb = this.states.get(key);
    if (!cb) return;
    if (isHalfOpenProbe) {
      cb.halfOpenInFlight = Math.max(0, cb.halfOpenInFlight - 1);
    }
    cb.failures++;
    if (cb.failures >= cb.threshold || cb.status === 'HALF_OPEN') {
      cb.status = 'OPEN';
      cb.lastFailureTime = Date.now();
      cb.halfOpenInFlight = 0;
    }
  }
}
