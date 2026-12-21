/**
 * Type tests of the integration harness. Nothing here runs.
 *
 * The table of what each target provides agrees with the layer types of the transport contract,
 * a suite runs only on the targets that provide what it names, and a test body uses only what
 * its suite named.
 */

import { Capability, Surreal } from "@surrealdb/effect";
import { Effect, type Types } from "effect";
import {
    type ContractCapabilities,
    type Provides,
    suite,
    Target,
    type TargetsFor,
} from "../../integration/harness.ts";

export const agreesWithTheContract: {
    readonly ws: Types.Equals<Provides<"ws">, ContractCapabilities["ws"]>;
    readonly http: Types.Equals<Provides<"http">, ContractCapabilities["http"]>;
    readonly node: Types.Equals<Provides<"node">, ContractCapabilities["node"]>;
    readonly wasm: Types.Equals<Provides<"wasm">, ContractCapabilities["wasm"]>;
} = { ws: true, http: true, node: true, wasm: true };

export const targets: {
    readonly everywhere: Types.Equals<TargetsFor<never>, "ws" | "http" | "node" | "wasm">;
    readonly live: Types.Equals<TargetsFor<"live">, "ws" | "node" | "wasm">;
    readonly two: Types.Equals<TargetsFor<"live" | "transactions">, "ws" | "node" | "wasm">;
} = { everywhere: true, live: true, two: true };

export const named = suite({
    name: "live",
    needs: ["live"],
    tests: [
        {
            name: "uses what it named",
            run: Effect.asVoid(
                Effect.gen(function* () {
                    return yield* Capability.Live;
                }),
            ),
        },
    ],
});

export const unnamed = suite({
    name: "plain",
    tests: [
        {
            name: "uses the client",
            run: Effect.asVoid(
                Effect.gen(function* () {
                    return yield* Surreal;
                }),
            ),
        },
        {
            name: "uses live",
            // @ts-expect-error the body uses `Capability.Live`, which its suite did not name
            run: Effect.asVoid(
                Effect.gen(function* () {
                    return yield* Capability.Live;
                }),
            ),
        },
    ],
});

export const unknownCapability = suite({
    name: "refresh",
    // @ts-expect-error `refresh` is not a capability of the contract
    needs: ["refresh"],
    tests: [],
});

export const unknownTarget = suite({
    name: "over a target the table does not have",
    // @ts-expect-error `ftp` is not a target of the harness
    targets: ["ftp"],
    tests: [],
});

export const usesItsTarget = suite({
    name: "reads where it runs",
    tests: [
        {
            name: "the target is in every body's context",
            run: Effect.asVoid(
                Effect.gen(function* () {
                    return yield* Target;
                }),
            ),
        },
    ],
});

export const failingOnAnUnknownTarget = suite({
    name: "marked on a target the table does not have",
    tests: [
        {
            name: "fails somewhere",
            // @ts-expect-error a test is marked failing only on a target of the harness
            failing: { ftp: { reason: "the reason", fails: "the failure" } },
            run: Effect.void,
        },
    ],
});

export const failingWithReasonOnly = suite({
    name: "marked with a reason and no designated failure",
    tests: [
        {
            name: "fails somewhere",
            // @ts-expect-error a mark names the failure it expects, not only why (N19)
            failing: "the reason",
            run: Effect.void,
        },
    ],
});
