/**
 * The body of each form of `api` is checked against that form's own channels (decision 32): the
 * form by `api::invoke` has no endpoint failure and needs no `Capability.Endpoints`. A copy of it
 * that reaches the endpoint instead does not fit, beside an unchanged control.
 */

import type { ApiFailure } from "../../../../sdk/src/Api.ts";
import type { Exactly } from "../../../../sdk/src/body.ts";
import type {
    SurrealDecodeError,
    SurrealUnsuccessfulApiError,
} from "../../../../sdk/src/errors.ts";
import { type BodyServices, byInvoke, invokeWith } from "../../../../sdk/src/internal/api.ts";
import { type Selection, viaEndpoint } from "../../../../sdk/src/internal/api-endpoint.ts";
import type { Route } from "../../../../sdk/src/Route.ts";

declare const route: Route;
declare const at: Selection;

type ByInvoke<F> = Exactly<
    F,
    unknown,
    ApiFailure | SurrealUnsuccessfulApiError | SurrealDecodeError,
    BodyServices
>;

// The control: the real form by `api::invoke` fits its channels.
const control = invokeWith(route, "", {}, byInvoke(route));
void (control satisfies ByInvoke<typeof control>);

// The mutant: the same body, reaching the endpoint, needs `Capability.Endpoints` and can fail
// with what the endpoint fails with, so it does not fit the form by `api::invoke`.
const mutant = invokeWith(route, "", {}, (sent) => viaEndpoint(route, at, sent));
// @ts-expect-error the form by `api::invoke` that reaches the endpoint has other channels
void (mutant satisfies ByInvoke<typeof mutant>);
