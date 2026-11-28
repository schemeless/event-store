# @schemeless/event-store-core

Pure event-log infrastructure for appending, scanning, streaming, exporting, importing, and rebuilding read models from persisted events.

This package does not expose aggregate runtime concepts. Observers receive persisted events only.

`core.stream()` requires a `StreamEventStoreAdapter`.
`rebuildReadModels()` waits for all observer work to finish before it resolves.

`runObservers(events, observers, options)` processes events in input order. For each event it invokes matching
observers in ascending `priority` order, using 0 for omitted priorities and the observers' input order for ties.
This order applies in both `live` and `rebuild` modes and under either failure policy.

By default the first awaited failure rejects the call. Set `onFailure: 'collect'` to call each failed observer's
`onError`, continue processing, and return its `ObserverFailure` records in failure order. Exceptions from
`onError` are logged. Live `fireAndForget` work runs without waiting and stays outside the failure list.
Successful runs return an empty array, and `rebuildReadModels()` uses the default throw policy.

```ts
import { makeEventStoreCore } from '@schemeless/event-store-core';

const core = makeEventStoreCore(repo);

await core.append(events);
const streamEvents = await core.stream('orders', 'order-1');
await core.rebuildReadModels({ observers });
```
