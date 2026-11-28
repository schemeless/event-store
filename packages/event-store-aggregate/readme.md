# @schemeless/event-store-aggregate

Aggregate command runtime for the redesign v6 architecture.

This package owns aggregate hydration and command handling only. It does not rebuild read models or run observers.

Aggregate identifiers are treated as hard invariants: `getIdentifier(command)` must return a non-empty string.
Snapshot save failures are reported through `console.error`, or `makeAggregateRuntime(adapter, { onSnapshotError })`.

Set `AggregateDefinition.stateVersion` to a positive safe integer and increment it when the snapshot state shape changes.
Hydration uses snapshots with an exact version match and replays the entire stream for mismatched or unversioned snapshots.
The next successful snapshot save replaces the stored snapshot with the current version.
Aggregates that omit `stateVersion` continue to accept all snapshots and save them without a version.
