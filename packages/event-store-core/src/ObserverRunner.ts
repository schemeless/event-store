import type { Observer, PersistedEvent } from './types';

export interface ObserverFailure {
  observerName: string;
  event: PersistedEvent;
  error: unknown;
}

export interface RunObserverOptions {
  mode?: 'rebuild' | 'live';
  onFailure?: 'throw' | 'collect';
}

async function notifyObserverError(observer: Observer, error: unknown, event: PersistedEvent): Promise<void> {
  try {
    await observer.onError?.(error, event);
  } catch (callbackError) {
    console.error(
      `[ObserverRunner] onError for observer "${observer.name}" failed on event "${event.id}":`,
      callbackError
    );
  }
}

const buildObserverMap = (observers: Observer[]) => {
  const map: Record<string, Observer[]> = {};
  for (const observer of observers) {
    for (const filter of observer.filters) {
      const key = `${filter.domain}__${filter.type}`;
      (map[key] ||= []).push(observer);
    }
  }
  return map;
};

export async function runObservers(
  events: PersistedEvent[],
  observers: Observer[],
  options: RunObserverOptions = {}
): Promise<ObserverFailure[]> {
  const failures: ObserverFailure[] = [];
  if (observers.length === 0) return failures;

  const mode = options.mode ?? 'live';
  const collectFailures = options.onFailure === 'collect';
  const observerMap = buildObserverMap(observers);
  for (const event of events) {
    const matching = observerMap[`${event.domain}__${event.type}`];
    if (!matching?.length) continue;

    const sorted = [...matching].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
    for (const observer of sorted) {
      const run = () => observer.apply(event);
      if (observer.fireAndForget && mode === 'live') {
        // Capture synchronous throws in collect mode while preserving live throw-mode behavior.
        const pending = collectFailures ? (async () => run())() : Promise.resolve(run());
        pending.catch((err) => {
          if (observer.onError) {
            if (collectFailures) return notifyObserverError(observer, err, event);
            observer.onError(err, event);
          } else {
            console.error(`[ObserverRunner] Observer "${observer.name}" failed on event "${event.id}":`, err);
          }
        });
      } else {
        try {
          await run();
        } catch (error) {
          if (!collectFailures) throw error;
          void notifyObserverError(observer, error, event);
          failures.push({ observerName: observer.name, event, error });
        }
      }
    }
  }
  return failures;
}
