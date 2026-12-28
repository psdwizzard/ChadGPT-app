// The one contract between ChadGPT's main-process modules and its UI.
// Backend modules implement slices of `ChadApi`; the UI calls them through `api.<name>()`
// and listens with `onChadEvent`. Change this file only together with every user of it.
import type { SyncTarget } from './types';

// ---- brains (the AI CLIs) ------------------------------------------------------------------

/** `chatgpt` runs the Codex CLI signed in with ChatGPT; `claude` runs the Claude Code CLI. */
export type BrainId = 'chatgpt' | 'claude';

export type BrainStatus = {
  id: BrainId;
  installed: boolean;
  version?: string;
  signedIn: boolean;
  /** Email or plan, when the CLI reports it. */
  account?: string;
};

/** How long a model thinks before answering. Both providers use these names; their other modes are not offered. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = typeof EFFORTS[number];

export type BrainModel = {
  id: string; brain: BrainId; label: string; contextTokens?: number;
  /** The one used when a chat names no model. */
  isDefault?: boolean;
  /** Levels this model accepts, lowest first. Empty when it has none. */
  efforts: Effort[];
  /** Used when a chat names no level. Claude doesn't say. */
  defaultEffort?: Effort;
};

/** What a chat turn sends to a brain. Implemented in electron/agent, called by electron/story. */
export type BrainTurn = {
  brain: BrainId;
  model?: string;
  effort?: Effort;
  /** Provider thread to resume, or null to start a new one. */
  threadId: string | null;
  /** Standing instructions: who Chad is, how to use the story tools, the story brief. */
  instructions: string;
  prompt: string;
  /** Absolute paths of attached images. */
  images: string[];
  /** The only MCP server the brain may use. It carries the story tools and the fal tools. */
  mcp: { url: string; token: string };
  signal: AbortSignal;
};

export type BrainEvent =
  | { type: 'thread'; threadId: string }
  /** Text to append to the reply. */
  | { type: 'delta'; text: string }
  | { type: 'activity'; id: string; label: string; status: 'running' | 'done' | 'error' }
  /** Tokens now in the provider's context, used to decide when to compact. */
  | { type: 'usage'; contextTokens: number; contextWindow?: number }
  /** The provider compacted the thread by itself. */
  | { type: 'compacted' }
  /** The saved thread no longer exists: the caller retries with threadId null. */
  | { type: 'thread-lost' }
  | { type: 'error'; message: string; kind: 'auth' | 'limit' | 'other' }
  | { type: 'done' };

export interface BrainRunner {
  /** Always ends with exactly one `done`, `error` or `thread-lost`. */
  run(turn: BrainTurn): AsyncIterable<BrainEvent>;
}

// ---- chats ---------------------------------------------------------------------------------

/** Stored in the story repo at .gitscribe/chats/<id>/chat.json */
export type ChatInfo = {
  id: string;
  title: string;
  /** Epoch ms. */
  createdAt: number;
  updatedAt: number;
  brain: BrainId;
  model?: string;
  effort?: Effort;
  archived?: boolean;
};

/** A passage highlighted in the book and sent along with a message. */
export type PassageRef = {
  path: string;
  docId: string;
  title: string;
  /** Highlighted text as the writer sees it. */
  text: string;
  /** Up to 400 characters on each side, to locate the passage when its text repeats. */
  before: string;
  after: string;
};

export type Attachment = { name: string; /** Project-relative path under assets/. */ path: string; mime: string };

/** A change Chad made to the story, shown as a card with Undo. */
export type StoryChange = {
  id: string;
  kind: 'created' | 'edited' | 'filed' | 'media' | 'clipped';
  path: string;
  title: string;
  docType: string;
  /** Short, plain: "Added why Ted left home". */
  summary: string;
  /** `idea` = Chad's own guess, waiting for the writer to accept it. */
  certainty: 'canon' | 'idea';
  undone?: boolean;
};

/** One line of .gitscribe/chats/<id>/messages.jsonl. A later line with the same id replaces it. */
export type ChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
  status: 'streaming' | 'done' | 'stopped' | 'error';
  error?: string;
  passage?: PassageRef;
  attachments?: Attachment[];
  changes?: StoryChange[];
};

/** The background agent that files what was said and written. `left` counts pages and conversations waiting. */
export type FilingStatus = { active: boolean; label: string; left: number; error?: string };

export type SendInput = { chatId: string; text: string; passage?: PassageRef; attachments?: Attachment[] };

export type ChatHit = { chatId: string; chatTitle: string; messageId: string; role: 'user' | 'assistant'; snippet: string; createdAt: number };

// ---- fal -----------------------------------------------------------------------------------

export type FalStatus = { connected: boolean; account?: string };

/** Shown before any fal call that costs money. */
/** `chat` and `all` also stop asking, for that chat or everywhere, until the writer turns asking back on. */
export type SpendAnswer = 'deny' | 'once' | 'chat' | 'all';
export type SpendRequest = { id: string; chatId: string; title: string; model: string; /** Undefined when fal gives no price. */ priceUsd?: number };

// ---- voice ---------------------------------------------------------------------------------

export type VoiceStatus = { state: 'missing' | 'stopped' | 'starting' | 'ready' | 'error'; message?: string; canClone: boolean };
export type Voice = { id: string; name: string; builtIn: boolean };

// ---- GitHub and the clipper ----------------------------------------------------------------

export type DeviceCode = { userCode: string; verificationUrl: string; expiresAt: number };
export type GitHubStatus = {
  configured: boolean;
  signedIn: boolean;
  login?: string;
  /** Username of a GitHub login already on this computer that the writer can choose to use. */
  existing?: string;
};
export type ClipperStatus = { running: boolean; port: number; pairingCode: string; paired: boolean };

// ---- preferences (per computer, never in the story repo) -----------------------------------

export type ChadPrefs = {
  onboarded: boolean;
  brain: BrainId;
  model?: string;
  effort?: Effort;
  /** Voice id. Defaults to `bray`. */
  voice: string;
  /** Playback speed, 0.75 to 2. */
  voiceSpeed: number;
  /** Read each reply aloud when it finishes. */
  autoRead: boolean;
  /** The organizer's own agent. Unset means the same one as the chat. */
  organizer?: { brain: BrainId; model?: string; effort?: Effort };
  /** Where fal may spend without asking: every chat, or the listed chat ids. Unset means always ask. */
  spendFreely?: 'all' | string[];
};

export const DEFAULT_PREFS: ChadPrefs = { onboarded: false, brain: 'chatgpt', voice: 'bray', voiceSpeed: 1, autoRead: false };

// ---- the API -------------------------------------------------------------------------------

export interface BrainApi {
  brainStatus(): Promise<BrainStatus[]>;
  /** Downloads the official CLI into the app's own folder. Progress arrives as `install`. */
  installBrain(id: BrainId): Promise<BrainStatus>;
  /** Opens the provider's own sign-in page and resolves once signed in. */
  signInBrain(id: BrainId): Promise<BrainStatus>;
  cancelSignIn(id: BrainId): Promise<void>;
  signOutBrain(id: BrainId): Promise<BrainStatus>;
  brainModels(id: BrainId): Promise<BrainModel[]>;
}

export interface StoryApi {
  listChats(): Promise<ChatInfo[]>;
  createChat(title?: string): Promise<ChatInfo>;
  updateChat(id: string, patch: Partial<Pick<ChatInfo, 'title' | 'brain' | 'model' | 'effort' | 'archived'>>): Promise<ChatInfo>;
  readChat(id: string): Promise<ChatMessage[]>;
  /** Saves the message, starts the turn and returns at once. The reply streams as events. */
  sendMessage(input: SendInput): Promise<{ user: ChatMessage; assistant: ChatMessage }>;
  stopTurn(chatId: string): Promise<void>;
  searchChats(query: string): Promise<ChatHit[]>;
  /** `root` is the book the chat belongs to: a slow file must not follow the writer into another one. */
  attachFile(data: Uint8Array, name: string, mime: string, root?: string): Promise<Attachment>;
  undoChange(chatId: string, messageId: string, changeId: string): Promise<StoryChange>;
  filingStatus(): Promise<FilingStatus>;
  stopFiling(): Promise<FilingStatus>;
  resumeFiling(): Promise<FilingStatus>;
  /** Turn one of Chad's ideas into canon. */
  acceptIdea(chatId: string, messageId: string, changeId: string): Promise<StoryChange>;
}

export interface FalApi {
  falStatus(): Promise<FalStatus>;
  /** Browser sign-in (MCP OAuth). There is no API key anywhere. */
  connectFal(): Promise<FalStatus>;
  disconnectFal(): Promise<FalStatus>;
  answerSpend(id: string, answer: SpendAnswer): Promise<void>;
}

export interface VoiceApi {
  voiceStatus(): Promise<VoiceStatus>;
  startVoice(): Promise<VoiceStatus>;
  listVoices(): Promise<Voice[]>;
  /** WAV, already trimmed by the UI. */
  addVoice(name: string, wav: Uint8Array): Promise<Voice>;
  removeVoice(id: string): Promise<void>;
  /** A local URL that streams audio/wav for this text. */
  speechUrl(text: string, voiceId: string): Promise<string>;
}

/** A repository on GitHub, as something to write in. */
export type GitHubStory = {
  /** owner/name */
  repo: string;
  branch: string;
  updatedAt: number;
  /** A story, room for one, or files of some other kind. */
  kind: 'story' | 'empty' | 'other';
};

export interface AccountApi {
  githubStatus(): Promise<GitHubStatus>;
  startGitHubSignIn(): Promise<DeviceCode>;
  /** Resolves when the writer finishes in the browser. */
  finishGitHubSignIn(): Promise<GitHubStatus>;
  /** Use the login named by `existing`, without signing in again. */
  useExistingGitHub(): Promise<GitHubStatus>;
  signOutGitHub(): Promise<GitHubStatus>;
  /** Creates a PRIVATE repo for the open story and points sync at it. */
  createStoryRepo(name: string): Promise<{ url: string; target: SyncTarget }>;
  /** The newest repositories the writer owns or was invited to, and can save to. */
  githubStories(): Promise<GitHubStory[]>;
  /** The repository behind a pasted link, if the writer can save to it. */
  githubStory(link: string): Promise<GitHubStory>;
  /** Opens the copy on this computer, or downloads one into Documents/ChadGPT and starts a story if it is empty. */
  openGitHubStory(story: Pick<GitHubStory, 'repo' | 'branch'>): Promise<{ root: string }>;
  getPrefs(): Promise<ChadPrefs>;
  setPrefs(patch: Partial<ChadPrefs>): Promise<ChadPrefs>;
  /** Creates a story in Documents/ChadGPT without asking for a folder, and opens it. */
  createStory(name: string, adventure?: boolean): Promise<{ root: string }>;
}

export interface ClipperApi {
  clipperStatus(): Promise<ClipperStatus>;
  resetClipperPairing(): Promise<ClipperStatus>;
  /** Shows the unpacked extension folder so it can be loaded into the browser. */
  revealExtension(): Promise<void>;
}

export type ChadApi = BrainApi & StoryApi & FalApi & VoiceApi & AccountApi & ClipperApi;

// ---- events, main process to UI ------------------------------------------------------------

/** `root` names the book an event belongs to. Chad can be at work in several, not only in the open one. */
export type ChadEvent = { root?: string } & (
  | { type: 'chat-delta'; chatId: string; messageId: string; text: string }
  | { type: 'chat-activity'; chatId: string; messageId: string; id: string; label: string; status: 'running' | 'done' | 'error' }
  | { type: 'chat-change'; chatId: string; messageId: string; change: StoryChange }
  /** The final message. It replaces whatever was streamed. */
  | { type: 'chat-done'; chatId: string; message: ChatMessage }
  | { type: 'chat-updated'; chat: ChatInfo }
  | { type: 'chat-compacting'; chatId: string; active: boolean }
  /** Files changed on disk in the open book by Chad or the clipper. Reload the binder and any open copy. */
  | { type: 'story-changed'; paths: string[]; change?: StoryChange }
  | { type: 'filing'; status: FilingStatus }
  | { type: 'spend-request'; request: SpendRequest }
  | { type: 'install'; target: BrainId | 'voice'; label: string; /** 0 to 1 */ progress?: number }
  | { type: 'voice-status'; status: VoiceStatus });

// ---- wiring between main-process modules ---------------------------------------------------

/** What electron/main hands to every module factory. */
export interface ModuleContext {
  /** Per-computer app data folder. */
  dataDir: string;
  /** Bundled read-only files: `resources/` in development, process.resourcesPath when packaged. */
  resourcesDir: string;
  /** Root of the open story, or null. */
  root(): string | null;
  emit(event: ChadEvent): void;
  openExternal(url: string): Promise<void>;
  /** Encrypted per-computer storage, for tokens. */
  secrets: { get(key: string): string | undefined; set(key: string, value: string | null): void };
  prefs: { get(): ChadPrefs; set(patch: Partial<ChadPrefs>): ChadPrefs };
  /**
   * The only way to change story files from the main process. Pauses the editor, saves what the
   * writer typed, runs `fn` alone, then tells the UI to reload `paths` and resumes the editor.
   * `book` is the story to write in, open or not. The default is the open one.
   */
  writeStory<T>(fn: (root: string) => Promise<{ paths: string[]; change?: StoryChange; value: T }>, book?: string | null): Promise<T>;
  /** Run a git operation; never overlaps another one or a sync. */
  gitLocked<T>(fn: () => Promise<T>): Promise<T>;
}

/** A tool offered to the brain through the app's MCP server. */
export type ToolCallContext = {
  /** The book this call works on, which may not be the open one. */
  root: string;
  chatId: string; messageId: string; signal: AbortSignal; addChange(change: StoryChange): void;
};
export type BrainTool = {
  name: string;
  description: string;
  /** JSON Schema, passed through as is. */
  inputSchema: Record<string, unknown>;
  call(args: Record<string, unknown>, ctx: ToolCallContext): Promise<{ text: string; isError?: boolean }>;
};
/** electron/fal implements this; electron/story serves its tools next to its own. */
export interface ToolSource {
  tools(): Promise<BrainTool[]>;
}

/** Every module factory returns its API slice plus a clean shutdown. */
export type Module<T> = { api: T; dispose(): Promise<void> };
// Factories, each a named export of the listed file:
//   electron/agent/index.ts    createAgentModule(ctx): Module<BrainApi> & { runner: BrainRunner }
//   electron/fal/index.ts      createFalModule(ctx): Module<FalApi> & { source: ToolSource }
//   electron/story/index.ts    createStoryModule(ctx, { runner, sources }): Module<StoryApi>
//   electron/voice/index.ts    createVoiceModule(ctx): Module<VoiceApi>
//   electron/account/index.ts  createAccountModule(ctx, { openStory }): Module<AccountApi>
//   electron/clip/index.ts     createClipModule(ctx): Module<ClipperApi>
