/**
 * `api` in the Promise facade, as types: each call's answer and error union are the core's
 * (decision 14), its members are the core's, and what the core refuses the facade refuses.
 */

import type { ApiEndpointFailure, Capability, Connection, SurrealApi } from "@surrealdb/effect";
import type { Failures, SurrealClient } from "@surrealdb/effect/promise";
import { type Effect, Schema, type Types } from "effect";

declare const db: SurrealClient<Capability.All>;
declare const core: Connection;

type Paths = {
    "/users": {
        get: [undefined, ReadonlyArray<string>];
        post: [{ readonly name: string }, string];
    };
};
const Names = Schema.Array(Schema.String);

const facade = db.api<Paths>();
const own = core.api<Paths>();

const pairs = {
    get: [facade.get("/users"), own.get("/users")],
    value: [facade.get("/users", { value: true }), own.get("/users", { value: true })],
    decoded: [facade.get("/users", { decoder: Names }), own.get("/users", { decoder: Names })],
    post: [
        facade.post("/users", { body: { name: "Ada" }, value: true }),
        own.post("/users", { body: { name: "Ada" }, value: true }),
    ],
    invoke: [
        db.api().invoke("/x", { method: "head" }),
        core.api().invoke("/x", { method: "head" }),
    ],
} as const;

type Same<P> = P extends readonly [infer F, Effect.Effect<infer A, infer E, never>]
    ? Types.Equals<[Awaited<F>, Failures<F>], [A, E]>
    : false;

export const same: { readonly [K in keyof typeof pairs]: Same<(typeof pairs)[K]> } = {
    get: true,
    value: true,
    decoded: true,
    post: true,
    invoke: true,
};

type Named<T> = Extract<keyof T, string>;
export const members: Types.Equals<Named<typeof facade>, Named<SurrealApi>> = true;

// @ts-expect-error a path the definition does not name
facade.get("/projects");
// @ts-expect-error a body of the wrong type for the path's method
facade.post("/users", { body: { name: 1 } });
// @ts-expect-error a decoder whose output is not the response the definition names
facade.get("/users", { decoder: Schema.Number });
// @ts-expect-error a misspelt option
facade.get("/users", { signals: [] });

// The call's own `requestTimeout`, as every operation of the facade takes it (ruling 2).
const limited = facade.get("/users", { requestTimeout: "1 minute" });
export const withLimit: Types.Equals<typeof limited, (typeof pairs.get)[0]> = true;

// The endpoint form: the core's, and refused on a client whose layer does not grant the endpoints.
declare const callsOnly: SurrealClient<never>;
const viaEndpoint = db.api({ endpoint: true }).get("/x");
const coreViaEndpoint = core.api({ endpoint: true }).get("/x");
type CoreChannels<T> = T extends Effect.Effect<infer A, infer E, infer _R> ? [A, E] : never;
export const endpointSame: Types.Equals<
    [Awaited<typeof viaEndpoint>, Failures<typeof viaEndpoint>],
    CoreChannels<typeof coreViaEndpoint>
> = true;
export const endpointFailures: Types.Equals<
    Failures<typeof viaEndpoint>,
    ApiEndpointFailure
> = true;
// @ts-expect-error the layer did not provide `Capability.Endpoints`
callsOnly.api({ endpoint: true }).get("/x");

const viaEndpointHeader = db.api({ endpoint: true }).header("x", "y").get("/x");
export const endpointHeaderFailures: Types.Equals<
    Failures<typeof viaEndpointHeader>,
    ApiEndpointFailure
> = true;
