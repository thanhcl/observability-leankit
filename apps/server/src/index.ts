import { initDatabase, insertEvent, getFilterOptions, getRecentEvents, updateEventHITLResponse } from './db';
import type { HookEvent, HumanInTheLoopResponse, UnifiedEvent, ClientSubscription } from './types';
import { hookEventToUnified, validateUnifiedEvent } from './types';
import {
  createTheme,
  updateThemeById,
  getThemeById,
  searchThemes,
  deleteThemeById,
  exportThemeById,
  importTheme,
  getThemeStats
} from './theme';

// Initialize database
initDatabase();

// ─── In-Memory Event Buffer ────────────────────────────────
// Stores last 500 unified events for reconnection catch-up
const EVENT_BUFFER_SIZE = 500;
const eventBuffer: UnifiedEvent[] = [];

function addToEventBuffer(event: UnifiedEvent): void {
  eventBuffer.push(event);
  if (eventBuffer.length > EVENT_BUFFER_SIZE) {
    eventBuffer.shift();
  }
}

// ─── WebSocket Client Management ───────────────────────────
// Map from ws -> subscription filter
const wsClients = new Map<any, ClientSubscription>();

/** Check if client should receive this event based on its subscription */
function shouldClientReceive(subscription: ClientSubscription, event: UnifiedEvent): boolean {
  if (!subscription.sourceApp) return true; // No filter = receive all
  return event.sourceApp === subscription.sourceApp;
}

/** Broadcast a unified event to all subscribed WebSocket clients */
function broadcastUnifiedEvent(event: UnifiedEvent): void {
  addToEventBuffer(event);
  const message = JSON.stringify({ type: 'unified_event', data: event });
  wsClients.forEach((subscription, client) => {
    if (!shouldClientReceive(subscription, event)) return;
    try {
      client.send(message);
    } catch {
      wsClients.delete(client);
    }
  });
}

/** Broadcast a legacy hook event to all WebSocket clients (backward compat) */
function broadcastHookEvent(savedEvent: HookEvent): void {
  // Broadcast in legacy format
  const legacyMessage = JSON.stringify({ type: 'event', data: savedEvent });
  wsClients.forEach((_subscription, client) => {
    try {
      client.send(legacyMessage);
    } catch {
      wsClients.delete(client);
    }
  });

  // Also broadcast as unified event (for new consumers)
  const unified = hookEventToUnified(savedEvent);
  broadcastUnifiedEvent(unified);
}

// ─── Auth Helper ───────────────────────────────────────────
const API_TOKEN = process.env.API_TOKEN || ''; // Empty = no auth required

function checkAuth(req: Request, headers: Record<string, string>): Response | null {
  if (!API_TOKEN) return null; // No auth configured
  const authHeader = req.headers.get('Authorization');
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (token !== API_TOKEN) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
  }
  return null;
}

// ─── HITL WebSocket Helper ─────────────────────────────────
async function sendResponseToAgent(
  wsUrl: string,
  response: HumanInTheLoopResponse
): Promise<void> {
  console.log(`[HITL] Connecting to agent WebSocket: ${wsUrl}`);

  return new Promise((resolve, reject) => {
    let ws: WebSocket | null = null;
    let isResolved = false;

    const cleanup = () => {
      if (ws) {
        try {
          ws.close();
        } catch (e) {
          // Ignore close errors
        }
      }
    };

    try {
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        if (isResolved) return;
        console.log('[HITL] WebSocket connection opened, sending response...');

        try {
          ws!.send(JSON.stringify(response));
          console.log('[HITL] Response sent successfully');

          setTimeout(() => {
            cleanup();
            if (!isResolved) {
              isResolved = true;
              resolve();
            }
          }, 500);
        } catch (error) {
          console.error('[HITL] Error sending message:', error);
          cleanup();
          if (!isResolved) {
            isResolved = true;
            reject(error);
          }
        }
      };

      ws.onerror = (error) => {
        console.error('[HITL] WebSocket error:', error);
        cleanup();
        if (!isResolved) {
          isResolved = true;
          reject(error);
        }
      };

      ws.onclose = () => {
        console.log('[HITL] WebSocket connection closed');
      };

      setTimeout(() => {
        if (!isResolved) {
          console.error('[HITL] Timeout sending response to agent');
          cleanup();
          isResolved = true;
          reject(new Error('Timeout sending response to agent'));
        }
      }, 5000);

    } catch (error) {
      console.error('[HITL] Error creating WebSocket:', error);
      cleanup();
      if (!isResolved) {
        isResolved = true;
        reject(error);
      }
    }
  });
}

// ─── Server ────────────────────────────────────────────────
const server = Bun.serve({
  port: parseInt(process.env.SERVER_PORT || '4000'),

  async fetch(req: Request) {
    const url = new URL(req.url);

    // Handle CORS
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };

    // Handle preflight
    if (req.method === 'OPTIONS') {
      return new Response(null, { headers });
    }

    // ─── POST /events — Legacy CC hook events ──────────────
    if (url.pathname === '/events' && req.method === 'POST') {
      try {
        const event = await req.json() as HookEvent;

        if (!event.source_app || !event.session_id || !event.hook_event_type || !event.payload) {
          return new Response(JSON.stringify({ error: 'Missing required fields' }), {
            status: 400,
            headers: { ...headers, 'Content-Type': 'application/json' }
          });
        }

        const savedEvent = insertEvent(event);
        broadcastHookEvent(savedEvent);

        return new Response(JSON.stringify(savedEvent), {
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      } catch (error) {
        console.error('Error processing event:', error);
        return new Response(JSON.stringify({ error: 'Invalid request' }), {
          status: 400,
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      }
    }

    // ─── POST /api/events — Unified event endpoint (O-3) ───
    if (url.pathname === '/api/events' && req.method === 'POST') {
      const authError = checkAuth(req, headers);
      if (authError) return authError;

      try {
        const body = await req.json();
        const events: any[] = Array.isArray(body) ? body : [body];
        let received = 0;

        for (const raw of events) {
          // Assign ID and timestamp if missing
          if (!raw.id) raw.id = crypto.randomUUID();
          if (!raw.timestamp) raw.timestamp = new Date().toISOString();

          const validation = validateUnifiedEvent(raw);
          if (!validation.valid) {
            console.warn(`[/api/events] Skipping invalid event: ${validation.error}`);
            continue;
          }

          const event = raw as UnifiedEvent;
          broadcastUnifiedEvent(event);
          received++;
        }

        return new Response(JSON.stringify({ received }), {
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      } catch (error) {
        console.error('Error processing /api/events:', error);
        return new Response(JSON.stringify({ error: 'Invalid request body' }), {
          status: 400,
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      }
    }

    // ─── GET /events/filter-options ────────────────────────
    if (url.pathname === '/events/filter-options' && req.method === 'GET') {
      const options = getFilterOptions();
      return new Response(JSON.stringify(options), {
        headers: { ...headers, 'Content-Type': 'application/json' }
      });
    }

    // ─── GET /events/recent ────────────────────────────────
    if (url.pathname === '/events/recent' && req.method === 'GET') {
      const limit = parseInt(url.searchParams.get('limit') || '300');
      const events = getRecentEvents(limit);
      return new Response(JSON.stringify(events), {
        headers: { ...headers, 'Content-Type': 'application/json' }
      });
    }

    // ─── POST /events/:id/respond — HITL ───────────────────
    if (url.pathname.match(/^\/events\/\d+\/respond$/) && req.method === 'POST') {
      const id = parseInt(url.pathname.split('/')[2]);

      try {
        const response = await req.json() as HumanInTheLoopResponse;
        response.respondedAt = Date.now();

        const updatedEvent = updateEventHITLResponse(id, response);

        if (!updatedEvent) {
          return new Response(JSON.stringify({ error: 'Event not found' }), {
            status: 404,
            headers: { ...headers, 'Content-Type': 'application/json' }
          });
        }

        if (updatedEvent.humanInTheLoop?.responseWebSocketUrl) {
          try {
            await sendResponseToAgent(
              updatedEvent.humanInTheLoop.responseWebSocketUrl,
              response
            );
          } catch (error) {
            console.error('Failed to send response to agent:', error);
          }
        }

        const message = JSON.stringify({ type: 'event', data: updatedEvent });
        wsClients.forEach((_sub, client) => {
          try {
            client.send(message);
          } catch {
            wsClients.delete(client);
          }
        });

        return new Response(JSON.stringify(updatedEvent), {
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      } catch (error) {
        console.error('Error processing HITL response:', error);
        return new Response(JSON.stringify({ error: 'Invalid request' }), {
          status: 400,
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      }
    }

    // ─── Theme API endpoints ───────────────────────────────

    if (url.pathname === '/api/themes' && req.method === 'POST') {
      try {
        const themeData = await req.json();
        const result = await createTheme(themeData);

        const status = result.success ? 201 : 400;
        return new Response(JSON.stringify(result), {
          status,
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      } catch (error) {
        console.error('Error creating theme:', error);
        return new Response(JSON.stringify({
          success: false,
          error: 'Invalid request body'
        }), {
          status: 400,
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      }
    }

    if (url.pathname === '/api/themes' && req.method === 'GET') {
      const query = {
        query: url.searchParams.get('query') || undefined,
        isPublic: url.searchParams.get('isPublic') ? url.searchParams.get('isPublic') === 'true' : undefined,
        authorId: url.searchParams.get('authorId') || undefined,
        sortBy: url.searchParams.get('sortBy') as any || undefined,
        sortOrder: url.searchParams.get('sortOrder') as any || undefined,
        limit: url.searchParams.get('limit') ? parseInt(url.searchParams.get('limit')!) : undefined,
        offset: url.searchParams.get('offset') ? parseInt(url.searchParams.get('offset')!) : undefined,
      };

      const result = await searchThemes(query);
      return new Response(JSON.stringify(result), {
        headers: { ...headers, 'Content-Type': 'application/json' }
      });
    }

    if (url.pathname.startsWith('/api/themes/') && req.method === 'GET') {
      // Check for export first
      if (url.pathname.match(/^\/api\/themes\/[^\/]+\/export$/)) {
        const id = url.pathname.split('/')[3]!;

        const result = await exportThemeById(id);
        if (!result.success) {
          const status = result.error?.includes('not found') ? 404 : 400;
          return new Response(JSON.stringify(result), {
            status,
            headers: { ...headers, 'Content-Type': 'application/json' }
          });
        }

        return new Response(JSON.stringify(result.data), {
          headers: {
            ...headers,
            'Content-Type': 'application/json',
            'Content-Disposition': `attachment; filename="${result.data.theme.name}.json"`
          }
        });
      }

      const id = url.pathname.split('/')[3];
      if (!id) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Theme ID is required'
        }), {
          status: 400,
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      }

      const result = await getThemeById(id);
      const status = result.success ? 200 : 404;
      return new Response(JSON.stringify(result), {
        status,
        headers: { ...headers, 'Content-Type': 'application/json' }
      });
    }

    if (url.pathname.startsWith('/api/themes/') && req.method === 'PUT') {
      const id = url.pathname.split('/')[3];
      if (!id) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Theme ID is required'
        }), {
          status: 400,
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      }

      try {
        const updates = await req.json();
        const result = await updateThemeById(id, updates);

        const status = result.success ? 200 : 400;
        return new Response(JSON.stringify(result), {
          status,
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      } catch (error) {
        console.error('Error updating theme:', error);
        return new Response(JSON.stringify({
          success: false,
          error: 'Invalid request body'
        }), {
          status: 400,
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      }
    }

    if (url.pathname.startsWith('/api/themes/') && req.method === 'DELETE') {
      const id = url.pathname.split('/')[3];
      if (!id) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Theme ID is required'
        }), {
          status: 400,
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      }

      const authorId = url.searchParams.get('authorId');
      const result = await deleteThemeById(id, authorId || undefined);

      const status = result.success ? 200 : (result.error?.includes('not found') ? 404 : 403);
      return new Response(JSON.stringify(result), {
        status,
        headers: { ...headers, 'Content-Type': 'application/json' }
      });
    }

    if (url.pathname === '/api/themes/import' && req.method === 'POST') {
      try {
        const importData = await req.json();
        const authorId = url.searchParams.get('authorId');

        const result = await importTheme(importData, authorId || undefined);

        const status = result.success ? 201 : 400;
        return new Response(JSON.stringify(result), {
          status,
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      } catch (error) {
        console.error('Error importing theme:', error);
        return new Response(JSON.stringify({
          success: false,
          error: 'Invalid import data'
        }), {
          status: 400,
          headers: { ...headers, 'Content-Type': 'application/json' }
        });
      }
    }

    if (url.pathname === '/api/themes/stats' && req.method === 'GET') {
      const result = await getThemeStats();
      return new Response(JSON.stringify(result), {
        headers: { ...headers, 'Content-Type': 'application/json' }
      });
    }

    // ─── WebSocket upgrade ─────────────────────────────────
    if (url.pathname === '/stream') {
      const success = server.upgrade(req);
      if (success) {
        return undefined;
      }
    }

    // Default response
    return new Response('Multi-Agent Observability Server', {
      headers: { ...headers, 'Content-Type': 'text/plain' }
    });
  },

  websocket: {
    open(ws) {
      console.log('WebSocket client connected');
      wsClients.set(ws, {}); // Default: no filter

      // Send recent DB events (legacy format) on connection
      const events = getRecentEvents(300);
      ws.send(JSON.stringify({ type: 'initial', data: events }));

      // Send buffered unified events (last 100) for reconnection catch-up
      const catchUp = eventBuffer.slice(-100);
      if (catchUp.length > 0) {
        ws.send(JSON.stringify({ type: 'initial_unified', data: catchUp }));
      }
    },

    message(ws, message) {
      try {
        const parsed = JSON.parse(String(message));

        // Handle subscription filter
        if (parsed.action === 'subscribe') {
          const subscription: ClientSubscription = {};
          if (parsed.sourceApp && typeof parsed.sourceApp === 'string') {
            subscription.sourceApp = parsed.sourceApp;
          }
          wsClients.set(ws, subscription);
          console.log(`[WS] Client subscribed: sourceApp=${subscription.sourceApp || '*'}`);

          // Acknowledge subscription
          ws.send(JSON.stringify({
            type: 'subscribed',
            data: { sourceApp: subscription.sourceApp || null }
          }));
          return;
        }

        // Handle unsubscribe (reset to all)
        if (parsed.action === 'unsubscribe') {
          wsClients.set(ws, {});
          console.log('[WS] Client unsubscribed (receiving all events)');
          ws.send(JSON.stringify({ type: 'subscribed', data: { sourceApp: null } }));
          return;
        }
      } catch {
        // Not JSON or malformed — ignore
      }
      console.log('Received message:', message);
    },

    close(ws) {
      console.log('WebSocket client disconnected');
      wsClients.delete(ws);
    }
  }
});

console.log(`Server running on http://localhost:${server.port}`);
console.log(`WebSocket endpoint: ws://localhost:${server.port}/stream`);
console.log(`POST hook events to: http://localhost:${server.port}/events`);
console.log(`POST unified events to: http://localhost:${server.port}/api/events`);

export { server, eventBuffer, wsClients, broadcastUnifiedEvent, broadcastHookEvent };
