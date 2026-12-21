import {
    BoundQuery,
    type CallFailure,
    type Capability,
    type ConnectionId,
    HttpQueryBudget,
    type StartupFailure,
    type Surreal,
    type Transport,
} from "@surrealdb/effect";
import { SurrealClient } from "@surrealdb/effect/promise";
import type { Effect, Layer, Types } from "effect";

const url = "http://localhost:8000";
const layer = HttpQueryBudget.layer(url);
type Provided = Surreal | Capability.Endpoints | Capability.Transfer | HttpQueryBudget;
export const exact: Types.Equals<typeof layer, Layer.Layer<Provided, StartupFailure, never>> = true;
const request = HttpQueryBudget.send({
    mode: "atomic",
    statement: new BoundQuery("RETURN 1"),
    maxBytes: 512,
});
export const operation: Types.Equals<
    typeof request,
    Effect.Effect<
        ReadonlyArray<unknown>,
        CallFailure,
        Surreal | Capability.Endpoints | HttpQueryBudget
    >
> = true;
export const client = () => SurrealClient.connect(layer);
export const promise: Types.Equals<
    Awaited<ReturnType<typeof client>>,
    SurrealClient<Exclude<Provided, Surreal>>
> = true;
declare const http: SurrealClient<Capability.Endpoints | Capability.Transfer>;
declare const websocket: SurrealClient<Capability.All>;
declare const bounded: SurrealClient<Exclude<Provided, Surreal>>;
export const grant = () => bounded.runEffect(request);
// @ts-expect-error the ordinary HTTP layer did not grant the bounded operation
export const missing = () => http.runEffect(request);
// @ts-expect-error an endpoint over WebSocket is not an HTTP RPC body
export const wrong = () => websocket.runEffect(request);
// @ts-expect-error only HTTP addresses create this service
export const ws = HttpQueryBudget.layer("ws://localhost:8000");

declare const engine: SurrealClient<Transport.EngineCapabilities>;
declare const id: ConnectionId;
// @ts-expect-error an engine cannot use an HTTP grant
export const embedded = () => engine.runEffect(request);
// @ts-expect-error a plain object loses the sealed identity of the transport
export const copied: Effect.Success<typeof HttpQueryBudget>["connection"] = { ...id };
