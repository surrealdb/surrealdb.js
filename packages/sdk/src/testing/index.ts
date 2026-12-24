/**
 * The `surrealdb/testing` entry: a scripted transport and the controls that inject faults.
 *
 * It imports the core by the package's name, so the errors, capabilities and service keys it
 * uses are the ones the application's client uses.
 */
export {
    type Answer,
    type CallOf,
    Fault,
    type FaultOptions,
    layer,
    layerCallsOnly,
    type Received,
    type RefusalReason,
    type Script,
    TestTransport,
    type TestTransportCallsOnlyLayer,
    type TestTransportControls,
    type TestTransportLayer,
    type TestTransportOptions,
} from "./TestTransport.ts";
