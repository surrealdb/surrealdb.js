/**
 * The type tests of 2.x `unit/sqon/values/types.test.ts`, ported. Nothing here runs.
 *
 * 2.x wrote them as `expectTypeOf` calls inside `bun:test` cases, which do nothing when the test
 * runs: only the compiler ever checked them. Here they are plain statements, so `v3:types` checks
 * them against the source and `v3:types:built` against the built declarations of sqon's users.
 *
 * What a record id's key and a range's bounds infer to, and that an explicit key type refuses a
 * key of another type. The cases are statements of functions, so that no declaration has to name
 * the record id class, which the package exports under its alias only.
 *
 * The 2.x case for `AnyRecordId` is not here: that type is the 2.x client's, not sqon's, and the
 * 3.0 client takes a record id by its own types.
 */
import {
    type Bound,
    BoundExcluded,
    BoundIncluded,
    RecordId,
    RecordIdRange,
    type RecordIdValue,
    Uuid,
} from "../../../../sqon/src/index.ts";

/** True when the two types are the same type, not only assignable both ways */
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

/** Compiles only when given `true` */
function holds<_Claim extends true>(): void {}

/** True when `A` is assignable to `B` */
type Extends<A, B> = [A] extends [B] ? true : false;

export function recordIdKeys(): void {
    const ofString = new RecordId("table", "123");
    holds<Equals<typeof ofString.id, string>>();
    holds<Extends<typeof ofString, RecordId<"table", string>>>();
    holds<Equals<Extends<typeof ofString, RecordId<"table", "123">>, false>>();

    const ofNumber = new RecordId("table", 123);
    holds<Equals<typeof ofNumber.id, number>>();
    holds<Extends<typeof ofNumber, RecordId<"table", number>>>();
    holds<Equals<Extends<typeof ofNumber, RecordId<"table", 123>>, false>>();

    const ofBigInt = new RecordId("table", 9223372036854775807n);
    holds<Equals<typeof ofBigInt.id, bigint>>();
    holds<Equals<Extends<typeof ofBigInt, RecordId<"table", 9223372036854775807n>>, false>>();

    const ofUuid = new RecordId("table", new Uuid("d2f72714-a387-487a-8eae-451330796ff4"));
    holds<Equals<typeof ofUuid.id, Uuid>>();
    holds<Extends<typeof ofUuid, RecordId<"table", Uuid>>>();

    const ofArray = new RecordId("table", ["a", "b", "c"]);
    holds<Equals<typeof ofArray.id, string[]>>();
    holds<Equals<Extends<typeof ofArray, RecordId<"table", ["a", "b", "c"]>>, false>>();
    holds<Equals<Extends<typeof ofArray, RecordId<"table", [string, string, string]>>, false>>();

    const ofObject = new RecordId("table", { a: 1, b: 2, c: 3 });
    holds<Equals<typeof ofObject.id, { a: number; b: number; c: number }>>();
    holds<Equals<Extends<typeof ofObject, RecordId<"table", { a: 1; b: 2; c: 3 }>>, false>>();

    // Every inferred key is a key
    holds<
        Extends<
            | typeof ofString.id
            | typeof ofNumber.id
            | typeof ofBigInt.id
            | typeof ofUuid.id
            | typeof ofArray.id
            | typeof ofObject.id,
            RecordIdValue
        >
    >();
}

export function explicitRecordIdKeys(): void {
    new RecordId<"table", string>("table", "123");
    new RecordId<"table", number>("table", 123);
    new RecordId<"table", bigint>("table", 9223372036854775807n);
    new RecordId<"table", Uuid>("table", new Uuid("d2f72714-a387-487a-8eae-451330796ff4"));
    new RecordId<"table", string[]>("table", ["a", "b", "c"]);
    new RecordId<"table", { a: number; b: number; c: number }>("table", { a: 1, b: 2, c: 3 });
    new RecordId<"table", Record<string, number>>("table", { a: 1, b: 2, c: 3 });
    new RecordId<"table", Record<string, string>>("table", { a: "1", b: "2", c: "3" });
    new RecordId<"table", Record<string, unknown>>("table", { a: 1, b: "2", c: true });

    // @ts-expect-error a number is not the string key the type names
    new RecordId<"table", string>("table", 123);
    // @ts-expect-error text is not the number key the type names
    new RecordId<"table", number>("table", "123");
    // @ts-expect-error text is not the bigint key the type names
    new RecordId<"table", bigint>("table", "123");
    // @ts-expect-error text is not a Uuid
    new RecordId<"table", Uuid>("table", "123");
    // @ts-expect-error an object is not the array key the type names
    new RecordId<"table", string[]>("table", { a: 1, b: 2, c: 3 });
    // @ts-expect-error numbers are not the string fields the type names
    new RecordId<"table", Record<string, string>>("table", { a: 1, b: 2, c: 3 });
    // @ts-expect-error the second element of the tuple is not a string
    new RecordId<"table", [string, string]>("table", ["a", 1]);
    // @ts-expect-error neither element of the tuple is a string
    new RecordId<"table", [string, string]>("table", [123, 321]);
    // @ts-expect-error a tuple of two needs two elements
    new RecordId<"table", [string, string]>("table", [321]);
    // @ts-expect-error a tuple of two is not empty
    new RecordId<"table", [string, string]>("table", []);
}

export function rangeBounds(): void {
    const ofString = new RecordIdRange("table", new BoundIncluded("a"), new BoundExcluded("z"));
    holds<Extends<typeof ofString, RecordIdRange<"table", string>>>();
    holds<Equals<Extends<typeof ofString, RecordIdRange<"table", "a">>, false>>();
    holds<Extends<typeof ofString.begin, Bound<string>>>();
    holds<Extends<typeof ofString.begin, Bound<RecordIdValue>>>();
    holds<Equals<Extends<typeof ofString.begin, Bound<number>>, false>>();
    holds<Equals<Extends<typeof ofString.begin, Bound<bigint>>, false>>();
    holds<Extends<typeof ofString.end, Bound<string>>>();
    holds<Equals<Extends<typeof ofString.end, Bound<number>>, false>>();

    const ofNumber = new RecordIdRange("table", new BoundIncluded(123), new BoundExcluded(321));
    holds<Extends<typeof ofNumber, RecordIdRange<"table", number>>>();
    holds<Equals<Extends<typeof ofNumber, RecordIdRange<"table", 123>>, false>>();
    holds<Extends<typeof ofNumber.begin, Bound<number>>>();
    holds<Equals<Extends<typeof ofNumber.begin, Bound<string>>, false>>();
    holds<Equals<Extends<typeof ofNumber.begin, Bound<bigint>>, false>>();
    holds<Extends<typeof ofNumber.end, Bound<number>>>();
}

export function explicitRangeBounds(): void {
    new RecordIdRange<"table", string>("table", new BoundIncluded("a"), new BoundExcluded("z"));
    new RecordIdRange<"table", number>("table", new BoundIncluded(123), new BoundExcluded(321));
    new RecordIdRange<"table", bigint>(
        "table",
        new BoundIncluded(-9223372036854775808n),
        new BoundExcluded(9223372036854775807n),
    );

    // @ts-expect-error the lower bound is a number where the type names a string
    new RecordIdRange<"table", string>("table", new BoundIncluded(123), new BoundExcluded("z"));
    // @ts-expect-error the lower bound is text where the type names a number
    new RecordIdRange<"table", number>("table", new BoundIncluded("a"), new BoundExcluded(321));
    new RecordIdRange<"table", bigint>(
        "table",
        // @ts-expect-error the lower bound is text where the type names a bigint
        new BoundIncluded("a"),
        new BoundExcluded(9223372036854775807n),
    );
    // @ts-expect-error both bounds are numbers where the type names a string
    new RecordIdRange<"table", string>("table", new BoundIncluded(123), new BoundExcluded(321));
}

/** A descriptor narrows the SDK key by intersecting it with its readonly tuple. */
export function descriptorTuple(
    source: RecordId<"reading"> & { readonly id: readonly [string, Uuid] },
): void {
    const key: [string, Uuid] = [source.id[0], source.id[1]];
    const lower = new BoundIncluded(key);
    const upper = new BoundExcluded(source.id);
    const both = new RecordIdRange("reading", lower, upper);
    const from = new RecordIdRange("reading", new BoundIncluded(source.id), undefined);
    const until = new RecordIdRange("reading", undefined, upper);
    type Pair = readonly [string, Uuid];
    holds<Extends<typeof both.begin, Bound<Pair>>>();
    holds<Extends<typeof both.end, Bound<Pair>>>();
    holds<Extends<typeof from.begin, Bound<Pair>>>();
    holds<Extends<typeof until.end, Bound<Pair>>>();
    const copy = new RecordId("reading", source.id);
    holds<Extends<typeof copy.id, Pair>>();
    const widened = [key[0], key[1]];
    const reversed: [Uuid, string] = [key[1], key[0]];
    const loose = new RecordIdRange("reading", new BoundIncluded(widened), undefined);
    const wrong = new RecordIdRange("reading", undefined, new BoundExcluded(reversed));
    holds<Equals<Extends<typeof loose.begin, Bound<Pair>>, false>>();
    holds<Equals<Extends<typeof wrong.end, Bound<Pair>>, false>>();
    // @ts-expect-error an array does not prove tuple width
    new RecordIdRange<"reading", [string, Uuid]>("reading", new BoundIncluded(widened), undefined);
    // @ts-expect-error the upper bound has its components reversed
    new RecordIdRange<"reading", [string, Uuid]>("reading", undefined, new BoundExcluded(reversed));
}
