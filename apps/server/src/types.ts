// New interface for human-in-the-loop requests
export interface HumanInTheLoop {
  question: string;
  responseWebSocketUrl: string;
  type: 'question' | 'permission' | 'choice';
  choices?: string[]; // For multiple choice questions
  timeout?: number; // Optional timeout in seconds
  requiresResponse?: boolean; // Whether response is required or optional
}

// Response interface
export interface HumanInTheLoopResponse {
  response?: string;
  permission?: boolean;
  choice?: string; // Selected choice from options
  hookEvent: HookEvent;
  respondedAt: number;
  respondedBy?: string; // Optional user identifier
}

// Status tracking interface
export interface HumanInTheLoopStatus {
  status: 'pending' | 'responded' | 'timeout' | 'error';
  respondedAt?: number;
  response?: HumanInTheLoopResponse;
}

export interface HookEvent {
  id?: number;
  source_app: string;
  session_id: string;
  hook_event_type: string;
  payload: Record<string, any>;
  chat?: any[];
  summary?: string;
  timestamp?: number;
  model_name?: string;

  // NEW: Optional HITL data
  humanInTheLoop?: HumanInTheLoop;
  humanInTheLoopStatus?: HumanInTheLoopStatus;
}

export interface FilterOptions {
  source_apps: string[];
  session_ids: string[];
  hook_event_types: string[];
}

// ─── Unified Event Schema ────────────────────────────────

export type UnifiedEventType = 'hook' | 'task' | 'health' | 'learning';

export type TaskEventName =
  | 'task_started'
  | 'task_completed'
  | 'task_review_ready'
  | 'task_escalated'
  | 'task_done'
  | 'task_failed';

export type HealthEventName = 'health_alert' | 'engine_status';

export type LearningEventName = 'learning_promoted';

export type HookEventName =
  | 'SessionStart'
  | 'SessionEnd'
  | 'UserPromptSubmit'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PostToolUseFailure'
  | 'PermissionRequest'
  | 'Notification'
  | 'SubagentStart'
  | 'SubagentStop'
  | 'Stop'
  | 'PreCompact';

export type UnifiedEventName = HookEventName | TaskEventName | HealthEventName | LearningEventName;

export type UnifiedEventSource = 'cc-hooks' | 'archon-engine' | 'health-monitor';

export interface UnifiedEvent {
  id: string;                          // UUID
  type: UnifiedEventType;              // "hook" | "task" | "health" | "learning"
  event: string;                       // "PreToolUse" | "task_completed" | "health_alert" | ...
  source: UnifiedEventSource | string; // "cc-hooks" | "archon-engine" | "health-monitor"
  sourceApp: string;                   // "sesb-kms-project" | "leankit-virtual-office-v2"
  timestamp: string;                   // ISO-8601

  // Optional fields depending on type
  agentId?: string;                    // CC hook events (source_app:session_id)
  taskId?: string;                     // Task events
  runId?: string;                      // CC session ID

  data: Record<string, any>;           // Event-specific payload
  // Hook: { tool_name, tool_input, tool_output, summary }
  // Task: { status, result, review, transition }
  // Health: { metric, value, threshold, severity, suggestion }
  // Learning: { description, type, area, recurrence_count }
}

/** Map a HookEvent to UnifiedEvent (backward compatible) */
export function hookEventToUnified(hook: HookEvent): UnifiedEvent {
  return {
    id: String(hook.id ?? crypto.randomUUID()),
    type: 'hook',
    event: hook.hook_event_type,
    source: 'cc-hooks',
    sourceApp: hook.source_app,
    timestamp: new Date(hook.timestamp ?? Date.now()).toISOString(),
    agentId: `${hook.source_app}:${hook.session_id.slice(0, 8)}`,
    runId: hook.session_id,
    data: {
      ...hook.payload,
      summary: hook.summary,
      chat: hook.chat,
      model_name: hook.model_name,
      humanInTheLoop: hook.humanInTheLoop,
      humanInTheLoopStatus: hook.humanInTheLoopStatus,
    },
  };
}

// Valid task event names for validation
export const TASK_EVENT_NAMES: readonly string[] = [
  'task_started',
  'task_completed',
  'task_review_ready',
  'task_escalated',
  'task_done',
  'task_failed',
] as const;

export const HEALTH_EVENT_NAMES: readonly string[] = [
  'health_alert',
  'engine_status',
] as const;

export const LEARNING_EVENT_NAMES: readonly string[] = [
  'learning_promoted',
] as const;

export const ALL_UNIFIED_EVENT_NAMES: readonly string[] = [
  ...TASK_EVENT_NAMES,
  ...HEALTH_EVENT_NAMES,
  ...LEARNING_EVENT_NAMES,
] as const;

/** Validate a UnifiedEvent has required fields */
export function validateUnifiedEvent(event: any): { valid: boolean; error?: string } {
  if (!event || typeof event !== 'object') {
    return { valid: false, error: 'Event must be an object' };
  }
  if (!event.type || typeof event.type !== 'string') {
    return { valid: false, error: 'Missing or invalid "type" field' };
  }
  if (!['hook', 'task', 'health', 'learning'].includes(event.type)) {
    return { valid: false, error: `Invalid type: "${event.type}". Must be hook|task|health|learning` };
  }
  if (!event.event || typeof event.event !== 'string') {
    return { valid: false, error: 'Missing or invalid "event" field' };
  }
  if (!event.source || typeof event.source !== 'string') {
    return { valid: false, error: 'Missing or invalid "source" field' };
  }
  if (!event.sourceApp || typeof event.sourceApp !== 'string') {
    return { valid: false, error: 'Missing or invalid "sourceApp" field' };
  }
  if (!event.data || typeof event.data !== 'object') {
    return { valid: false, error: 'Missing or invalid "data" field' };
  }
  return { valid: true };
}

// ─── WebSocket Client Subscription ──────────────────────

export interface ClientSubscription {
  sourceApp?: string;  // Filter by sourceApp
}

// Theme-related interfaces for server-side storage and API
export interface ThemeColors {
  primary: string;
  primaryHover: string;
  primaryLight: string;
  primaryDark: string;
  bgPrimary: string;
  bgSecondary: string;
  bgTertiary: string;
  bgQuaternary: string;
  textPrimary: string;
  textSecondary: string;
  textTertiary: string;
  textQuaternary: string;
  borderPrimary: string;
  borderSecondary: string;
  borderTertiary: string;
  accentSuccess: string;
  accentWarning: string;
  accentError: string;
  accentInfo: string;
  shadow: string;
  shadowLg: string;
  hoverBg: string;
  activeBg: string;
  focusRing: string;
}

export interface Theme {
  id: string;
  name: string;
  displayName: string;
  description?: string;
  colors: ThemeColors;
  isPublic: boolean;
  authorId?: string;
  authorName?: string;
  createdAt: number;
  updatedAt: number;
  tags: string[];
  downloadCount?: number;
  rating?: number;
  ratingCount?: number;
}

export interface ThemeSearchQuery {
  query?: string;
  tags?: string[];
  authorId?: string;
  isPublic?: boolean;
  sortBy?: 'name' | 'created' | 'updated' | 'downloads' | 'rating';
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export interface ThemeShare {
  id: string;
  themeId: string;
  shareToken: string;
  expiresAt?: number;
  isPublic: boolean;
  allowedUsers: string[];
  createdAt: number;
  accessCount: number;
}

export interface ThemeRating {
  id: string;
  themeId: string;
  userId: string;
  rating: number; // 1-5
  comment?: string;
  createdAt: number;
}

export interface ThemeValidationError {
  field: string;
  message: string;
  code: string;
}

export interface ApiResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
  validationErrors?: ThemeValidationError[];
}