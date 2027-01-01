/**
 * A polite queue in front of the block explorer.
 *
 * The public Esplora deployments rate-limit per IP: past roughly sixty requests
 * in a burst they answer `429 Too Many Requests` with a `Retry-After`. A wallet
 * asks about every boarding address it has ever handed out, and HD rotation
 * keeps adding to that list, so opening a couple of wallets at once is enough
 * to trip the limit.
 *
 * In a browser the refusal cannot even be read. The explorers send their CORS
 * headers on successful responses only, so the browser blocks the `429`, the
 * page never sees its status or its `Retry-After`, and `fetch` rejects with the
 * same opaque `TypeError` it uses for a dropped connection. The SDK reports
 * that as "Network request failed", and the reader is told the network is
 * broken when it is only busy.
 *
 * So this does two things for requests to the explorer, and nothing to any
 * other request:
 *
 * - It caps how many are in flight per origin, so a page full of addresses
 *   queues instead of bursting.
 * - It treats a refusal as a reason to wait, not to fail. A readable `429`
 *   pauses the origin for its `Retry-After`. A rejection that could be a
 *   hidden `429` pauses it for the explorer's usual window. Either way, reads
 *   are retried a bounded number of times before the error is let through.
 *
 * The SDK offers no way to hand its `EsploraProvider` a different `fetch`, so
 * the browser installs this over `globalThis.fetch` with {@link installExplorerGate}.
 * It intercepts nothing but the origins it is given.
 */

export interface ExplorerGateOptions {
    /** Requests in flight at once, per origin. */
    readonly maxConcurrent?: number;
    /**
     * How long to pause an origin after a refusal that came without a
     * readable `Retry-After`: a hidden `429`, most likely. The mempool.space
     * deployments ask for ten seconds.
     */
    readonly cooldownMs?: number;
    /** Ceiling on any single pause, whatever `Retry-After` asks for. */
    readonly maxCooldownMs?: number;
    /**
     * Extra attempts for a read, after the first.
     *
     * Kept small on purpose. The SDK aborts its reads after thirty seconds,
     * and that clock runs while a request waits here, so two ten-second
     * pauses is about as much patience as a read has.
     */
    readonly maxRetries?: number;
    /** Test hooks. */
    readonly now?: () => number;
    readonly sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
}

const DEFAULTS = {
    maxConcurrent: 4,
    cooldownMs: 10_000,
    maxCooldownMs: 60_000,
    maxRetries: 2,
} as const;

interface OriginState {
    blockedUntil: number;
    active: number;
    queue: Array<() => void>;
}

type Fetch = typeof globalThis.fetch;
/** `RequestInfo | URL`, spelled so it needs no DOM type library. */
type FetchInput = Parameters<Fetch>[0];

/**
 * Wrap `inner` so requests to `origins` are queued, paced and retried.
 *
 * Requests to any other origin go straight to `inner`, untouched.
 */
export function createExplorerFetch(
    inner: Fetch,
    origins: Iterable<string>,
    options: ExplorerGateOptions = {}
): Fetch {
    const maxConcurrent = options.maxConcurrent ?? DEFAULTS.maxConcurrent;
    const cooldownMs = options.cooldownMs ?? DEFAULTS.cooldownMs;
    const maxCooldownMs = options.maxCooldownMs ?? DEFAULTS.maxCooldownMs;
    const maxRetries = options.maxRetries ?? DEFAULTS.maxRetries;
    const now = options.now ?? Date.now;
    const sleep = options.sleep ?? abortableSleep;

    const gated = new Set<string>();
    for (const origin of origins) {
        const parsed = originOf(origin);
        if (parsed) gated.add(parsed);
    }
    const states = new Map<string, OriginState>();

    const stateFor = (origin: string): OriginState => {
        let state = states.get(origin);
        if (!state) {
            state = { blockedUntil: 0, active: 0, queue: [] };
            states.set(origin, state);
        }
        return state;
    };

    const acquire = (state: OriginState): Promise<void> => {
        if (state.active < maxConcurrent) {
            state.active += 1;
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            state.queue.push(() => {
                state.active += 1;
                resolve();
            });
        });
    };

    const release = (state: OriginState): void => {
        state.active -= 1;
        state.queue.shift()?.();
    };

    /** Monotonic: a shorter pause never cuts short one already running. */
    const pause = (state: OriginState, ms: number): void => {
        const bounded = Math.min(Math.max(0, ms), maxCooldownMs);
        state.blockedUntil = Math.max(state.blockedUntil, now() + bounded);
    };

    return async function explorerFetch(input, init) {
        const origin = originOf(urlOf(input));
        if (!origin || !gated.has(origin)) return inner(input, init);

        const state = stateFor(origin);
        const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
        /*
         * Only reads are retried. A broadcast that "failed" may have reached
         * the explorer before the reply was lost, and sending it again is a
         * decision for the caller, not for a queue. Writes still wait their
         * turn and respect a pause; they just get one attempt.
         */
        const retries = isRead(input, init) ? maxRetries : 0;

        for (let attempt = 0; ; attempt += 1) {
            await acquire(state);
            let response: Response;
            try {
                for (;;) {
                    const wait = state.blockedUntil - now();
                    if (wait <= 0) break;
                    await sleep(wait, signal);
                }
                response = await inner(input, init);
            } catch (error) {
                /*
                 * Recorded before the slot is released, so the next request in
                 * the queue sees the pause instead of walking into the same
                 * refusal.
                 */
                if (!isAbort(error, signal)) pause(state, cooldownMs);
                release(state);
                if (isAbort(error, signal) || attempt >= retries) throw error;
                continue;
            }

            if (response.status === 429) {
                pause(
                    state,
                    retryAfterMs(response.headers.get("retry-after"), now()) ??
                        cooldownMs
                );
                release(state);
                if (attempt >= retries) return response;
                // The body is not ours to keep; let the connection go.
                await response.body?.cancel().catch(() => undefined);
                continue;
            }

            release(state);
            return response;
        }
    };
}

/**
 * Put the gate in front of `globalThis.fetch`, for these explorer URLs only.
 *
 * Idempotent per page: a second call replaces nothing and returns `false`.
 */
export function installExplorerGate(
    explorerUrls: Iterable<string>,
    options?: ExplorerGateOptions
): boolean {
    const marker = Symbol.for("firstsats.explorerGate");
    const host = globalThis as typeof globalThis & { [key: symbol]: unknown };
    if (host[marker]) return false;
    const inner = globalThis.fetch.bind(globalThis);
    globalThis.fetch = createExplorerFetch(inner, explorerUrls, options);
    host[marker] = true;
    return true;
}

function urlOf(input: FetchInput): string {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.href;
    return input.url;
}

function originOf(url: string): string | null {
    try {
        return new URL(url).origin;
    } catch {
        return null;
    }
}

function isRead(input: FetchInput, init?: RequestInit): boolean {
    const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    return method === "GET" || method === "HEAD";
}

/** A caller's own abort, or its deadline: never a reason to pause or retry. */
function isAbort(error: unknown, signal: AbortSignal | null | undefined): boolean {
    if (signal?.aborted) return true;
    const name = (error as { name?: unknown } | null)?.name;
    return name === "AbortError" || name === "TimeoutError";
}

/** `Retry-After` as milliseconds from now: seconds, or an HTTP date. */
export function retryAfterMs(header: string | null, now: number): number | undefined {
    if (header === null) return undefined;
    const trimmed = header.trim();
    if (trimmed === "") return undefined;
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds)) return seconds < 0 ? undefined : seconds * 1000;
    const at = Date.parse(trimmed);
    return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function abortableSleep(ms: number, signal?: AbortSignal | null): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason);
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal?.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}
