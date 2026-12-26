# ChadGPT: build plan

A writing app built on GitScribe. Left: a long ChatGPT-style conversation with **Chad**, a super
jacked unicorn who signed up to be a workout coach and got assigned writing. Right: the book.
Git, permissions and tool noise stay out of sight. Windows first, then Mac. Its users are not
technical: every visible word is short and plain.

## Ideas that must hold
- **The chat can forget; the project never does.** Every message is kept word for word. Compaction
  only shrinks what the model holds. Anything older is looked up with tools.
- One project = one story = one GitScribe repo. A project has many chats; all share one story.
- Two agents. **Chad** talks and writes the book. **The organizer** (`electron/story/organizer.ts`) reads the chat and new
  pages in the background and files them (Ted's motivation goes on Ted's sheet). Neither has the other's tools. Both use the
  chat's model unless `prefs.organizer` is set. What the writer states is
  `canon`; what Chad infers is `idea` until accepted. Facts can carry "as of" a chapter.
- An adventure book is an ordinary one whose pages carry `choices: [{ text, to: <page id> }]` or `ending: true` in their front
  matter (`core/adventure.ts`). `adventure` in `gitscribe.json` turns it on or off; unset, having choices turns it on.
- Every change Chad makes shows as a card with Undo.
- The brain never touches files directly. It runs read-only, with no shell, and its only MCP server
  is ours. So there are no permission prompts to show.
- The brains are the official, unmodified Codex and Claude Code CLIs, signed in through the
  provider's own page. We never read, store or relay their credentials.
- fal is MCP with browser sign-in. No API key field anywhere. Paid calls need a tap on a spend card, unless the
  writer chose Always allow for that chat or for all chats (`prefs.spendFreely`, on this computer only).

## Shared contract
`core/contract.ts` holds every type, API, event and factory signature. Implement it exactly. If it
is wrong or missing something, do NOT edit it: work around it if possible and say so in your report.

## Rules for every agent
- Work directly in this checkout on branch `chadgpt`. Other agents are editing other files here now.
- Touch only the files your slice owns. Never edit package.json, package-lock.json, core/contract.ts,
  electron/main.ts, electron/handlers.ts, electron/preload.ts or CLAUDE.md. Need a dependency or
  wiring there? Put it in your report. Installed and usable: everything in package.json,
  including `@modelcontextprotocol/sdk` and `zod`.
- No git commands that change anything: no commit, stash, checkout, reset or push.
- Must work on Windows and macOS: no POSIX shell, no `/bin/sh`, `path.join`, `windowsHide: true`,
  and kill whole process trees.
- Main-process modules must be testable without Electron: take what they need from `ModuleContext`.
- Match the existing style: TypeScript, small files, comments that explain why. No stubs, no TODOs,
  no fake success. Handle the errors that really happen, with messages a non-technical person gets.
- Verify only your own work: `npx tsc --noEmit` (ignore errors in files you don't own) and your own
  test files with `npx vitest run <file>`. Never run the full suite or the packaged build.
- Never spend money (no fal generation) and never sign in to or out of a real account.
- Report: files written, how each requirement was verified, dependencies and wiring needed, and
  anything not verified. Be blunt about gaps.

## Slices

### 1. Brain: `electron/agent/**`, `tests/agent*.test.ts`
`createAgentModule`. Install, sign-in, models and turns for both CLIs.
- Install the official builds into `dataDir/bin`, pinned version, checksum verified, for win32-x64,
  darwin-arm64 and darwin-x64. Report progress. Don't use a CLI found on PATH.
- Codex: `codex app-server` over stdio JSON-RPC. Generate its types with
  `codex app-server generate-ts` to learn the protocol (0.180.0 is at /opt/homebrew/bin/codex). Use
  its ChatGPT login method, streaming deltas, thread start/resume, interrupt, token usage and
  compaction events. Set CODEX_HOME to `dataDir/codex`, so the user's own Codex setup neither leaks
  in nor changes. Read-only sandbox, never ask for approval, shell and file tools off where the CLI
  allows. MCP calls to our server must run without an approval prompt.
- Claude: `claude -p --output-format stream-json --include-partial-messages`, prompt on stdin, own
  CLAUDE_CONFIG_DIR, only our MCP server, only our tools plus web search. Sign-in is the CLI's own
  flow, untouched.
- Never put secrets in process arguments where an env var or file works.
- Tests: fake CLI scripts that speak each protocol, covering streaming, stop, lost thread, expired
  sign-in, usage limit, a crash mid-turn, and output split across chunks.

### 2. Story: `electron/story/**`, `core/story/**`, `core/git.ts`, `tests/story*.test.ts`
`createStoryModule`. Chats, memory, the MCP server and the story tools.
- MCP server: streamable HTTP on 127.0.0.1, random port, bearer token per turn that maps to its chat
  and message. Reject other origins and hosts. Serve story tools plus every `ToolSource`.
- Tools (final names yours): story outline; search the story; read a document or a section of it;
  look up a person/place (sheet, facts, backlinks, scenes they appear in); create a document; write
  or append prose; replace an exact passage; file a fact on a sheet; search past chats; read past
  messages around a hit. Tool descriptions teach the model when to use each one.
- Facts are readable bullets under `## Story facts` in the document, with certainty and "as of"
  chapter; provenance (chat and message id) goes to `.gitscribe/facts.jsonl`.
- All writes go through `ctx.writeStory`. Passage replacement must fail clearly when the text is
  missing or ambiguous; never guess. Undo restores only Chad's change and refuses, with a clear
  message, if the writer has since edited that same text. Undo data lives in `.gitscribe/cache/`.
- Instructions and story brief: Chad's voice (goofy gym-coach unicorn in chat, NEVER in the prose he
  writes for the book), filing rules, continuity rules, and a compact brief of cast, places and
  chapter summaries within a fixed token budget.
- Long chats: before the context fills, save outstanding facts, write a rolling chat summary, then
  start a fresh thread with brief + summary + recent messages. Same path when a thread is lost, when
  the brain is switched and on another computer. Thread ids are per computer, in `dataDir`.
- Chat files must merge without loss when two computers sync: union messages by id in
  `core/git.ts` `mergeCommit`. Keep `tests/sync-scenarios.test.ts` green.
- Tests: a fake BrainRunner, a real temp project, a 500,000-word story where a chapter 1 detail is
  found from chapter 30, stop, undo, ambiguity, merge, and compaction that loses nothing.

### 3. Chat UI: `src/chat/**`, `src/app/App.tsx`, `src/app/store.ts`, `src/app/api.ts`, `src/app/Editor.tsx`, `src/app/useMarkdownEditor.ts`, `src/app/TopBar.tsx`, `src/styles/chat.css`, `tests/chat-ui*.test.ts`
- Default view: chat list (collapsible), conversation, book. Draggable divider. The book pane shows
  the manuscript as a book with chapter navigation, plus People, Places and Notes, reusing the
  existing TipTap editor. The full GitScribe workspace stays available behind "Studio".
- `api` covers `Api & ChadApi`. Preload will expose `onChadEvent(cb): () => void`,
  `onStoryLock(cb: (locked: boolean) => Promise<void>)`: on lock make editors read-only, flush all
  pending saves and only then resolve; on unlock resume. `story-changed` reloads open documents.
- Streaming Markdown (sanitized; no raw HTML), change cards with Undo and Accept, activity shown as
  one quiet line, stop, attachments, model picker, chat search, rename, archive. Smooth with
  thousands of messages: virtualise or window the list, and never re-render all of it per delta.
- Highlight in the book: a small bubble with "Ask Chad" and "Read aloud". Ask Chad pins the passage
  to the composer. Play button on each reply. Playback goes through `src/voice/player.ts` (slice 5).
- Spend cards for `spend-request`. Render `<ChadAvatar mood size/>` from `src/chad/ChadAvatar.tsx`
  and `<Onboarding onDone/>` from `src/onboarding/Onboarding.tsx` (slice 6).
- Look: calm, warm, ChatGPT-simple, dark and light. The unicorn is the joke; the writing space isn't.

### 4. fal: `electron/fal/**`, `tests/fal*.test.ts`
`createFalModule`. The app itself is the MCP client of `https://mcp.fal.ai/mcp-relay` (streamable
HTTP, OAuth with PKCE, dynamic registration and loopback redirect via the MCP SDK). Tokens in
`ctx.secrets`, refreshed quietly. Expose fal's tools as a `ToolSource`; no tools when signed out.
- Any call that can spend money waits for `answerSpend`; fail closed on unknown tools, on timeout and
  on stop. Include the price when fal's pricing tool gives one.
- Finished images, video and audio are downloaded into the story's `assets/` through
  `ctx.writeStory`, added as a `media` change and never re-generated on a failed download. Files over
  95 MB go to `.gitscribe/cache/media/` with a note that they are not backed up (GitHub's limit is
  100 MB).
- Tests against a local fake MCP + OAuth server.

### 5. Voice: `voice-engine/**`, `electron/voice/**`, `src/voice/**`, `tests/voice*.test.ts`
`createVoiceModule` plus the engine and its UI.
- `voice-engine/`: trimmed copy of Sunlit's server (keep its licence and credits) without translation.
  Loads the model and voices from local files, fully offline; no Hugging Face account or download.
  Model files are not in git: `voice-engine/build.mjs` assembles a self-contained engine folder
  (standalone Python, CPU-only torch, server, model, voices) for win32-x64 and darwin-arm64 into
  `resources/voice/`, taking the model from a directory given by `CHAD_VOICE_MODEL_DIR`.
- Default voice `bray`, from `voice-engine/voices/bray.wav`. Keep the 19 starter voices.
- The module runs the engine on a random local port with a token, starts on first use and stops with
  the app.
- `src/voice/player.ts`: `play(text, {id})`, `pause`, `stop`, speed, and a subscribable state; starts
  speaking quickly on long text and strips Markdown. `src/voice/VoicePicker.tsx` and
  `src/voice/AddVoice.tsx`: record or upload, trim on a waveform, preview, name, save. Reuse
  Sunlit's wizard logic.
- Verify by really synthesising speech with Bray on this Mac on your own port.

### 6. Onboarding, Chad and accounts: `src/onboarding/**`, `src/chad/**`, `electron/account/**`, `src/styles/onboarding.css`, `tests/onboarding*.test.ts`, `tests/account*.test.ts`
`createAccountModule` plus the first-run flow.
- Steps: meet Chad, pick a brain (ChatGPT or Claude; Codex is the ChatGPT choice) with automatic
  install and guided sign-in, GitHub backup, fal (optional), voice (hear Bray, pick or add one),
  first story. Every step can be retried, resumed after a restart, and all but the brain skipped.
- Chad: absurd, deadpan, confident, wrong about writing being a sport; original, in the spirit of
  mid-2000s web cartoons. Opening beat: "I signed up to be a coach. I assumed workout coach. Look at
  me. Apparently it's writing. How different can it be? Let's lift those fingers." Jokes never hide
  the instruction; the button always says what it does.
- `ChadAvatar` props: `mood: 'idle'|'talking'|'thinking'|'flexing'|'celebrating'`, `size`. It plays
  sprite sheets described by `public/chad/manifest.json`, like Rosie's player
  (`{fps,size,still,clips:{<mood>:{src,frames,cols}}}`). The art is made separately and lands at that
  path. Respect reduced motion.
- GitHub: device flow with `repo` scope. Client id from `resources/github.json` `{ "clientId": "" }`;
  empty means `configured: false`, and the step says backup isn't set up yet. Token goes in the
  existing config token through `ctx.secrets` key `github`. `createStoryRepo` always makes it private.
- `createStory` makes stories in Documents/ChadGPT and never overwrites a folder.

### 7. Clipper: `clipper/**`, `electron/clip/**`, `tests/clip*.test.ts`
`createClipModule` plus a Chrome/Edge MV3 extension.
- Save the selection, the readable page or an image to the open story's Research folder: title, source
  link, date, text as Markdown, images into `assets/`. Popup, right-click menu and shortcut. Shows
  which story it saves to, allows a note, and says clearly when ChadGPT is closed or no story is open.
- App side: 127.0.0.1 fixed port 47615, pairing code exchanged for a token, extension origins only,
  size limits, HTML cleaned. A web page must never be able to post a clip or read anything.
- Smallest permissions that work: `activeTab`, not all sites. Reuse Sunlit's page reading.
- Writes go through `ctx.writeStory` as a `clipped` change.

### 8. Packaging: `scripts/**`, `.github/workflows/**`, `build/**`, `installer/**`, `run.sh`, `run.bat`
- Windows x64 NSIS installer that a non-technical person double-clicks: per-user, no admin, shortcut,
  launches when done. macOS arm64 DMG. Everything is inside: UI, voice engine, clipper folder.
- App identity: ChadGPT, `com.psdwizzard.chadgpt`, artifacts `ChadGPT-<version>-<os>-<arch>`.
- CI on the private repo: build the voice engine on each OS, taking the model from this repo's
  release `voice-model-v1`, asset `pocket-tts-model.zip`, with the workflow's own token; build the
  installer; then install silently on the Windows runner, launch, and check the window and the voice
  engine's health. Upload artifacts.
- Report the exact package.json changes needed. Mac signing and notarisation run only when the
  secrets exist.

## Integration (lead)
Wiring in main, handlers and preload; package.json; Chad's artwork; the full type-check, test suite
and end-to-end run; review of each slice; then the Windows installer on a real PC.
