/**
 * The fixture's statement: a `.surql` file imported through `effect-surrealkit`'s content mapper,
 * which types the part `olderThan` from the file, defined with its codecs and handed to the SDK
 * through the adapter.
 */

import * as Schema from "effect/Schema";
import { sequence } from "effect-surrealkit/statement";
import { fromSurrealkit } from "./adapter.ts";
import { olderThan } from "./queries/people/olderThan.surql";

/** `effect-surrealkit`'s statement: `min` is the one name the text reads and does not define. */
export const olderThanKit = sequence(olderThan).define({
    params: { min: Schema.Number },
    result: Schema.Array(Schema.String),
});

/** The same statement, as the SDK runs it. */
export const olderThanStatement = fromSurrealkit(olderThanKit);
