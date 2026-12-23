/**
 * Ported from the browser cases of 2.2.2's `unit/progress/import-export.test.ts`: in a browser,
 * which streams a request body only over HTTP/2 if at all, an upload whose progress is asked for
 * goes with `XMLHttpRequest`, which reports it, as 2.2.2's `uploadWithXhr` sends it, when `fetch`
 * is the runtime's own. A runtime with no `XMLHttpRequest` is stood for by a fake one.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { askEndpoint, type EndpointSite } from "../../../../sdk/src/internal/endpoints.ts";
import type { TransferProgress } from "../../../../sdk/src/transport/Transport.ts";

interface Sent {
    readonly method: string;
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly body: unknown;
}

const sent: Array<Sent> = [];
let aborted = 0;
/** Whether the fake answers at once, or never. */
let answers = true;
/** The status and status text the fake answers with. */
let answer = { status: 200, statusText: "OK" };

/** What the client reads of a browser's `ProgressEvent`, which this runtime lacks. */
interface ProgressFields {
    readonly lengthComputable: boolean;
    readonly loaded: number;
    readonly total: number;
}

/** Just what the client uses of a browser's `XMLHttpRequest`. */
class FakeXhr {
    method = "";
    url = "";
    readonly headers: Record<string, string> = {};
    responseType = "";
    status = 0;
    statusText = "";
    response: unknown = null;
    readonly upload: { onprogress: ((event: ProgressFields) => void) | null } = {
        onprogress: null,
    };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    open(method: string, url: string) {
        this.method = method;
        this.url = url;
    }
    setRequestHeader(name: string, value: string) {
        this.headers[name] = value;
    }
    getResponseHeader() {
        return null;
    }
    abort() {
        aborted += 1;
    }
    send(body: unknown) {
        sent.push({ method: this.method, url: this.url, headers: this.headers, body });
        if (!answers) return;
        const size = typeof body === "string" ? new TextEncoder().encode(body).byteLength : 0;
        queueMicrotask(() => {
            const progress = (loaded: number) =>
                this.upload.onprogress?.({ lengthComputable: true, loaded, total: size });
            progress(Math.floor(size / 2));
            progress(size);
            this.status = answer.status;
            this.statusText = answer.statusText;
            this.response = new ArrayBuffer(0);
            this.onload?.();
        });
    }
}

/** A fake that refuses every upload with 413 and its status text, as a server can. */
class RefusingXhr extends FakeXhr {
    override send(body: unknown) {
        sent.push({ method: this.method, url: this.url, headers: this.headers, body });
        queueMicrotask(() => {
            this.status = 413;
            this.statusText = "Payload Too Large";
            this.response = new ArrayBuffer(0);
            this.onload?.();
        });
    }
}

const original = Reflect.get(globalThis, "XMLHttpRequest");
afterEach(() => {
    Reflect.set(globalThis, "XMLHttpRequest", original);
    sent.length = 0;
    aborted = 0;
    answers = true;
    answer = { status: 200, statusText: "OK" };
});

const site = (ownFetch: boolean, fetched: Array<string>): EndpointSite => ({
    fetch: (input) => {
        fetched.push(input.href);
        return Promise.resolve(new Response(null, { status: 200 }));
    },
    url: "http://db.example.com/rpc",
    requestTimeout: undefined,
    session: () => ({}),
    closed: () => false,
    closing: Effect.never,
    ownFetch,
});

const sql = "OPTION IMPORT;\nCREATE a:1;";

describe("an upload with progress in a browser", () => {
    test("a refused upload keeps the status text XMLHttpRequest read", async () => {
        // In a browser, the page's own XMLHttpRequest asks the page's server, which refuses
        // `/import` with 404 Not Found. A runtime with none has the fake, which refuses with 413.
        const host = Reflect.get(Reflect.get(globalThis, "location") ?? {}, "host");
        const real = typeof original === "function" && typeof host === "string";
        if (!real) Reflect.set(globalThis, "XMLHttpRequest", RefusingXhr);
        const answer = await Effect.runPromise(
            askEndpoint(
                {
                    ...site(true, []),
                    ...(real ? { url: `http://${String(host)}/rpc`, fetch } : {}),
                },
                {
                    method: "POST",
                    path: "/import",
                    headers: { Accept: "application/cbor" },
                    body: sql,
                    recheck: () => undefined,
                    uploadProgress: () => undefined,
                },
            ),
        );
        expect({ status: answer.status, statusText: answer.statusText }).toEqual(
            real
                ? { status: 404, statusText: "Not Found" }
                : { status: 413, statusText: "Payload Too Large" },
        );
    });

    test("goes with XMLHttpRequest, which reports its progress against its size", async () => {
        Reflect.set(globalThis, "XMLHttpRequest", FakeXhr);
        const fetched: Array<string> = [];
        const events: Array<TransferProgress> = [];
        const answer = await Effect.runPromise(
            askEndpoint(site(true, fetched), {
                method: "POST",
                path: "/import",
                headers: { Accept: "application/cbor" },
                body: sql,
                recheck: () => undefined,
                uploadProgress: (progress) => events.push(progress),
            }),
        );
        expect(answer.status).toBe(200);
        expect(fetched).toEqual([]);
        expect(sent).toHaveLength(1);
        expect(sent[0]?.url).toBe("http://db.example.com/import");
        expect(sent[0]?.headers.Accept).toBe("application/cbor");
        expect(sent[0]?.body).toBe(sql);
        const size = new TextEncoder().encode(sql).byteLength;
        expect(events.at(-1)).toEqual({ loaded: size, total: size });
    });

    test("the answer keeps the status text XMLHttpRequest gives, and has none when it gives none (2.2.2 HttpConnectionError#statusText)", async () => {
        Reflect.set(globalThis, "XMLHttpRequest", FakeXhr);
        const upload = () =>
            Effect.runPromise(
                askEndpoint(site(true, []), {
                    method: "POST",
                    path: "/import",
                    headers: {},
                    body: sql,
                    recheck: () => undefined,
                    uploadProgress: () => undefined,
                }),
            );
        answer = { status: 413, statusText: "Payload Too Large" };
        const refused = await upload();
        expect([refused.status, refused.statusText]).toEqual([413, "Payload Too Large"]);
        answer = { status: 413, statusText: "" };
        expect("statusText" in (await upload())).toBe(false);
    });

    test("a header fetch would refuse is refused before XMLHttpRequest sends anything", async () => {
        Reflect.set(globalThis, "XMLHttpRequest", FakeXhr);
        const fetched: Array<string> = [];
        const failure = await Effect.runPromise(
            Effect.flip(
                askEndpoint(site(true, fetched), {
                    method: "POST",
                    path: "/import",
                    headers: { "x-bad": "a\r\nx-injected: 1" },
                    body: sql,
                    recheck: () => undefined,
                    uploadProgress: () => undefined,
                }),
            ),
        );
        expect(failure._tag === "SurrealEncodeError" && failure.path).toBe("headers.x-bad");
        expect(sent).toHaveLength(0);
        expect(fetched).toEqual([]);
    });

    test("an upload without progress is fetched as before", async () => {
        Reflect.set(globalThis, "XMLHttpRequest", FakeXhr);
        const fetched: Array<string> = [];
        await Effect.runPromise(
            askEndpoint(site(true, fetched), {
                method: "POST",
                path: "/import",
                body: sql,
                recheck: () => undefined,
            }),
        );
        expect(fetched).toEqual(["http://db.example.com/import"]);
        expect(sent).toEqual([]);
    });

    test("a fetch the caller gave is used, progress or not", async () => {
        Reflect.set(globalThis, "XMLHttpRequest", FakeXhr);
        const fetched: Array<string> = [];
        await Effect.runPromise(
            askEndpoint(site(false, fetched), {
                method: "POST",
                path: "/import",
                body: sql,
                recheck: () => undefined,
                uploadProgress: () => undefined,
            }),
        );
        expect(fetched).toEqual(["http://db.example.com/import"]);
        expect(sent).toEqual([]);
    });

    test("interrupting it aborts the XMLHttpRequest", async () => {
        Reflect.set(globalThis, "XMLHttpRequest", FakeXhr);
        answers = false;
        await Effect.runPromise(
            Effect.gen(function* () {
                const fiber = yield* Effect.forkChild(
                    askEndpoint(site(true, []), {
                        method: "POST",
                        path: "/import",
                        body: sql,
                        recheck: () => undefined,
                        uploadProgress: () => undefined,
                    }),
                );
                for (let turn = 0; turn < 16; turn++) yield* Effect.yieldNow;
                yield* Fiber.interrupt(fiber);
            }),
        );
        expect(sent).toHaveLength(1);
        expect(aborted).toBe(1);
    });
});
