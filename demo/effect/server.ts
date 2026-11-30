/**
 * An HTTP API over the shop, served by Bun. Each request runs as an Effect on a runtime which holds
 * the one SurrealDB connection, and every failure becomes a status code: a domain error, a
 * `SurrealError` by its reason, or a timeout.
 */
import type { SurrealClient, SurrealError } from "@surrealdb/effect";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as ManagedRuntime from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
    listProducts,
    type OutOfStock,
    type Purchase,
    placeOrder,
    purchaseFeed,
    type UnknownProduct,
} from "./shop";

type Runtime = ManagedRuntime.ManagedRuntime<SurrealClient.SurrealClient, unknown>;

const json = (status: number, body: unknown) =>
    new Response(
        JSON.stringify(body, (_, value) => (typeof value === "bigint" ? Number(value) : value)),
        {
            status,
            headers: { "content-type": "application/json" },
        },
    );

/** A record id, in a form a browser can read */
const plain = <T extends { id: { toString(): string } }>(record: T) => ({
    ...record,
    id: record.id.toString(),
});

/** A purchase, with its record ids in a form a browser can read */
const plainPurchase = (purchase: Purchase) => ({
    ...plain(purchase),
    product: purchase.product.toString(),
});

const OrderRequest = Schema.Struct({
    product: Schema.String,
    quantity: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
});
const decodeOrder = Schema.decodeUnknownEffect(OrderRequest);

/** Turns what went wrong into a response; a defect is a bug, and a 500 */
const failure = (
    error:
        | SurrealError.SurrealError
        | OutOfStock
        | UnknownProduct
        | Cause.TimeoutError
        | Schema.SchemaError,
): Response => {
    switch (error._tag) {
        case "OutOfStock":
            return json(409, { error: "out of stock", ...error });
        case "UnknownProduct":
            return json(404, { error: "unknown product", product: error.product });
        case "TimeoutError":
            return json(504, { error: "timed out" });
        case "SchemaError":
            return json(400, { error: "bad request", detail: error.message });
        case "SurrealError":
            switch (error.reason._tag) {
                case "ConnectionError":
                    // Repeating an order whose outcome is unknown could take the stock twice
                    return json(503, {
                        error: "database unavailable",
                        retry: error.reason.delivery === "never-sent",
                    });
                case "TimeoutError":
                    return json(504, { error: "database timed out" });
                default:
                    return json(500, { error: error.reason._tag, detail: error.message });
            }
    }
};

const respond = <E extends Parameters<typeof failure>[0]>(
    runtime: Runtime,
    program: Effect.Effect<Response, E, SurrealClient.SurrealClient>,
): Promise<Response> =>
    runtime.runPromise(
        program.pipe(
            // No request waits on the database for more than two seconds
            Effect.timeout("2 seconds"),
            Effect.catch((error) => Effect.succeed(failure(error))),
            Effect.catchDefect((defect) =>
                Effect.logError("Unexpected failure", defect).pipe(
                    Effect.as(json(500, { error: "internal error" })),
                ),
            ),
        ),
    );

/** Server-Sent Events of every purchase, and a `resync` event when some may have been missed */
const feed = async (runtime: Runtime, request: Request): Promise<Response> => {
    const context = await runtime.context();
    const encoder = new TextEncoder();

    const events = purchaseFeed.pipe(
        Stream.map((event) =>
            event.action === "RESUBSCRIBED"
                ? "event: resync\ndata: {}\n\n"
                : `event: purchase\ndata: ${JSON.stringify({ action: event.action, ...plainPurchase(event.value) })}\n\n`,
        ),
        // A comment first, so the client sees the response before the first purchase
        (purchases) => Stream.concat(Stream.make(": connected\n\n"), purchases),
        Stream.map((text) => encoder.encode(text)),
    );

    const body = Stream.toReadableStreamWith(events, context, { signal: request.signal });

    return new Response(body, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    });
};

/** Starts the API on a port of the system's choosing */
export const serve = (runtime: Runtime) =>
    Bun.serve({
        port: 0,
        idleTimeout: 0,
        routes: {
            "/products": {
                GET: () =>
                    respond(
                        runtime,
                        Effect.map(listProducts, (products) => json(200, products.map(plain))),
                    ),
            },
            "/orders": {
                POST: (request) =>
                    respond(
                        runtime,
                        Effect.gen(function* () {
                            const body = yield* Effect.promise(() => request.json());
                            const order = yield* decodeOrder(body);
                            const purchase = yield* placeOrder(order.product, order.quantity);
                            return json(201, plainPurchase(purchase));
                        }),
                    ),
            },
            "/orders/feed": {
                GET: (request) => feed(runtime, request),
            },
        },
    });
