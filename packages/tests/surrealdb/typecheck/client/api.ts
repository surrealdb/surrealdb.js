/**
 * The custom API endpoints (`api`), as types: the paths, methods and bodies a definition allows
 * compile and the others do not; each call's answer, error union and requirements are compared
 * with equality (decision 32); a decoder is never dropped (decision 36), and its output must be
 * the type the definition names; without one, a body is `unknown` (decision 10).
 */

import type {
    ApiEndpointFailure,
    ApiFailure,
    ApiResponse,
    Capability,
    Connection,
    DefaultPaths,
    PathDef,
    SurrealApi,
    SurrealDecodeError,
    SurrealUnsuccessfulApiError,
    Transaction,
    TransactionHandle,
} from "@surrealdb/effect";
import { type Effect, Schema, type Types } from "effect";

declare const db: Connection;
declare const tx: TransactionHandle<"region">;

type User = { readonly name: string };
const User = Schema.Struct({ name: Schema.String });

type Paths = {
    "/users": { get: [undefined, ReadonlyArray<User>]; post: [User, User] };
    "/health": { get: [] };
    [K: `/users/${number}`]: { get: [undefined, User]; delete: [undefined, undefined] };
};

const api = db.api<Paths>();

/** Keep the method and its path together, even when another path admits GET. */
const writes = db.api<{
    "/delete": { delete: [] };
    "/patch": { patch: [User, User] };
    "/trace": { trace: [] };
}>();
export const methodsByPath = [
    writes.delete("/delete"),
    writes.patch("/patch", { body: { name: "Ada" } }),
    writes.trace("/trace"),
];
declare const needsService: Schema.ConstraintDecoder<unknown, { readonly service: true }>;
const loose = db.api();

const calls = {
    get: api.get("/users"),
    getDecoded: api.get("/users", { decoder: Schema.Array(User) }),
    getValue: api.get("/users", { value: true }),
    getDecodedValue: api.get("/users", { decoder: Schema.Array(User), value: true }),
    post: api.post("/users", { body: { name: "Ada" } }),
    checked: api.post("/users", { body: { name: "Ada" }, request: User }),
    template: api.get("/users/1"),
    remove: api.delete("/users/2"),
    health: api.get("/health", { headers: { a: "b" }, query: { c: "d" } }),
    invoke: loose.invoke("/anything", { method: "head", body: new Uint8Array() }),
    invokeDecoded: loose.invoke("/anything", { decoder: User }),
    any: loose.post("/anything", { body: 1 }),
    inTransaction: tx.api().get("/x"),
    header: api.header("x", "y").header("x", null),
};

type Channels<T> = T extends Effect.Effect<infer A, infer E, infer R> ? [A, E, R] : never;
type Plain = [ApiResponse<unknown>, ApiFailure, never];
type Valued<A> = [A, ApiFailure | SurrealUnsuccessfulApiError, never];

export const answers: {
    readonly get: Types.Equals<Channels<typeof calls.get>, Plain>;
    readonly getDecoded: Types.Equals<
        Channels<typeof calls.getDecoded>,
        [ApiResponse<ReadonlyArray<User>>, ApiFailure | SurrealDecodeError, never]
    >;
    readonly getValue: Types.Equals<Channels<typeof calls.getValue>, Valued<unknown>>;
    readonly getDecodedValue: Types.Equals<
        Channels<typeof calls.getDecodedValue>,
        [ReadonlyArray<User>, ApiFailure | SurrealUnsuccessfulApiError | SurrealDecodeError, never]
    >;
    readonly post: Types.Equals<Channels<typeof calls.post>, Plain>;
    readonly checked: Types.Equals<Channels<typeof calls.checked>, Plain>;
    readonly template: Types.Equals<Channels<typeof calls.template>, Plain>;
    readonly remove: Types.Equals<Channels<typeof calls.remove>, Plain>;
    readonly health: Types.Equals<Channels<typeof calls.health>, Plain>;
    readonly invoke: Types.Equals<Channels<typeof calls.invoke>, Plain>;
    readonly invokeDecoded: Types.Equals<
        Channels<typeof calls.invokeDecoded>,
        [ApiResponse<User>, ApiFailure | SurrealDecodeError, never]
    >;
    readonly any: Types.Equals<Channels<typeof calls.any>, Plain>;
    readonly inTransaction: Types.Equals<
        Channels<typeof calls.inTransaction>,
        [ApiResponse<unknown>, ApiFailure, Transaction<"region">]
    >;
    readonly header: Types.Equals<typeof calls.header, SurrealApi<Paths>>;
    readonly defaults: Types.Equals<typeof loose, SurrealApi<DefaultPaths>>;
    /** Any path, each with any method of a `PathDef`: 2.2.2's `DefaultPaths`. */
    readonly defaultPaths: Types.Equals<DefaultPaths, { [path: string]: PathDef }>;
    readonly pathDef: Types.Equals<
        PathDef,
        Partial<
            Record<
                "get" | "post" | "put" | "delete" | "patch" | "trace",
                readonly [unknown, unknown] | readonly []
            >
        >
    >;
} = {
    get: true,
    getDecoded: true,
    getValue: true,
    getDecodedValue: true,
    post: true,
    checked: true,
    template: true,
    remove: true,
    health: true,
    invoke: true,
    invokeDecoded: true,
    any: true,
    inTransaction: true,
    header: true,
    defaults: true,
    defaultPaths: true,
    pathDef: true,
};

// ---- What a definition does not allow does not compile.

// @ts-expect-error a path the definition does not name
api.get("/projects");
// @ts-expect-error a method the path does not allow
api.post("/health");
// @ts-expect-error a method no path allows
api.put("/users");
// @ts-expect-error a body of the wrong type for the path's method
api.post("/users", { body: { name: 1 } });
// @ts-expect-error `get` takes no body
api.get("/users", { body: 1 });
// @ts-expect-error a decoder whose output is not the response the definition names
api.get("/users", { decoder: Schema.Number });
// @ts-expect-error `get` has no body, so no decoder of one
api.get("/users", { request: User });
// @ts-expect-error a request decoder that needs a service the call would not declare
api.post("/users", { body: { name: "Ada" }, request: needsService });
// @ts-expect-error a misspelt option
api.get("/users", { header: { a: "b" } });
// @ts-expect-error a header is text
api.get("/users", { headers: { a: 1 } });
// @ts-expect-error a template path whose parameter is not a number
api.get("/users/ada");
// @ts-expect-error the response's body is `unknown` without a decoder, not the definition's type
const unchecked: Effect.Effect<ReadonlyArray<User>, unknown> = api.get("/users", { value: true });
void unchecked;
declare const valueFlag: boolean;
// @ts-expect-error `value` is `true` or absent: a `boolean` would hide its answer and its error
api.get("/users", { value: valueFlag });

// A decoder is never dropped: options held in a variable still select the decoder's form.
const held = { decoder: User };
const heldCall = loose.invoke("/x", held);
export const heldDecoder: Types.Equals<
    Channels<typeof heldCall>,
    [ApiResponse<User>, ApiFailure | SurrealDecodeError, never]
> = true;

// Only a successful response's body has the decoder's type: another's is not decoded.
declare const decoded: ApiResponse<User>;
if (decoded.ok) {
    const name: string | undefined = decoded.body?.name;
    void name;
} else {
    // @ts-expect-error the body of a response outside 200 to 299 is `unknown`, not the decoder's type
    const name: string | undefined = decoded.body?.name;
    void name;
}

// ---- Through the `/api` endpoint: a session's form, which needs `Capability.Endpoints`.

const endpointCall = db.api({ endpoint: true }).get("/x");
export const endpointChannels: Types.Equals<
    Channels<typeof endpointCall>,
    [ApiResponse<unknown>, ApiEndpointFailure, Capability.Endpoints]
> = true;
const endpointValue = db.api<Paths>({ endpoint: true }).get("/users", { value: true });
export const endpointValueChannels: Types.Equals<
    Channels<typeof endpointValue>,
    [unknown, ApiEndpointFailure | SurrealUnsuccessfulApiError, Capability.Endpoints]
> = true;
declare const flag: boolean;
// @ts-expect-error an `endpoint` only known to be a boolean: which form the call takes is not in its type
db.api({ endpoint: flag });
// @ts-expect-error a transaction's calls run inside it, by `api::invoke`: it has no endpoint form
tx.api({ endpoint: true });

// `header` keeps the form: a value through the endpoint gives one through the endpoint.
const endpointHeader = db.api({ endpoint: true }).header("x", "y").get("/x");
export const endpointHeaderChannels: Types.Equals<
    Channels<typeof endpointHeader>,
    [ApiResponse<unknown>, ApiEndpointFailure, Capability.Endpoints]
> = true;

// A program whose layer grants no endpoint, as an embedded engine's does not, cannot run one.
declare const runWithoutEndpoints: (program: Effect.Effect<unknown, unknown, never>) => void;
runWithoutEndpoints(db.api().get("/x"));
// @ts-expect-error `Capability.Endpoints` is still required: nothing provided it
runWithoutEndpoints(db.api({ endpoint: true }).get("/x"));
