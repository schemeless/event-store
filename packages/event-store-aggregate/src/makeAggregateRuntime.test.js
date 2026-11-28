const { InvalidIdentifierError, StreamConcurrencyError } = require('@schemeless/event-store-types');
const { makeAggregateRuntime } = require('../src');

const adapter = (overrides = {}) => ({
  getStreamEvents: jest.fn().mockResolvedValue([]),
  appendToStream: jest.fn().mockResolvedValue({ nextVersion: 1 }),
  getSnapshot: jest.fn().mockResolvedValue(null),
  ...overrides,
});

describe('aggregate runtime', () => {
  beforeEach(() => {
    jest.useRealTimers();
  });

  it('hydrates from initial state when stream is empty', async () => {
    const rt = makeAggregateRuntime(adapter());
    const aggregate = {
      name: 'counter',
      domain: 'counter',
      getIdentifier: (x) => x.id,
      initialState: { count: 0 },
      evolve: (state, event) => ({ count: state.count + event.payload.amount }),
      decide: () => [],
    };

    const result = await rt.hydrate(aggregate, 'c1');
    expect(result.state).toEqual({ count: 0 });
  });

  it('hydrates from snapshot plus trailing events', async () => {
    const rt = makeAggregateRuntime(
      adapter({
        getSnapshot: jest.fn().mockResolvedValue({
          domain: 'counter',
          identifier: 'c1',
          state: { count: 10 },
          sequence: 2,
          created: new Date(),
        }),
        getStreamEvents: jest
          .fn()
          .mockResolvedValue([
            { id: 'e3', domain: 'counter', type: 'added', payload: { amount: 2 }, created: new Date(), sequence: 3 },
          ]),
      })
    );
    const aggregate = {
      name: 'counter',
      domain: 'counter',
      getIdentifier: (x) => x.id,
      initialState: { count: 0 },
      evolve: (state, event) => ({ count: state.count + event.payload.amount }),
      decide: () => [],
    };

    const result = await rt.hydrate(aggregate, 'c1');
    expect(result.sequence).toBe(3);
    expect(result.state).toEqual({ count: 12 });
  });

  it.each([
    [2, { stateVersion: 2 }, 1, 12],
    [2, { stateVersion: 1 }, 0, 5],
    [2, {}, 0, 5],
    [2, null, 0, 5],
    [undefined, { stateVersion: 1 }, 1, 12],
  ])('hydrates aggregate version %s with snapshot metadata %j', async (stateVersion, metadata, after, count) => {
    const aggregate = {
      name: 'counter',
      domain: 'counter',
      stateVersion,
      initialState: { count: 0 },
      evolve: (state, event) => ({ count: state.count + event.payload.amount }),
    };
    const events = [
      { sequence: 1, payload: { amount: 3 } },
      { sequence: 2, payload: { amount: 2 } },
    ];
    const repo = adapter({
      getSnapshot: jest.fn().mockResolvedValue(metadata && { ...metadata, state: { count: 10 }, sequence: 1 }),
      getStreamEvents: jest.fn(async (_domain, _identifier, sequence) => events.slice(sequence)),
    });

    await expect(makeAggregateRuntime(repo).hydrate(aggregate, 'c1')).resolves.toEqual({
      identifier: 'c1',
      state: { count },
      sequence: 2,
    });
    expect(repo.getStreamEvents).toHaveBeenCalledWith('counter', 'c1', after);
  });

  it.each([0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null])(
    'rejects invalid state version %p before accessing storage',
    async (stateVersion) => {
      const repo = adapter();
      const rt = makeAggregateRuntime(repo);
      const aggregate = { name: 'counter', stateVersion, getIdentifier: jest.fn(() => 'c1') };
      const error = { name: 'TypeError', message: 'Aggregate "counter" stateVersion must be a positive safe integer' };

      await expect(rt.hydrate(aggregate, 'c1')).rejects.toMatchObject(error);
      await expect(rt.handle(aggregate, {})).rejects.toMatchObject(error);
      expect(aggregate.getIdentifier).not.toHaveBeenCalled();
      expect(repo.getSnapshot).not.toHaveBeenCalled();
      expect(repo.appendToStream).not.toHaveBeenCalled();
    }
  );

  it('precondition failure blocks handle', async () => {
    const rt = makeAggregateRuntime(adapter());
    const aggregate = {
      name: 'counter',
      domain: 'counter',
      getIdentifier: (x) => x.id,
      initialState: { count: 0 },
      evolve: (state, event) => state,
      precondition: () => {
        throw new Error('blocked');
      },
      decide: () => [],
    };

    await expect(rt.handle(aggregate, { id: 'c1' })).rejects.toThrow('blocked');
  });

  it('decide can return multiple events and evolve state across them', async () => {
    const rt = makeAggregateRuntime(adapter());
    const aggregate = {
      name: 'counter',
      domain: 'counter',
      getIdentifier: (x) => x.id,
      initialState: { count: 0 },
      evolve: (state, event) => ({ count: state.count + event.payload.amount }),
      decide: () => [
        { id: 'e1', domain: 'other', type: 'added', payload: { amount: 2 }, created: new Date() },
        { id: 'e2', domain: 'other', type: 'added', payload: { amount: 3 }, created: new Date() },
      ],
    };

    const result = await rt.handle(aggregate, { id: 'c1' });
    expect(result.events).toHaveLength(2);
    expect(result.state).toEqual({ count: 5 });
  });

  it('validateEvent runs for each produced event', async () => {
    const seen = [];
    const rt = makeAggregateRuntime(adapter());
    const aggregate = {
      name: 'counter',
      domain: 'counter',
      getIdentifier: (x) => x.id,
      initialState: { count: 0 },
      evolve: (state, event) => ({ count: state.count + event.payload.amount }),
      validateEvent: async (event, state) => {
        seen.push([event.id, state.count]);
      },
      decide: () => [
        { id: 'e1', domain: 'other', type: 'added', payload: { amount: 2 }, created: new Date() },
        { id: 'e2', domain: 'other', type: 'added', payload: { amount: 3 }, created: new Date() },
      ],
    };

    await rt.handle(aggregate, { id: 'c1' });
    expect(seen).toEqual([
      ['e1', 0],
      ['e2', 2],
    ]);
  });

  it('handle canonicalizes identifier and evolves state', async () => {
    const rt = makeAggregateRuntime(
      adapter({
        getStreamEvents: jest
          .fn()
          .mockResolvedValue([
            { id: 'e1', domain: 'counter', type: 'added', payload: { amount: 2 }, created: new Date(), sequence: 1 },
          ]),
      })
    );
    const aggregate = {
      name: 'counter',
      domain: 'counter',
      getIdentifier: (x) => x.id,
      initialState: { count: 0 },
      evolve: (state, event) => ({ count: state.count + event.payload.amount }),
      decide: () => [{ id: 'e2', domain: 'other', type: 'added', payload: { amount: 3 }, created: new Date() }],
    };

    const result = await rt.handle(aggregate, { id: 'c1' });
    expect(result.events[0].identifier).toBe('c1');
    expect(result.events[0].domain).toBe('counter');
    expect(result.state).toEqual({ count: 5 });
  });

  it('saves a snapshot after a successful append', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-03-23T00:00:00.000Z'));

    const saveSnapshot = jest.fn().mockResolvedValue(undefined);
    const rt = makeAggregateRuntime(
      adapter({
        saveSnapshot,
      })
    );
    const aggregate = {
      name: 'counter',
      domain: 'counter',
      getIdentifier: (x) => x.id,
      initialState: { count: 0 },
      evolve: (state, event) => ({ count: state.count + event.payload.amount }),
      decide: () => [{ id: 'e1', domain: 'other', type: 'added', payload: { amount: 3 }, created: new Date() }],
    };

    const result = await rt.handle(aggregate, { id: 'c1' });

    expect(saveSnapshot).toHaveBeenCalledTimes(1);
    expect(saveSnapshot).toHaveBeenCalledWith({
      domain: 'counter',
      identifier: 'c1',
      state: { count: 3 },
      sequence: 1,
      created: new Date('2026-03-23T00:00:00.000Z'),
    });
    expect(result.state).toEqual({ count: 3 });
  });

  it.each([undefined, Number.MAX_SAFE_INTEGER])('saves snapshot metadata for aggregate version %s', async (version) => {
    const saveSnapshot = jest.fn();
    const rt = makeAggregateRuntime(adapter({ saveSnapshot }));
    await rt.handle(
      {
        name: 'counter',
        domain: 'counter',
        stateVersion: version,
        initialState: { count: 0 },
        getIdentifier: () => 'c1',
        decide: () => [],
      },
      {}
    );
    const [snapshot] = saveSnapshot.mock.calls[0];
    expect(Object.prototype.hasOwnProperty.call(snapshot, 'stateVersion')).toBe(version !== undefined);
    expect(snapshot.stateVersion).toBe(version);
  });

  it('ignores snapshot save failures after append succeeds', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const saveSnapshot = jest.fn().mockRejectedValue(new Error('snapshot failed'));
    const appendToStream = jest.fn().mockResolvedValue({ nextVersion: 1 });
    const rt = makeAggregateRuntime(
      adapter({
        appendToStream,
        saveSnapshot,
      })
    );
    const aggregate = {
      name: 'counter',
      domain: 'counter',
      getIdentifier: (x) => x.id,
      initialState: { count: 0 },
      evolve: (state, event) => ({ count: state.count + event.payload.amount }),
      decide: () => [{ id: 'e1', domain: 'other', type: 'added', payload: { amount: 3 }, created: new Date() }],
    };

    const result = await rt.handle(aggregate, { id: 'c1' });

    expect(result.sequence).toBe(1);
    expect(result.state).toEqual({ count: 3 });
    expect(appendToStream).toHaveBeenCalledTimes(1);
    expect(saveSnapshot).toHaveBeenCalledTimes(1);
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    consoleErrorSpy.mockRestore();
  });

  it('reports snapshot save failures through onSnapshotError when provided', async () => {
    const saveSnapshot = jest.fn().mockRejectedValue(new Error('snapshot failed'));
    const onSnapshotError = jest.fn();
    const rt = makeAggregateRuntime(
      adapter({
        saveSnapshot,
      }),
      {
        onSnapshotError,
      }
    );
    const aggregate = {
      name: 'counter',
      domain: 'counter',
      getIdentifier: (x) => x.id,
      initialState: { count: 0 },
      evolve: (state, event) => ({ count: state.count + event.payload.amount }),
      decide: () => [{ id: 'e1', domain: 'other', type: 'added', payload: { amount: 3 }, created: new Date() }],
    };

    await rt.handle(aggregate, { id: 'c1' });

    expect(onSnapshotError).toHaveBeenCalledTimes(1);
    expect(onSnapshotError.mock.calls[0][1]).toMatchObject({
      aggregateName: 'counter',
      domain: 'counter',
      identifier: 'c1',
    });
  });

  it('rejects empty aggregate identifiers', async () => {
    const rt = makeAggregateRuntime(adapter());
    const aggregate = {
      name: 'counter',
      domain: 'counter',
      getIdentifier: () => '   ',
      initialState: { count: 0 },
      evolve: (state) => state,
      decide: () => [],
    };

    await expect(rt.handle(aggregate, { id: 'c1' })).rejects.toBeInstanceOf(InvalidIdentifierError);
  });

  it('hydrates from a saved snapshot on the next handle call', async () => {
    let savedSnapshot = null;
    const getStreamEvents = jest.fn().mockImplementation(async (_domain, _identifier, fromSequence) => {
      if (fromSequence === 0) {
        return [
          { id: 'e1', domain: 'counter', type: 'added', payload: { amount: 2 }, created: new Date(), sequence: 1 },
        ];
      }

      return [{ id: 'e2', domain: 'counter', type: 'added', payload: { amount: 5 }, created: new Date(), sequence: 2 }];
    });
    const saveSnapshot = jest.fn().mockImplementation(async (snapshot) => {
      savedSnapshot = snapshot;
    });
    const rt = makeAggregateRuntime(
      adapter({
        getSnapshot: jest.fn().mockImplementation(async () => savedSnapshot),
        getStreamEvents,
        saveSnapshot,
      })
    );
    const aggregate = {
      name: 'counter',
      domain: 'counter',
      getIdentifier: (x) => x.id,
      initialState: { count: 0 },
      evolve: (state, event) => ({ count: state.count + event.payload.amount }),
      decide: () => [{ id: 'e3', domain: 'other', type: 'added', payload: { amount: 1 }, created: new Date() }],
    };

    await rt.handle(aggregate, { id: 'c1' });

    const result = await rt.handle(aggregate, { id: 'c1' });

    expect(getStreamEvents).toHaveBeenNthCalledWith(1, 'counter', 'c1', 0);
    expect(getStreamEvents).toHaveBeenNthCalledWith(2, 'counter', 'c1', 1);
    expect(result.state).toEqual({ count: 9 });
  });

  it('propagates OCC conflicts from appendToStream', async () => {
    const rt = makeAggregateRuntime(
      adapter({
        appendToStream: jest.fn().mockRejectedValue(new StreamConcurrencyError('counter', 'c1', 1, 3)),
      })
    );
    const aggregate = {
      name: 'counter',
      domain: 'counter',
      getIdentifier: (x) => x.id,
      initialState: { count: 0 },
      evolve: (state, event) => state,
      decide: () => [{ id: 'e1', domain: 'counter', type: 'added', payload: { amount: 1 }, created: new Date() }],
    };

    await expect(rt.handle(aggregate, { id: 'c1' })).rejects.toBeInstanceOf(StreamConcurrencyError);
  });
});
