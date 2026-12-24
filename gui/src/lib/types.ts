export type Role = "implementer" | "reviewer";
export const ROLES: Role[] = ["implementer", "reviewer"];

export interface RoleChoice {
  provider: string | null;
  model: string | null;
  effort: string | null;
}

export type Status = "in_progress" | "interrupted" | "completed" | "aborted";

// A chat uses a single agent. Each chat turn ends with one outcome.
export type ChatOutcome = "replied" | "interrupted" | "failed";

// Legacy choices for Chat and Task. Brainstorm uses panel.members instead.
export interface Roles {
  implementer: RoleChoice;
  reviewer: RoleChoice | null;
}

export interface WorkerStatus {
  panel_activity?: Record<string, string>;
  command_token?: string | null;
  supports_steer?: boolean;
  can_steer?: boolean;
  steer_target?: string | null;
  alive: boolean;
  busy: boolean;
  pending_request: RequestEvent | null;
  // Larger is newer. A client keeps the status with the largest version.
  version?: number;
}

export interface ConversationName {
  id: string;
  name?: string | null;
  name_revision?: number;
}

export interface Summary extends ConversationName {
  mode?: ConversationMode;
  panel?: PanelState;
  panel_status?: Pick<PanelState, "run" | "revision" | "phase" | "reason"> & {
    waiting: string | null;
    working: string[];
  };
  task: string;
  workspace: string;
  status: Status;
  next_role: Role | null;
  turn_number: number;
  turn_phase: string | null;
  current_role: Role | null;
  roles: Roles;
  yolo: boolean;
  // null for a chat: a chat has no review limit.
  max_reviews: number | null;
  accepted_turns: { turn_number: number; role: Role }[];
  completion_reason: string | null;
  pending_review_limit_decision: boolean;
  created_at: string;
  updated_at: string;
  incomplete: boolean;
  review_count: number;
  blockers: boolean | null;
  directory: string;
  // True while the conversation has no reviewer.
  chat: boolean;
  // True for a conversation that started as a chat, also after a reviewer was added.
  chat_origin: boolean;
  // True once the conversation has paused its reviewer to enter chat mode.
  has_task_to_chat?: boolean;
  // Prior reviewer choice while paused in chat mode.
  suspended_reviewer?: RoleChoice | null;
  // Whether each role has a saved provider session identifier on disk.
  has_saved_session?: { implementer: boolean; reviewer: boolean };
  // Latest unrecovered saved-session resume error per role, or null.
  resume_error?: { implementer: string | null; reviewer: string | null };
  chat_turn_count: number;
  chat_running: boolean;
  last_chat_outcome: ChatOutcome | null;
  last_chat_run?: { number: number; provider: string; model: string | null };
  worker?: WorkerStatus;
}

export interface ChatSteer {
  steer_id: string;
  index: number;
  text: string;
  status: "queued" | "applied" | "not_sent" | "unknown";
  reason?: string;
  sent_at?: string;
  applied_at?: string;
}

export interface TaskSteer extends ChatSteer {
  task_role: Role;
  number: number;
}

export interface SteerResult {
  steer_id: string;
  disposition: "accepted" | "not_sent";
  refresh?: boolean;
  reason?: string;
}

// One saved chat turn. `reply` is null when mash saved no reply file.
export interface ChatTurn {
  provider?: string;
  model?: string | null;
  steer_id?: string;
  steers?: ChatSteer[];
  number: number;
  after_turn_number?: number;
  message: string;
  reply: string | null;
  outcome: ChatOutcome | null;
  started_at: string;
  ended_at: string | null;
}

// The record of the reviewer addition of a chat.
export interface Conversion {
  time: string;
  chat_turns: number;
  text: string;
  reviewer: RoleChoice;
}

// One saved mode transition between task mode and chat mode (schema 3).
export interface ModeTransition {
  number: number;
  kind: "task_to_chat" | "chat_to_task";
  time: string;
  after_turn_number: number;
  after_chat_turn: number;
  paused_reviewer?: RoleChoice | null;
  previous_status?: Status | null;
  previous_completion_reason?: string | null;
  previous_turn_phase?: string | null;
  previous_role?: Role | null;
  previous_max_reviews?: number | null;
  reviewer?: RoleChoice | null;
  resume_planned?: boolean;
  reviews?: number;
  max_reviews?: number;
  text?: string;
}

// One saved follow-up that continued a completed conversation (`/reopen`).
export interface Reopening {
  time: string;
  turn_number: number;
  completion_reason: string | null;
  review_count: number;
  max_reviews: number;
  text: string;
}

export interface AcceptedLog {
  turn_number: number;
  role: Role;
  path: string;
  text: string;
}

export interface AskUserQuestion {
  id?: string;
  header?: string;
  question: string;
  text?: string;
  options?: string[];
  multi_select?: boolean;
}

export interface AskUserRecord {
  role: Role;
  questions: AskUserQuestion[];
  answers: unknown[];
  turn_number?: number | null;
  chat_turn_number?: number | null;
  time?: string;
  request_id?: number;
}

export interface Detail extends Summary {
  task_steers?: TaskSteer[];
  events: MashEvent[];
  logs: AcceptedLog[];
  user_instructions: { role: string; text: string }[];
  ask_user_history: AskUserRecord[];
  chat_turns: ChatTurn[];
  conversions: Conversion[];
  reopenings?: Reopening[];
  mode_transitions?: ModeTransition[];
}

export interface QuestionItem {
  header: string;
  text: string;
  options: string[];
  multi: boolean;
  other: boolean;
  // A form adds the typed answer to the selected options (OpenCode multiple choice).
  other_adds?: boolean;
  hints: string[];
  value: string;
  error: string | null;
}

interface RequestBase {
  type: "request";
  id: number;
}
export type RequestEvent = RequestBase &
  (
    | { kind: "ask"; prompt: string }
    | { kind: "choose"; prompt: string; choices: string[]; actions?: string[]; cancel: boolean; form_request_id?: number }
    | { kind: "permission"; role: Role; provider: string; lines: string[]; choices: string[]; scopes?: string[] }
    | { kind: "questions"; role: Role; provider: string; form: boolean; message: string; items: QuestionItem[]; form_request_id?: number; retry_of?: number }
  );

export type MashEvent = { seq?: number } & (
  | { type: "note"; text: string; form_request_id?: number }
  | { type: "error"; text: string }
  | { type: "activity"; role: Role; text: string; tool_id?: string }
  | { type: "stream"; role: Role; kind: "Agent" | "Reasoning" | "Tool output" | string; text: string; final?: boolean; tool_id?: string }
  | { type: "stream_end" }
  // `restored` is set only by the GUI, for a turn that has an accepted log but no saved timeline.
  // `chat` is true for a chat turn. Chat turns have their own numbers.
  | { type: "turn"; role: Role; provider: string; model: string | null; number: number; record: string; restored?: boolean; chat?: boolean }
  // The user message of a chat turn.
  | { type: "message"; number: number; text: string; steer_id?: string }
  | ({ type: "steer"; number: number; task_role?: Role } & ChatSteer)
  | { type: "steer_status"; number: number; task_role?: Role; steer_id: string; status: Exclude<ChatSteer["status"], "queued"> | "promoted"; reason?: string; destination?: number }
  // Saved user instructions for the next turn of a role, or a note for both roles.
  | { type: "instructions"; role: "implementer" | "reviewer" | "both"; text: string }
  // Follow-up instructions that continued a completed conversation.
  // `restored` is set only by the GUI, from saved `reopenings` when the journal has no `reopen` event.
  | { type: "reopen"; number: number; turn_number: number; text: string; reviews?: number; max_reviews?: number; restored?: boolean }
  // A mode transition between task mode and chat mode (`task_to_chat` or `chat_to_task`).
  // `restored` is set only by the GUI, from saved `mode_transitions` when the journal has no `mode_change` event.
  | {
      type: "mode_change";
      number: number;
      kind: "task_to_chat" | "chat_to_task";
      after_turn_number: number;
      after_chat_turn: number;
      previous_status?: Status | null;
      reviews?: number;
      max_reviews?: number;
      resume_planned?: boolean;
      text?: string;
      restored?: boolean;
    }
  | { type: "log"; role: Role; path: string; text: string }
  | RequestEvent
  | { type: "request_closed"; id: number; cancelled: boolean }
  | { type: "answered"; text: string; request_id?: number; answers?: string[]; action?: "decline" | "cancel" }
  | { type: "debug"; text: string }
);

export interface Project {
  path: string;
  name: string;
  exists: boolean;
  // A pinned project is at the top of the sidebar. Only the GUI uses this.
  pinned: boolean;
  // Identifiers of conversations that the sidebar hides. Only the GUI uses this.
  hidden: string[];
  // Identifiers of favorite conversations in the sidebar. Only the GUI uses this.
  favorites: string[];
}

export interface ProbeResult {
  provider: string;
  command: string;
  available: boolean;
  relay: boolean;
  // False when an update of the provider does not correct the relay problem.
  update_required?: boolean;
  detail: string;
}

export type UsageStatus = "ok" | "empty" | "unsupported" | "unavailable" | "error";

export interface UsageWindow {
  label: string;
  used_percent: number;
  resets_at: number | null;
  resets_text: string | null;
}

export interface ProviderUsage {
  provider: string;
  status: UsageStatus;
  plan: string | null;
  windows: UsageWindow[];
  detail: string | null;
  checked_at: string;
}

export interface EffortOptions {
  levels: string[] | null;
  default: string | null;
  reason: string;
}

export interface Catalog {
  default: string | null;
  choices: { value: string; label: string }[];
  efforts: Record<string, EffortOptions>;
  resolved?: Record<string, string>;
  error: string | null;
}

export type FileLinkHandler = "finder" | "vscode" | "cursor" | "zed" | "windsurf" | "sublime" | "copy";
export type TaskOutputMode = "focused" | "compact" | "verbose";
export type SpeechProvider = "none" | "apple_speech" | "azure_mai";

export type AzureMaiModel = "MAI-Transcribe-2.5" | "MAI-Transcribe-2-Streaming";

export interface SpeechProfile {
  endpoint: string;
  has_api_key: boolean;
  deployment?: string;
}

export interface SpeechProfileSavePatch {
  endpoint?: string;
  api_key?: string;
  deployment?: string;
}

export interface SpeechPreferences {
  provider: SpeechProvider;
  endpoint: string;
  model: string | null;
  deployment?: string;
  has_api_key: boolean;
  profiles?: Record<AzureMaiModel, SpeechProfile>;
}

export interface SpeechSavePatch {
  provider?: SpeechProvider;
  endpoint?: string;
  model?: string | null;
  deployment?: string;
  api_key?: string;
  profiles?: Partial<Record<AzureMaiModel, SpeechProfileSavePatch>>;
}

export type ConversationMode = "chat" | "brainstorm" | "task";
export interface PanelConfig {
  members: RoleChoice[];
  rounds: number;
  independent: boolean;
  length: string;
  limit?: number;
}
export interface PanelState {
  rounds: number;
  seq: number;
  run: number;
  revision: number;
  round: number;
  limit: number;
  reason: string;
  phase: "idle" | "running" | "paused";
  remaining: number;
  next?: string;
  opening: boolean;
  preview?: { id: string; member: string; lost: number; held: boolean; messages: number[] };
  members: Record<string, { status: string; choice: RoleChoice; resolved_model?: string }>;
  turns: {
    id: number;
    name: string;
    attempt: string;
    resolved_model?: string;
    round: number;
    state: string;
    opening_reply?: string | null;
    finished_at?: string;
    pass_after?: number;
    error?: string;
    notice?: string;
    targets?: string[];
    messages: number[];
  }[];
  entries: {
    id: number;
    time?: string;
    name: string;
    text: string;
    kind: string;
    turn: number | null;
    targets?: string[];
    delivery?: string;
    in_turn?: boolean;
    cancelled?: string[];
  }[];
}

export interface Defaults {
  default_mode: ConversationMode;
  brainstorm?: PanelConfig;
  brainstorm_yolo?: boolean;
  chat_agent: RoleChoice;
  chat_yolo: boolean;
  roles: Roles;
  max_reviews: number;
  yolo: boolean;
  completion_chime: boolean;
  input_chime: boolean;
  file_link_handler: FileLinkHandler;
  task_output_mode: TaskOutputMode;
  search_sources: SearchSource[];
  search_include_hidden: boolean;
  speech: SpeechPreferences;
}

export interface DefaultsSavePatch extends Omit<Partial<Defaults>, "speech"> {
  speech?: SpeechSavePatch;
}

export interface SpeechTranscribeResult {
  text: string;
  provider: SpeechProvider;
  model: string;
}

export interface SpeechStreamStartResult {
  stream_id: string;
  provider: SpeechProvider;
  model: string;
  sample_rate: number;
}

export type SearchSource =
  | "task"
  | "follow_ups"
  | "agent_responses"
  | "implementer_logs"
  | "reviewer_logs"
  | "questions_answers"
  | "reasoning";

export interface SearchSnippet {
  source: SearchSource;
  label: string;
  turn_number: number | null;
  anchor: string | null;
  text: string;
  highlights: [number, number][];
  count: number;
}

export interface TaskSearchHit {
  summary: Summary;
  hidden: boolean;
  score: number;
  total_matches: number;
  matched_sources: SearchSource[];
  matches: SearchSnippet[];
}

export interface TaskSearchResponse {
  query: string;
  terms: string[];
  sources: SearchSource[];
  include_hidden: boolean;
  total_conversations: number;
  hidden_excluded: number;
  total_results: number;
  truncated: boolean;
  results: TaskSearchHit[];
}
