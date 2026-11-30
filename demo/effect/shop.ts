/**
 * The shop: products with limited stock, and orders which must never sell more than there is.
 *
 * Everything here is an Effect which needs `SurrealClient`, and fails with errors of its own
 * domain or with a `SurrealError`. Nothing here knows how the connection is made.
 */
import { SurrealClient, SurrealError } from "@surrealdb/effect";
import * as SurrealSchema from "@surrealdb/effect/schema";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { RecordId, Table } from "surrealdb";

const products = new Table("product");
const purchases = new Table("purchase");

export const Product = Schema.Struct({
    id: SurrealSchema.RecordIdOf("product"),
    name: Schema.String,
    stock: Schema.Number,
    price: Schema.Number,
});
export type Product = typeof Product.Type;

export const Purchase = Schema.Struct({
    id: SurrealSchema.RecordIdOf("purchase"),
    product: SurrealSchema.RecordIdOf("product"),
    quantity: Schema.Number,
    total: Schema.Number,
});
export type Purchase = typeof Purchase.Type;

export class UnknownProduct extends Data.TaggedError("UnknownProduct")<{
    readonly product: string;
}> {}

export class OutOfStock extends Data.TaggedError("OutOfStock")<{
    readonly product: string;
    readonly requested: number;
    readonly available: number;
}> {}

/** The schema of the shop. Stock can never go below zero, whatever the code above it does */
export const setup = SurrealClient.request((db) =>
    db.query(`
        DEFINE TABLE OVERWRITE product SCHEMAFULL;
        DEFINE FIELD OVERWRITE name ON product TYPE string;
        DEFINE FIELD OVERWRITE stock ON product TYPE int ASSERT $value >= 0;
        DEFINE FIELD OVERWRITE price ON product TYPE number;
        DEFINE TABLE OVERWRITE purchase SCHEMAFULL;
        DEFINE FIELD OVERWRITE product ON purchase TYPE record<product>;
        DEFINE FIELD OVERWRITE quantity ON purchase TYPE int;
        DEFINE FIELD OVERWRITE total ON purchase TYPE number;
    `),
);

/** Puts products on the shelves */
export const stock = (
    items: ReadonlyArray<{ key: string; name: string; stock: number; price: number }>,
) =>
    Effect.forEach(
        items,
        ({ key, ...item }) =>
            SurrealClient.request((db) => db.upsert(new RecordId("product", key)).content(item)),
        { discard: true },
    );

/** Every product, decoded: a record which does not match the schema fails the call */
export const listProducts = SurrealClient.request((db) => db.select(products), {
    schema: Schema.Array(Product),
});

/** Counts the attempts at placing orders, to show conflicts being retried */
export const attempts = { count: 0 };

/**
 * Places an order in one interactive transaction: read the stock, check it, take it, and record
 * the purchase. Two orders racing for the last items conflict, and the loser runs again in a new
 * transaction, where it sees the stock the winner left.
 */
export const placeOrder = (productKey: string, quantity: number) =>
    SurrealClient.withTransaction(
        Effect.gen(function* () {
            attempts.count++;
            const id = new RecordId("product", productKey);

            const product = yield* SurrealClient.request((tx) => tx.select(id), {
                schema: Schema.UndefinedOr(Product),
            });

            if (!product) {
                return yield* new UnknownProduct({ product: productKey });
            }

            if (product.stock < quantity) {
                return yield* new OutOfStock({
                    product: productKey,
                    requested: quantity,
                    available: product.stock,
                });
            }

            yield* SurrealClient.request((tx) =>
                tx.update(id).merge({ stock: product.stock - quantity }),
            );

            const [purchase] = yield* SurrealClient.request(
                (tx) =>
                    tx
                        .create(purchases)
                        .content({ product: id, quantity, total: product.price * quantity }),
                { schema: Schema.Array(Purchase) },
            );

            return purchase as Purchase;
        }),
    ).pipe(
        // Only what is safe to repeat: a conflict, or a request which never left the client
        Effect.retry({
            while: (error) => SurrealError.isSurrealError(error) && error.isRetryable,
            schedule: Schedule.exponential("5 millis").pipe(Schedule.jittered),
            times: 20,
        }),
        Effect.withSpan("shop.placeOrder", { attributes: { product: productKey, quantity } }),
    );

/**
 * Every purchase as it is made. A reconnect which registers the live query again is marked, so a
 * reader knows to fetch what it may have missed; a reader which falls 256 purchases behind fails
 * rather than silently skipping some.
 */
export const purchaseFeed = SurrealClient.live((db) => db.live(purchases), {
    schema: Purchase,
    buffer: { capacity: 256, onOverflow: "error" },
    resubscribe: "mark",
});
