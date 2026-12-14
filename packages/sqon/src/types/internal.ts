/**
 * Widen primitive key literals. Check arrays first because a descriptor can
 * refine RecordIdValue with a tuple. Its string & tuple branch still extends
 * string, but widening that branch would discard the tuple from the key.
 *
 * @example
 * ```ts
 * new TypedRecordId("test", "123"); // TypedRecordId<"test", string>
 * new TypedRecordId("test", 123); // TypedRecordId<"test", number>
 * ```
 *
 * Without widening the type would be:
 * ```ts
 * new TypedRecordId("test", "123"); // TypedRecordId<"test", "123">
 * new TypedRecordId("test", 123); // TypedRecordId<"test", 123>
 * ```
 *
 * Thus preventing us from declaring record ids in arrays or using them
 * interchangeably.
 */
export type WidenRecordIdValue<T> = T extends readonly unknown[]
    ? T
    : T extends string
      ? string
      : T extends number
        ? number
        : T extends bigint
          ? bigint
          : T;
