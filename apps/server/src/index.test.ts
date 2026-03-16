import { test, expect, describe, afterAll } from 'bun:test';

// Set port before importing the server
process.env.SERVER_PORT = '4444';

// Import server (starts automatically)
const { server, eventBuffer, wsClients } = await import('./index');

const BASE = `http://localhost:${server.port}`;
const WS_URL = `ws://localhost:${server.port}/stream`;

afterAll(() => {
  server.stop(true);
});

// ─── Helpers ───────────────────────────────────────────────

function makeHookEvent(overrides: Record<string, any> = {}) {
  return {
    source_app: 'test-app',
    session_id: 'sess-' + crypto.randomUUID().slice(0, 8),
    hook_event_type: 'PreToolUse',
    payload: { tool_name: 'Bash', tool_input: { command: 'echo hello' } },
    ...overrides,
  };
}

function makeUnifiedEvent(overrides: Record<string, any> = {}) {
  return {
    id: crypto.randomUUID(),
    type: 'task',
    event: 'task_started',
    source: 'archon-engine',
    sourceApp: 'test-project',
    timestamp: new Date().toISOString(),
    taskId: 'task-001',
    data: { status: 'doing', title: 'Implement feature X' },
    ...overrides,
  };
}

function connectWs(opts?: { sourceApp?: string }): Promise<{
  ws: WebSocket;
  messages: any[];
  close: () => void;
  waitForMessages: (count: number, timeoutMs?: number) => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    const messages: any[] = [];
    let messageResolvers: Array<() => void> = [];

    ws.onmessage = (ev) => {
      messages.push(JSON.parse(String(ev.data)));
      for (const r of [...messageResolvers]) r();
    };

    ws.onopen = () => {
      if (opts?.sourceApp) {
        ws.send(JSON.stringify({ action: 'subscribe', sourceApp: opts.sourceApp }));
      }
      resolve({
        ws,
        messages,
        close: () => ws.close(),
        waitForMessages: (count: number, timeoutMs = 3000) =>
          new Promise<void>((res, rej) => {
            if (messages.length >= count) return res();
            const timer = setTimeout(
              () => rej(new Error(`Timeout: wanted ${count} messages, got ${messages.length}`)),
              timeoutMs
            );
            const check = () => {
              if (messages.length >= count) {
                clearTimeout(timer);
                res();
              } else {
                messageResolvers.push(check);
              }
            };
            messageResolvers.push(check);
          }),
      });
    };

    ws.onerror = reject;
  });
}

// ─── Tests ─────────────────────────────────────────────────

describe('POST /events — Legacy hook events (backward compat)', () => {
  test('accepts valid hook event and returns saved event', async () => {
    const event = makeHookEvent();
    const res = await fetch(`${BASE}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.id).toBeDefined();
    expect(body.source_app).toBe('test-app');
    expect(body.timestamp).toBeDefined();
  });

  test('rejects event missing required fields', async () => {
    const res = await fetch(`${BASE}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_app: 'x' }),
    });
    expect(res.status).toBe(400);
  });
});

describe('WebSocket broadcast — hook events', () => {
  test('broadcasts hook event to connected client', async () => {
    const client = await connectWs();
    await client.waitForMessages(1); // initial

    const event = makeHookEvent({ source_app: 'broadcast-test' });
    await fetch(`${BASE}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });

    // legacy 'event' + unified 'unified_event' + initial_unified (may or may not arrive)
    await Bun.sleep(500);

    const legacyBroadcast = client.messages.find(
      (m: any) => m.type === 'event' && m.data?.source_app === 'broadcast-test'
    );
    expect(legacyBroadcast).toBeDefined();

    const unifiedBroadcast = client.messages.find(
      (m: any) => m.type === 'unified_event' && m.data?.sourceApp === 'broadcast-test'
    );
    expect(unifiedBroadcast).toBeDefined();
    expect(unifiedBroadcast.data.type).toBe('hook');

    client.close();
  });
});

describe('POST /api/events — Unified event endpoint', () => {
  test('accepts single unified event', async () => {
    const event = makeUnifiedEvent();
    const res = await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.received).toBe(1);
  });

  test('accepts array of unified events', async () => {
    const events = [
      makeUnifiedEvent({ event: 'task_started' }),
      makeUnifiedEvent({ event: 'task_completed' }),
      makeUnifiedEvent({ event: 'task_done' }),
    ];
    const res = await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(events),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.received).toBe(3);
  });

  test('skips invalid unified events (missing required fields)', async () => {
    const res = await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'task' }), // missing event, source, sourceApp, data
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.received).toBe(0);
  });

  test('auto-assigns id and timestamp if missing', async () => {
    const client = await connectWs();
    await client.waitForMessages(1);

    const event = {
      type: 'health',
      event: 'health_alert',
      source: 'health-monitor',
      sourceApp: 'test-project',
      data: { metric: 'cpu', value: 95, threshold: 80, severity: 'warning' },
    };

    await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });

    await Bun.sleep(500);

    const unified = client.messages.find(
      (m: any) => m.type === 'unified_event' && m.data?.event === 'health_alert'
    );
    expect(unified).toBeDefined();
    expect(unified.data.id).toBeDefined();
    expect(unified.data.timestamp).toBeDefined();

    client.close();
  });
});

describe('WebSocket broadcast — task events', () => {
  test('broadcasts unified task event to connected client', async () => {
    const client = await connectWs();
    await client.waitForMessages(1);

    const event = makeUnifiedEvent({
      event: 'task_completed',
      sourceApp: 'task-broadcast-test',
      data: { status: 'done', result: 'success' },
    });

    await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(event),
    });

    await Bun.sleep(500);

    const taskBroadcast = client.messages.find(
      (m: any) => m.type === 'unified_event' && m.data?.event === 'task_completed'
    );
    expect(taskBroadcast).toBeDefined();
    expect(taskBroadcast.data.sourceApp).toBe('task-broadcast-test');

    client.close();
  });
});

describe('Unified event schema validation', () => {
  test('validates all required fields', async () => {
    // Missing type
    let res = await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ event: 'x', source: 'y', sourceApp: 'z', data: {} }),
    });
    let body = (await res.json()) as any;
    expect(body.received).toBe(0);

    // Invalid type value
    res = await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'invalid', event: 'x', source: 'y', sourceApp: 'z', data: {} }),
    });
    body = (await res.json()) as any;
    expect(body.received).toBe(0);

    // Valid
    res = await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeUnifiedEvent()),
    });
    body = (await res.json()) as any;
    expect(body.received).toBe(1);
  });

  test('accepts all event types: task, health, learning', async () => {
    const events = [
      makeUnifiedEvent({ type: 'task', event: 'task_escalated' }),
      makeUnifiedEvent({ type: 'health', event: 'engine_status', source: 'health-monitor' }),
      makeUnifiedEvent({ type: 'learning', event: 'learning_promoted', source: 'archon-engine' }),
    ];

    const res = await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(events),
    });

    const body = (await res.json()) as any;
    expect(body.received).toBe(3);
  });
});

describe('Memory buffer (last 500 events)', () => {
  test('stores events in buffer and limits to 500', () => {
    // The buffer already has events from previous tests
    expect(eventBuffer.length).toBeGreaterThan(0);
    expect(eventBuffer.length).toBeLessThanOrEqual(500);
  });

  test('buffer contains unified events with correct structure', () => {
    const last = eventBuffer[eventBuffer.length - 1];
    expect(last).toBeDefined();
    expect(last.id).toBeDefined();
    expect(last.type).toBeDefined();
    expect(last.event).toBeDefined();
    expect(last.source).toBeDefined();
    expect(last.sourceApp).toBeDefined();
    expect(last.data).toBeDefined();
  });
});

describe('Client reconnection — receive buffered events', () => {
  test('new client receives initial_unified with buffered events', async () => {
    // Ensure some events exist in buffer
    await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeUnifiedEvent({ sourceApp: 'reconnect-test' })),
    });

    const client = await connectWs();
    await client.waitForMessages(2, 3000); // initial + initial_unified

    const initialUnified = client.messages.find((m: any) => m.type === 'initial_unified');
    expect(initialUnified).toBeDefined();
    expect(Array.isArray(initialUnified.data)).toBe(true);
    expect(initialUnified.data.length).toBeGreaterThan(0);
    expect(initialUnified.data.length).toBeLessThanOrEqual(100);

    client.close();
  });
});

describe('sourceApp filtering', () => {
  test('client subscribed to sourceApp only receives matching events', async () => {
    const client = await connectWs({ sourceApp: 'my-project' });
    await Bun.sleep(300); // Let initial messages + subscribe ack arrive

    // Send event for different sourceApp
    await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeUnifiedEvent({ sourceApp: 'other-project' })),
    });

    // Send event for subscribed sourceApp
    await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeUnifiedEvent({ sourceApp: 'my-project', event: 'task_done' })),
    });

    await Bun.sleep(500);

    const unifiedEvents = client.messages.filter((m: any) => m.type === 'unified_event');
    const myProjectEvents = unifiedEvents.filter((m: any) => m.data?.sourceApp === 'my-project');
    const otherProjectEvents = unifiedEvents.filter((m: any) => m.data?.sourceApp === 'other-project');

    expect(myProjectEvents.length).toBeGreaterThanOrEqual(1);
    expect(otherProjectEvents.length).toBe(0);

    client.close();
  });

  test('unsubscribed client receives all events', async () => {
    const client = await connectWs();
    await client.waitForMessages(1);

    await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeUnifiedEvent({ sourceApp: 'any-project', event: 'task_failed' })),
    });

    await Bun.sleep(500);

    const unified = client.messages.find(
      (m: any) => m.type === 'unified_event' && m.data?.sourceApp === 'any-project'
    );
    expect(unified).toBeDefined();

    client.close();
  });

  test('subscribe acknowledgment is sent', async () => {
    const client = await connectWs({ sourceApp: 'ack-test' });
    await Bun.sleep(300);

    const ack = client.messages.find((m: any) => m.type === 'subscribed');
    expect(ack).toBeDefined();
    expect(ack.data.sourceApp).toBe('ack-test');

    client.close();
  });
});

describe('ENABLE_DASHBOARD flag', () => {
  test('start script defaults ENABLE_DASHBOARD to false', async () => {
    const script = await Bun.file(import.meta.dir + '/../../../scripts/start-system.sh').text();
    expect(script).toContain('ENABLE_DASHBOARD=${ENABLE_DASHBOARD:-false}');
    expect(script).toContain('if [ "$ENABLE_DASHBOARD" = "true" ]');
  });

  test('start script conditionally starts client', async () => {
    const script = await Bun.file(import.meta.dir + '/../../../scripts/start-system.sh').text();
    // When false, should print message about dashboard disabled
    expect(script).toContain('Dashboard disabled');
  });
});

describe('Auth on /api/events', () => {
  test('when API_TOKEN is not set, no auth required', async () => {
    const res = await fetch(`${BASE}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(makeUnifiedEvent()),
    });
    expect(res.status).toBe(200);
  });
});
