# vivamark

**Make an agent's page alive.** vivamark opens a plan, report or diff that an AI
coding agent wrote, as HTML or Markdown, in your browser. You point at what you
mean: a paragraph, a table cell, a line of a diff. You say what you want, and
the agent receives each note tied to exactly that spot. It edits the file, the
page updates in place, and the conversation carries on until you approve.

> **Status: early.** The core loop works (`open`, `wait` and `reply` on an
> HTML or Markdown file), with the first-version features F1–F8 but F4
> (removed): decisions, "what changed", notes that re-attach after edits,
> Markdown with line ranges, per-note replies with whose turn it is, notes
> from the agent, and named table cells, controls and chart points. Notes can carry images and other files, and a
> page can ask for a decision with real controls the reviewer clicks. A
> supervisor can follow reviews with `status`, the event log and a notify
> hook, and either side can `end` a review. `vivamark guide` teaches any
> agent to write pages worth reviewing. See
> [`docs/DECISIONS.md`](docs/DECISIONS.md) for what has been decided and
> [`docs/research/`](docs/research/) for how we got there.

## Try it

You need Node 20 or newer. From a clone of this repository:

```sh
npm ci
npm run build
node dist/cli.js open examples/plan.html
```

Your browser opens the review page. If it does not, open the URL that the
command printed. To choose the browser, set `BROWSER` (below); `--no-browser`
opens none. If your browser reaches this machine through a port forwarder
(VS Code's WSL forwarding, `ssh -L`), keep the path and the `#t=` part of the
URL and change only the port to the forwarded one. In a second terminal, play
the agent:

```sh
node dist/cli.js wait examples/plan.html
```

On the page, select some text, or press **Point** and click an element: a
paragraph, a table cell (named by its row and column), one of the options in
**Decisions for you**, a spot on the chart, or on other pages a button (named
by its label). Type a note and press **Add note**. To show what you mean, or
to hand the agent a file it asked for, attach it: paste a screenshot (Ctrl+V)
into the note, drop a file on the note or on a queued note, or press
**Attach**. An image shows as a thumbnail, any
other file as a chip with its name and size; you can remove either before
sending. Then decide:

- **Send** requests changes. `wait` prints each note with what it points at
  (an id or selector, the quoted text, the lines in the file) and any
  attachments (as local paths the agent can open), and exits 0.
- **Approve** (or **Approve with notes**, when notes are queued) exits 6.
- **Dismiss** closes the round with nothing and exits 7.

Any file can be attached, up to about 10 MB each and 25 MB per note
(`VIVAMARK_MAX_IMAGE_BYTES`, `VIVAMARK_MAX_NOTE_IMAGE_BYTES`, or
`max_image_bytes` and `max_note_image_bytes` in the config file; the names
are older than files other than images, and the limits cover both). A file
over a limit is refused, never cut short. A file counts as an image only when
its content is a real PNG, JPEG, GIF or WebP image, whatever it is called;
anything else is a plain file that vivamark never opens, parses, previews or
shows in the review page. Files are kept in the state directory under
`attachments/<session>/`, named by their hash (`.bin` for files other than
images), and never next to the reviewed file. The name the file had is kept
only as cleaned-up metadata. In `wait --json` each note's `attachments` lists
`{id, path, mime, width, height, bytes, name}` for an image and
`{id, path, mime, bytes, name}`, with mime `application/octet-stream`, for any
other file; the contents are never inlined.

Answer on the page, as a whole or note by note:

```sh
node dist/cli.js reply examples/plan.html -m "Split step 2 as asked."
node dist/cli.js reply examples/plan.html --note n_0001 --status addressed
node dist/cli.js reply examples/plan.html --note n_0002 --status question -m "Which owner?"
```

A question shows on that note's card with an **Answer** button; the answer
comes back to `wait` as a new note with `"answers": "n_0002"`. Only the
reviewer resolves a note. The page and `wait` both say whose turn it is.

Edit `examples/plan.html` and the page reloads in place. Every note is
re-attached to the new file: `anchored`, `moved` (with where it is now), or
`orphaned` when what it pointed at is gone, listed apart and never pinned to a
guess. **Show changes** highlights what changed since you last sent. **Show
marks**, beside it, hides or shows the outlines and numbers drawn on noted
places, so you can read the page clean; the notes stay in the panel, and this
browser remembers the choice.

To give the page the whole width, press **Hide notes** at the top of the
notes panel. The panel folds to a strip at the right edge (a bar along the
bottom on a narrow window) with the note count, **Show notes** and
**Point**; whose turn it is and whether the agent is listening stay in the
bar. Folding only hides: the note you are writing and the queued notes
stay. The panel opens by itself when you need it: when you pick something
on the page or select text, press Point, or paste a file to attach, and
when the agent replies, adds a note, asks you a question or ends the
review. This browser remembers whether you left it open or folded, the
same in every theme that folds. The themes with the panel or the index
beside the page fold it: Gumdrop, Raster, Raw, Signal, Riso, Bauhaus and
Smooth glass. Sticker (the chat) and Pinboard (the table) keep their notes
as they are.

Running `wait` again returns the same notes;
`wait examples/plan.html --after <seq>` waits for newer ones.

The agent, or a tool, can point things out to the reviewer. Such a note is
shown labelled with its source and reaches `wait` only if the reviewer
endorses it or replies to it:

```sh
node dist/cli.js note add examples/plan.html --target '#step-3' --text "I guessed this order." --source agent
```

Markdown works the same way, and each note carries `lines: [first, last]` in
the source:

```sh
node dist/cli.js open examples/plan.md
```

`node dist/cli.js --help` lists every option and what `wait` returns;
`node dist/cli.js stop` stops the background server.

### Choosing the browser

`open` starts the browser named in `BROWSER` when it is set, and the system's
default otherwise (`open` on macOS, `explorer.exe` on Windows, `wslview` or
PowerShell's `Start-Process` on WSL, `xdg-open` elsewhere). On WSL, for
example, to use Chrome rather than the Windows default:

```sh
export BROWSER="/mnt/c/Program Files/Google/Chrome/Application/chrome.exe"
```

The rules, close to those of `xdg-open` and Python's `webbrowser`:

- `BROWSER` is a list of commands tried in order, separated by `:` (`;` on
  Windows). A `:` right after a lone drive letter at the start of an entry
  (`C:\`, `C:/`) is part of the path, not a separator.
- An entry without `%s` is one program: the whole entry, spaces included, is
  its path or name, and the URL is its only argument. No quoting needed.
- An entry with `%s` is a command line. It is split on whitespace, with
  `'...'` or `"..."` keeping spaces inside one word; `%s` becomes the URL and
  `%%` a literal `%`. The URL is not added again. For example
  `BROWSER='"/mnt/c/Program Files/Google/Chrome/Application/chrome.exe" --new-window %s'`.
- Each command runs directly from an argument list, never through a shell.
- If an entry cannot be started (not found, not executable), the next is
  tried, and after the last the system's default. A browser that starts and
  then fails is not noticed. The URL is printed either way.

### Choosing the theme

The review page has nine themes. Switch with **Theme** in the bar, at any
time: the change applies at once, with no reload, and your draft and queued
notes stay. This browser remembers the choice.

| Theme | What it is |
|---|---|
| **Gumdrop** (default) | Black outlines, candy fills, hard shadows; controls press flat |
| **Raster** | A Swiss grid: the notes as a numbered index, one red |
| **Raw** | Brutalist: thick borders, hard shadows, a yellow bar |
| **Pinboard** | The page whole, as a sheet on a table, notes pinned beside it with threads. Scroll to pan, Ctrl or ⌘ with the wheel to zoom, **Fit** for reading width; notes off screen show as pills; a minimap. Stacks on a narrow window |
| **Signal** | Big type and controls, every state in a word and a symbol |
| **Sticker** | A chat with the agent: your notes as bubbles, its answers with stickers, a face that shows it is listening |
| **Riso** | Two inks: pink is you, blue is the agent, purple overprint when a note is addressed |
| **Bauhaus** | A shape for each state, on the note and its pin: circle addressed, triangle asks you, square yours |
| **Smooth glass** | The look vivamark had before themes |

The marks drawn on the agent's page follow the theme. Every theme keeps
the same controls, a visible focus ring, text at 4.5:1 contrast or better,
and no motion when your system asks for less. Their fonts ship with
vivamark and are served by the local server; nothing is fetched.

The agent's page can follow the theme too, if it asks to. vivamark gives
the page the active theme's colours and fonts as CSS custom properties on
`:root`, in place before the page first paints and updated on every
switch, with no reload. A page that reads them restyles with the theme; a
page with its own design, which never reads them, looks exactly as
written. [`examples/plan.html`](examples/plan.html),
[`examples/report.html`](examples/report.html), the CSS that
`vivamark guide design` hands an agent, and Markdown pages all use them.
Pages written with an older copy of that CSS, before the tokens, follow
too: vivamark maps the CSS's own names (`--bg`, `--panel`, `--fg2` and the
rest) to the tokens for any page that declares them.
To opt in, read each token with your page's own value after the comma,
which is what the page shows when it is opened anywhere else:

```css
body { background: var(--vivamark-bg, #ffffff); color: var(--vivamark-text, #1f2937);
       font-family: var(--vivamark-font-body, system-ui, sans-serif); }
.pill.bad { color: var(--vivamark-bad, #be123c); background: var(--vivamark-bad-bg, #fdedf0); }
```

| Token | What it is for |
|---|---|
| `--vivamark-bg`, `--vivamark-surface` | The page, and cards or panels on it |
| `--vivamark-text`, `--vivamark-muted` | Body text and headings; small print |
| `--vivamark-border` | Rules and borders |
| `--vivamark-accent`, `--vivamark-accent-bg` | Links and highlights; a tint for callouts and code |
| `--vivamark-ok`, `--vivamark-warn`, `--vivamark-bad`, `--vivamark-ask`, each with `-bg` | A status's text colour and the tint of its badge |
| `--vivamark-font-body`, `--vivamark-font-heading` | Font-family lists, from the bundled faces |
| `--vivamark-radius`, `--vivamark-shadow`, `--vivamark-scheme` | A card's corners and shadow; `light` or `dark` |

In every theme each text colour reads at 4.5:1 or better on the
background, the surface and each tint; a status still needs its word. The
fonts are served by the local server, like the review page's own, and load
only when a page uses them. The values live in
[`src/ui/page-tokens.ts`](src/ui/page-tokens.ts).

To set the theme a browser starts in, before anyone picks one there:

```sh
export VIVAMARK_THEME=raster
```

or `"theme": "raster"` in `~/.config/vivamark/config.json`. It is read when
the server starts, so run `vivamark stop` after changing it. A choice made in
the browser wins over it.

### Text size

**Text size**, beside Theme in the bar, draws the whole review larger or
smaller: Small, Normal, Large or Extra large (130%). The bar, the notes and
the agent's page grow together, at once, with no reload; your draft, your
queued notes and the marks on the page stay where they were. This browser
remembers the choice, and Normal changes nothing.

Any page scales, including one sized in pixels: the page is drawn larger
the way browser zoom draws it, so it lays out at the narrower width its
text now needs, and its own narrow-window rules apply sooner. A page needs
nothing extra for this. The narrow layout of the review page itself comes
sooner too: at Extra large a 1000-pixel window gets the stacked layout. On
a narrow window above Normal the two pickers share a row, and the notes
panel takes about a third of the height and scrolls.

The page's scaling works in Chrome, Edge and other Chromium browsers,
which carry the zoom into the page's frame. A browser that does not would
scale the review page and leave the page at its own size.

![The review page: sent notes, an approval, and Show changes](docs/screenshots/review-ui.png)

## Writing a page worth reviewing

`vivamark guide` tells an agent how to run a review and how to write the page:
the loop and how to wait from an agent harness, the Smooth glass look as a
ready CSS block that fetches nothing and follows the reviewer's theme, stable ids on everything worth a note
(so notes survive edits), decisions laid out as options to point at, and a
playbook each for a plan, a report, a comparison, an explainer and a diff.

A report is visual by default: it keeps every finding, table and source, and
adds inline SVG or HTML visuals above the sections they summarise (cards at a
glance, a flow, a bar chart, a range chart, a capability grid, ideas grouped
by cost), each captioned as the author's summary of a named section.
[`examples/report.html`](examples/report.html) shows each kind, on made-up
content.

```sh
node dist/cli.js guide            # the topics
node dist/cli.js guide plan       # one topic
node dist/cli.js guide ids --json # the same, as data
```

A figure adds nothing, distorts nothing, and says what it left out: when it
covers less than its section, its caption ends with a coverage line.
`vivamark guide figures` has the checklist and a map from the shape of the
text to a diagram. Two commands help check a page before it is opened; both
only read it, offline:

```sh
node dist/cli.js lint examples/report.html     # 0 clean, 1 errors, 2 warnings only
node dist/cli.js figures examples/report.html  # each figure, then the text it summarises
```

`lint` checks the markup (role, aria-label, captions that link a section on
the page, no script, no external URL, no hard-coded colour), that every number
of two or more digits in a figure is in the text it summarises, that bars are
drawn to one scale and that no shape is left unfilled (SVG paints it black;
a warning instead when the page fills through CSS lint cannot fully read,
since `render` is the judge of paint);
it warns about label words not in that text, a missing coverage line,
arrows that do not name their ends, text that likely runs out of its box or
the figure (an estimate from its length), and terms a decision on the page
supersedes (`data-vivamark-supersedes`) still in the lede, a card or a figure.
After a decision, `vivamark guide amend` says how to bring the page to the
decided state. `open` runs lint too and prints what it finds, without
stopping the page from opening. `figures` is for a read-back: give a fresh
reader the figure alone, have it list what the figure claims, then compare
with the section. vivamark makes no model calls itself.

To see what the reviewer will see before opening, draw the page:

```sh
node dist/cli.js render examples/report.html              # light, 1000 px wide
node dist/cli.js render examples/report.html --dark --width 390
```

`render` uses a Chrome or Chromium already installed (`VIVAMARK_CHROME`, or
`google-chrome`, `chromium` and the like on PATH; on WSL, one installed in
WSL) and never downloads one. It writes PNGs of the page and of each figure,
and reports what the drawing shows: shapes drawn black, text cut off by its
figure or out of its box, a page that scrolls sideways. The browser runs with
its network off and every request for anything but a local file refused.
Page script is switched off while it draws. `open` never runs `render`.

[`examples/plan.html`](examples/plan.html) follows the `plan` playbook and the
`design` CSS. Each decision sits in a "Your input" card with real radio
buttons marked `data-vivamark-suggest`. Clicking one queues a
note, marked "From the page", with the option's label and id: one per group,
replaced when the choice changes. Nothing is sent by the click; the reviewer
sends it with the rest, and can edit or remove it first. Only a real click
counts, not an event a page script fakes. A free-form question is a card to
point at instead.

Under every decision group (a `role="radiogroup"` of radios marked
`data-vivamark-suggest`) vivamark adds a text field, **Your own words**, on
every page and with no markup from the author, for what none of the options
says. The words join that group's queued note, with the option picked or on
their own, and go only with Send. In `wait --json` the note then carries
`choice`: `{group, group_id, option, option_id, text}`, where `text` is the
words alone and `option` and `option_id` are null when nothing was picked
(the note then points at the decision's card). The comment is the option's
label, a line break, then the words. A decision answered without words
arrives exactly as before, with no `choice`.

![A queued note with an attached screenshot, and a decision answered by clicking a radio button, queued "From the page"](docs/screenshots/attach-answer.png)

For agents that load Agent Skills,
[`skills/vivamark/SKILL.md`](skills/vivamark/SKILL.md) says what vivamark is
for and sends the agent to `vivamark guide`. It holds no rules of its own, so
it cannot drift from the installed CLI. It is generated from the guide's text:
after changing `src/guide.ts`, run `npm run skill`; a test fails when the
committed stub is out of date.

## Exporting a page

To keep or pass on a page as the reviewer sees it, export it to one HTML
file, to a PDF, or both:

```sh
node dist/cli.js export examples/plan.html               # plan.export.html, here
node dist/cli.js export examples/plan.html --pdf         # plan.export.pdf
node dist/cli.js export examples/plan.md --html --pdf --theme raster
node dist/cli.js export examples/plan.html -o ~/plan.html --no-notes
```

The export is the page in a theme: its colours and fonts, as the page
tokens give them on the review page (`--theme`, by default the configured
theme, `VIVAMARK_THEME` or `"theme"` in the config file, else Gumdrop). A
theme picked in a browser is not known to the CLI, so name it if it differs.
If the file has a review, its notes come too: each note's mark and number
drawn on the page, in the theme's style, and after the page a list of the
notes with what each points at, its status, the agent's replies, the notes
from the agent, and the decisions and messages. A note whose place is gone
from the page is listed, not drawn. Queued notes not yet sent are not
included, and attached files are named, not included. `--no-notes` exports
the page alone. Reading the notes starts the review server if it is not
running, as `status` does.

The HTML file holds everything it needs. Stylesheets, scripts, images and
fonts in the page's folder are inlined; anything on another host is taken
out and listed (`removed`), as is a local file outside the page's folder
(`missing`), and a Content-Security-Policy in the file refuses any request
that is left. It opens from `file://` with no network and no vivamark.

The PDF is that same file printed by the Chrome or Chromium `render` uses
(`VIVAMARK_CHROME`, or one on PATH; never downloaded), with the network kept
off the same way and page script off, on A4 (`--paper letter` for Letter).
For paper, code wraps instead of running off the sheet, figures, images and
tables shrink to the width, nothing scrolls, the theme's background runs to
the edges, and figures, rows and headings are kept with what follows where
they fit. `--html` needs no browser.

Files go to the current directory as `<name>.export.html` and
`<name>.export.pdf` unless `-o` names one (one format with `-o`). vivamark
never writes the reviewed file, and refuses an `-o` that names it.
`--json` reports `{schema, file, theme, notes, agent_notes, marks: {drawn,
orphaned}, html: {path, bytes}, pdf: {path, bytes, pages, paper, browser},
inlined, removed, missing}`.

## Ending a review

When the work is done, the agent ends the review, with a message if it likes:

```sh
node dist/cli.js end examples/plan.html -m "Merged. Thanks for the review."
```

The reviewer can do the same with **End review** on the page. Either way the
page shows that the review has ended, nothing more can be sent, and `wait`
returns status `ended` with **exit code 3**. Notes the reviewer sent before
the end are still delivered first. Running `open` on the same file later
starts a fresh review; the ended one is never revived.

If the reviewer closes the review page, no notes can come, so `wait` does not
hang: once the page has been gone for a grace period (about 10 seconds,
`VIVAMARK_DISCONNECT_GRACE_MS`), it returns status `disconnected` with **exit
code 4**. Nothing is consumed. A page that reconnects within the grace (a
reload, a brief network blip) keeps it waiting. `open` brings the page back.
This applies only after a page has connected to the review at least once:
until then `wait` keeps waiting, however long the reviewer takes to open or
paste the URL.

## Watching reviews from outside

These are for supervisors, editors and notifiers. None of them takes notes
from the agent, and vivamark does not know who uses them.

`status` answers at once, never blocks and never moves a cursor:

```sh
node dist/cli.js status examples/plan.html --json
node dist/cli.js status --owner supervisor   # every session, counted from that owner's cursor
```

For each session it gives open or ended, the notes pending after the owner's
cursor (default `agent`), the last seq, the last decision, whose turn it is,
the reviewer's page (`connected`, `disconnected`, or `never-opened` when no
page has connected yet), whether the agent is listening, and
the labels from `open --label k=v`. A file or session that has no review exits
1 and says so.

Every review is also recorded in `events.jsonl` in the state directory
(`~/.local/state/vivamark` by default): append-only, one JSON object per line,
each with `seq`, `at`, `type`, `session`, `file` and `labels`. The types are
`session.opened`, `feedback.sent` (with a count of `attachments`), `reply.posted`, `note.status`,
`agent-note.added`, `session.ended`, `browser.connected` and
`browser.disconnected`. **Events carry metadata only:** ids, counts, decisions
and statuses, never a note, quote, reply, message, attached file, or its name or path. Read the words with
`wait`.

```sh
node dist/cli.js events --after 120 --json
node dist/cli.js events --follow             # keep printing until interrupted
```

`events` reads the log only; it needs neither the server nor a browser.

To run a command for every event (a desktop notification, a chime, a wake-up
for an orchestrator), set a notify hook. Only you can set it, in your
environment or your config file; nothing on a page or in a request can:

```sh
export VIVAMARK_NOTIFY_CMD='notify-send vivamark "$(jq -r .type)"'
```

or, in `~/.config/vivamark/config.json` (`$XDG_CONFIG_HOME/vivamark/`):

```json
{ "notify_cmd": "/home/me/bin/on-review-event", "notify_timeout_ms": 5000 }
```

The server runs the command once per event with that event's JSON on stdin.
It does not wait for it, never retries it, and kills it after 5 seconds; a
failing or slow command is logged in `daemon.log` and otherwise ignored. The
server reads the setting when it starts (an environment variable from the
command that started it), so run `vivamark stop` after changing it.

### Exit codes of `wait`

| Code | Meaning |
|---|---|
| 0 | Notes: the reviewer requests changes |
| 6 | Approved, or approved with notes |
| 7 | Dismissed: the round closed with nothing |
| 3 | Ended: the agent or the reviewer ended the review |
| 4 | Disconnected: the review page, once opened, has been gone for the grace period; nothing consumed |
| 5 | Timeout (`--timeout`) |
| 1 | Error |
| 130 / 143 | Interrupted; safe to re-run |

## What it will be

- **A CLI any agent can drive**: `vivamark open`, `wait`, `reply`, `status`,
  and `guide` to learn the rest.
  Works with Claude Code, Codex, Copilot CLI, Cursor, or a plain shell; no
  orchestrator required.
- **Local only.** The review server listens on this machine and nowhere else.
  No telemetry, ever. Nothing is published to third-party hosts.
- **Your file stays yours.** Serving a page adds one script tag; the saved file
  opens the same without vivamark.
- **Only you can send.** Scripts on the agent's page can suggest notes, and a
  control on it can queue your choice; only a deliberate click on Send
  reaches the agent.

## Prior art

vivamark learns from [lavish-axi](https://github.com/kunchenguid/lavish-axi)
(MIT) and [pointback](https://github.com/Abhijeet34/pointback) (Apache-2.0).
Any code taken from either keeps its notice; see
[`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md).

## Licence

[MIT](LICENSE).
