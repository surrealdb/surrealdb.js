/**
 * Type tests of the strict wire check (decision 26). Nothing here runs.
 *
 * The rules are one list, `wireRejections`. The type of a rule is read from it, so a handler of
 * every rule must name each, and a rule that is not on the list does not compile.
 */
import {
    type JsonOnlyWireRejection,
    type jsonOnlyWireRejections,
    type WirePath,
    type WireRejection,
    WireValueError,
    type wireRejections,
} from "../../../../sqon/src/errors.ts";

declare const error: WireValueError;
declare const equal: <A, B>(
    proof: (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false,
) => void;

// ---- What is allowed.

export const rules: readonly WireRejection[] = ["map", "cycle", "lone-surrogate"];
equal<WireRejection, (typeof wireRejections)[number]>(true);
equal<WireValueError["reason"], WireRejection>(true);

/** A handler of every rule: it compiles only while it names each */
export const advice = (reason: WireRejection): string => {
    switch (reason) {
        case "map":
        case "instance":
            return "send a plain object";
        case "symbol":
        case "function":
        case "symbol-key":
            return "remove it";
        case "cycle":
            return "break the cycle";
        case "lone-surrogate":
            return "repair the text";
        case "out-of-range":
            return "send a datetime the server holds";
        case "non-finite":
            return "send a finite number, or use CBOR";
        default:
            return reason satisfies never;
    }
};

// ---- A rule is one of the list.

// @ts-expect-error a rule that is not on the list
export const unknownRule: WireRejection = "too-deep";

// @ts-expect-error the error cannot be made for a rule that is not on the list
export const madeUp = new WireValueError("bigint", []);

/** A handler that misses a rule does not compile */
export const partial = (reason: WireRejection): string => {
    switch (reason) {
        case "map":
        case "instance":
        case "symbol":
        case "function":
        case "symbol-key":
        case "cycle":
        case "out-of-range":
        case "non-finite":
            return "handled";
        default:
            // @ts-expect-error "lone-surrogate" is not handled, so the rest is not never
            return reason satisfies never;
    }
};

// ---- A rule only JSON has is a rule, and every other rule holds for every codec.

equal<JsonOnlyWireRejection, (typeof jsonOnlyWireRejections)[number]>(true);
equal<Exclude<JsonOnlyWireRejection, WireRejection>, never>(true);
equal<Exclude<WireRejection, JsonOnlyWireRejection>, Exclude<WireRejection, "non-finite">>(true);

/** A rule every codec has: CBOR carries what JSON refuses as non-finite */
export type CommonRejection = Exclude<WireRejection, JsonOnlyWireRejection>;

// @ts-expect-error CBOR carries NaN and the infinities, so non-finite is not a rule of every codec
export const commonNonFinite: CommonRejection = "non-finite";

// @ts-expect-error a rule only JSON has is one of the list, not a new name
export const jsonMadeUp: JsonOnlyWireRejection = "bigint";

// ---- What the error says cannot be changed.

// @ts-expect-error the rule of a refusal is read-only
error.reason = "map";

// @ts-expect-error the path is read-only, so it cannot be grown
error.path.push("more");

// @ts-expect-error a path is indices and keys, not values
export const wrongStep: WirePath = [{ key: "a" }];
