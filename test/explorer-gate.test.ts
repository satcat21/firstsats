import { describe, expect, it } from "vitest";
import { createExplorerFetch, retryAfterMs } from "../src/explorer-gate.js";

const EXPLORER = "https://mempool.example/api";
const UTXO = `${EXPLORER}/address/tb1qexample/utxo`;

/** A clock that only moves when the gate sleeps, so tests take no real time. */
function fakeClock() {
    let t = 1_000_000;
    const slept: number[] = [];
    return {
        now: () => t,
        sleep: async (ms: number) => {
            slept.push(ms);
            t += ms;
        },
        slept,
    };
}

/** The opaque rejection a browser gives for a CORS-blocked 429. */
const blocked = () => new TypeError("Failed to fetch");

function scripted(...outcomes: Array<Response | Error>) {
    const calls: string[] = [];
    const fetch = (async (input: Parameters<typeof globalThis.fetch>[0]) => {
        calls.push(String(input));
        const next = outcomes.shift() ?? new Response("[]");
        if (next instanceof Error) throw next;
        return next;
    }) as typeof globalThis.fetch;
    return { fetch, calls };
}

describe("createExplorerFetch", () => {
    it("leaves other origins alone", async () => {
        const inner = scripted(blocked());
        const gated = createExplorerFetch(inner.fetch, [EXPLORER], fakeClock());
        await expect(gated("https://mutinynet.example/v1/info")).rejects.toThrow(
            "Failed to fetch"
        );
        expect(inner.calls).toHaveLength(1);
    });

    it("treats an opaque rejection as a hidden 429: pauses, then retries", async () => {
        const clock = fakeClock();
        const inner = scripted(blocked(), new Response("[]"));
        const gated = createExplorerFetch(inner.fetch, [EXPLORER], clock);

        const response = await gated(UTXO);

        expect(response.status).toBe(200);
        expect(inner.calls).toEqual([UTXO, UTXO]);
        expect(clock.slept).toEqual([10_000]);
    });

    it("gives up after the retry budget and surfaces the original error", async () => {
        const clock = fakeClock();
        const inner = scripted(blocked(), blocked(), blocked(), new Response("[]"));
        const gated = createExplorerFetch(inner.fetch, [EXPLORER], clock);

        await expect(gated(UTXO)).rejects.toThrow("Failed to fetch");
        expect(inner.calls).toHaveLength(3);
    });

    it("honours a readable Retry-After", async () => {
        const clock = fakeClock();
        const inner = scripted(
            new Response("", { status: 429, headers: { "Retry-After": "3" } }),
            new Response("[]")
        );
        const gated = createExplorerFetch(inner.fetch, [EXPLORER], clock);

        expect((await gated(UTXO)).status).toBe(200);
        expect(clock.slept).toEqual([3_000]);
    });

    it("returns the last 429 once retries run out, rather than inventing an error", async () => {
        const inner = scripted(
            ...Array.from({ length: 3 }, () => new Response("", { status: 429 }))
        );
        const gated = createExplorerFetch(inner.fetch, [EXPLORER], fakeClock());
        expect((await gated(UTXO)).status).toBe(429);
    });

    it("does not retry a write", async () => {
        const inner = scripted(blocked(), new Response("txid"));
        const gated = createExplorerFetch(inner.fetch, [EXPLORER], fakeClock());

        await expect(
            gated(`${EXPLORER}/tx`, { method: "POST", body: "00" })
        ).rejects.toThrow();
        expect(inner.calls).toHaveLength(1);
    });

    it("makes a write wait out a pause another request triggered", async () => {
        const clock = fakeClock();
        const inner = scripted(blocked(), blocked(), blocked(), new Response("txid"));
        const gated = createExplorerFetch(inner.fetch, [EXPLORER], clock);

        await gated(UTXO).catch(() => undefined);
        const before = clock.slept.length;
        await gated(`${EXPLORER}/tx`, { method: "POST", body: "00" });
        expect(clock.slept.length).toBe(before + 1);
    });

    it("never retries the caller's own abort or deadline", async () => {
        const controller = new AbortController();
        controller.abort();
        const abort = new DOMException("aborted", "AbortError");
        const clock = fakeClock();
        const inner = scripted(abort, new Response("[]"));
        const gated = createExplorerFetch(inner.fetch, [EXPLORER], clock);

        await expect(gated(UTXO, { signal: controller.signal })).rejects.toBe(abort);
        expect(inner.calls).toHaveLength(1);
        expect(clock.slept).toEqual([]);
    });

    it("caps requests in flight per origin", async () => {
        let active = 0;
        let peak = 0;
        const inner = (async () => {
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((r) => setTimeout(r, 1));
            active -= 1;
            return new Response("[]");
        }) as typeof globalThis.fetch;
        const gated = createExplorerFetch(inner, [EXPLORER], {
            ...fakeClock(),
            maxConcurrent: 4,
        });

        const responses = await Promise.all(
            Array.from({ length: 20 }, (_, i) =>
                gated(`${EXPLORER}/address/a${i}/utxo`)
            )
        );

        expect(responses.every((r) => r.ok)).toBe(true);
        expect(peak).toBe(4);
    });
});

describe("retryAfterMs", () => {
    it("reads seconds and HTTP dates, and ignores nonsense", () => {
        const now = Date.parse("2026-01-01T00:00:00Z");
        expect(retryAfterMs("10", now)).toBe(10_000);
        expect(retryAfterMs("Thu, 01 Jan 2026 00:00:05 GMT", now)).toBe(5_000);
        expect(retryAfterMs("-1", now)).toBeUndefined();
        expect(retryAfterMs("soon", now)).toBeUndefined();
        expect(retryAfterMs(null, now)).toBeUndefined();
    });
});
