/**
 * One deadline over an endpoint request and its renewal (decision 19). A request whose token was
 * refused with 401 is sent again after the token is renewed, and the renewal and the resend get
 * only what is left of the request's limit, set when it started: under a 450 ms limit, a refusal
 * that came after 400 ms leaves the resend 50 ms, not 450 ms more.
 */
import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { AccessToken } from "../../../../sdk/src/Brand.ts";
import { SurrealTimeoutError } from "../../../../sdk/src/errors.ts";
import {
    type RenewalSite,
    renewingEndpoint,
} from "../../../../sdk/src/internal/endpoint-renewal.ts";
import type { Provider } from "../../../../sdk/src/internal/sessions.ts";
import type {
    EndpointAnswer,
    EndpointRequest,
    SessionView,
} from "../../../../sdk/src/transport/Transport.ts";

const answer = (status: number): EndpointAnswer => ({
    status,
    contentType: null,
    body: new Uint8Array(),
});

/** A site whose every request takes 400 ms, the first refused with 401, under its own limit. */
const slowSite = (asked: Array<EndpointRequest>): RenewalSite => {
    let held = AccessToken(Redacted.make("old"));
    const provider: Provider = Effect.succeed({
        username: "root",
        password: Redacted.make("root"),
    });
    const view = (): SessionView => ({
        namespace: undefined,
        database: undefined,
        variables: {},
        access: held,
        refresh: undefined,
        own: false,
        provider: undefined,
    });
    return {
        ask: (request) => {
            asked.push(request);
            const work = Effect.as(
                Effect.sleep("400 millis"),
                answer(asked.length === 1 ? 401 : 200),
            );
            // As the transport applies a request's limit, else its own, to it.
            return Effect.timeoutOrElse(work, {
                duration: request.timeout ?? "450 millis",
                orElse: () => Effect.fail(new SurrealTimeoutError({ sent: true })),
            });
        },
        ledger: {
            view,
            providerOf: () => provider,
            authenticated: (_session, tokens) => {
                held = tokens.access;
            },
        },
        authenticate: () => Effect.succeed("new"),
        renewed: () => undefined,
        requestTimeout: "450 millis",
    };
};

const request: EndpointRequest = {
    method: "POST",
    path: "/import",
    recheck: () => undefined,
};

test("a renewed request's resend gets only what is left of its deadline", async () => {
    const asked: Array<EndpointRequest> = [];
    const began = performance.now();
    const outcome = await Effect.runPromise(
        Effect.match(renewingEndpoint(slowSite(asked))(request), {
            onFailure: (error) => error._tag,
            onSuccess: (answered) => answered.status,
        }),
    );
    const took = performance.now() - began;
    expect({ outcome, asked: asked.length }).toEqual({ outcome: "SurrealTimeoutError", asked: 2 });
    expect(took).toBeLessThan(520);
});
