# ChadGPT

Write your story by talking to Chad, a jacked unicorn who signed up to be a workout coach and got assigned writing.

The chat is on the left and your book is on the right. Paste in chapters you already have, or start from nothing.

## Download
- **[Windows](https://github.com/psdwizzard/ChadGPT-app/releases/latest/download/ChadGPT-win-x64.exe)**: run it. If Windows shows a blue warning, choose **More info**, then **Run anyway**.
- **[Mac with Apple silicon](https://github.com/psdwizzard/ChadGPT-app/releases/latest/download/ChadGPT-mac-arm64.dmg)**: drag ChadGPT to Applications and open it. If macOS blocks it, go to
  **System Settings > Privacy & Security** and choose **Open Anyway**.

You need a ChatGPT or Claude account. ChadGPT walks you through signing in.

## What it does
- **Two agents.** Chad talks and writes the book. An organizer reads along in the background and files your people, places,
  objects and events.
- **Several things at once.** Start Chad in one chat or book, then move to another. A dot shows where he is working, and he
  tells you when he’s done.
- **Remembers everything.** Every message is kept, and Chad can look up any detail from any chapter.
- **Adventure books.** Give any page choices and the reader decides what happens next. Lay out the paths on a map, write each
  page beside it, play it, then share it as a web page or a numbered book to print.
- **Open from GitHub.** Pick up a story you already have there, or paste its link with **Add a Git link**. A Manuscript folder
  of .md files is enough.
- **Search.** Look up any name or words across the book, people, places and notes. It runs on your computer and uses no AI.
- **Pictures on people and places.** Add your own, or put one Chad made on their page.
- **Connections.** Love interests, allies and family on each person’s page. The organizer fills them in as you write.
- **Undo.** Every change Chad makes has an Undo button.
- **Reads aloud.** The voices run on your computer, with no account and no internet.
- **Pictures, video and sound** through [fal](https://fal.ai), if you connect it. It asks before spending. Chad can also bring a
  picture from your story to life.
- **Private backup** to your own GitHub account, if you connect it.
- **Browser clipper** for saving research from Chrome or Edge.

Each story is a folder of plain Markdown files in Documents/ChadGPT.

## Run from source
Needs Node.js 24 or newer.

```bash
./run.sh            # macOS (run.bat on Windows)
npm test            # unit tests
npm run test:e2e    # drives the real app
```

Reading aloud needs the voice engine from `voice-engine/build.mjs`; everything else works without it.

ChadGPT is built on [GitScribe](https://github.com/kenneth705/GitScribe), a writing studio for game writers. Its tools are under
**Studio**. Voice and code credits are in [voice-engine/CREDITS.md](voice-engine/CREDITS.md).
