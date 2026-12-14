# GuiDo Codebase Reference

## What This Project Is

GuiDo is a WhatsApp AI assistant. Incoming WhatsApp messages arrive via a Vonage webhook, get processed by Gemini (via Langfuse-managed prompts), and may trigger tool calls (Settle Up expense creation, calendar events, etc.) before a reply is sent back through Vonage. Conversation context is persisted per-task in MongoDB.

The same app also serves **Guindex** (`POST /guindex`), a separate webhook for the Pebble Index 01 voice recorder that turns a button-press transcription into a single forced tool call — see the Guindex section below.

## Architecture

**Request lifecycle** (all in `app.js`):

1. Vonage sends a POST to the webhook — rate-limited to 20 requests per 10 minutes per IP (`guidoRateLimit`, its own bucket separate from Guindex's), then signature is verified via `validateWhatsAppAuth` (`auth.js`)
2. 200 OK is sent immediately (Vonage requires fast acknowledgment)
3. `receiveMessage` validates the sender phone number, sanitizes text or fetches media
4. `getTaskHistory` retrieves or creates an active MongoDB task (conversation context)
5. `callLLM` sends history + dynamic prompt to Gemini, loops through tool calls
6. Each tool call dispatches via the `toolHandlers` registry in `llmCaller.js`
7. `sendMessage` sends the final reply via Vonage
8. `updateTaskHistory` persists the new messages to MongoDB

`GET /guido-health` is a separate, unauthenticated status route (its own looser `healthRateLimit`, 60 per 10 minutes) polled by the guiruggiero.com admin dashboard. It's deliberately not under `process.env.APP_PATH` — that's the webhook's own path, and `website/` is a public repo, so reusing it there would leak it. Returns `{commit}` with an `Access-Control-Allow-Origin` header echoed back only for origins in the local `allowedOrigins` list (`guiruggiero.com` and the dev ngrok tunnel).

**Key source files** (all under `src/`):

| File | Role |
|---|---|
| `app.js` | Express server, both webhook routes, orchestration loop |
| `auth.js` | `validateWhatsAppAuth` (Vonage JWT signature) and `validateIndexAuth` (Index 01 bearer token middleware) |
| `guindex.js` | Pebble Index 01 transcription handler: forced tool call, then WhatsApp confirmation |
| `llmCaller.js` | Gemini API calls, Langfuse tracing, tool registry + dispatch loop |
| `messageHandler.js` | Vonage integration, message parsing, media handling |
| `databaseHandler.js` | MongoDB task CRUD, conversation history |
| `promptFetcher.js` | Fetches and caches prompts from Langfuse, shared by app and scripts |
| `startup.js` | Sentry + OpenTelemetry init, environment detection |

**Tools** (under `src/tools/`, one file per tool): each exports `definition` (Gemini function declaration) and `handler` (async execution function). Tool names are camelCase. `llmCaller.js` imports all tools, builds a `functionDeclarations` array and `toolHandlers` map, and dispatches by name.

| File | Tool |
|---|---|
| `tools/addToCalendar.js` | Creates Google Calendar events, via Guiddleware |
| `tools/summarize.js` | Creates concise summaries of messages |
| `tools/addToSettleUp.js` | Adds expenses to Settle Up, via Guiddleware. Scoped to Gui and Georgia only — any other participant (`otherPeople`) forces a solo entry with their names noted in `details`, even alongside Georgia |
| `tools/addReminder.js` | Adds a to-do item to Google Tasks, via Guiddleware |
| `tools/completeTask.js` | Marks a task as completed |
| `tools/askClaudeCode.js` | Forwards a coding task/question to Claude Code, via the Claude Code Gateway |
| `tools/trackFlight.js` | Gets a FlightAware live-tracking link, via Guiddleware |
| `tools/getLockStatus.js` | Gets the front door lock's status, via Home Assistant |
| `tools/lockDoor.js` | Locks the front door, via Home Assistant |
| `tools/unlockDoor.js` | Unlocks the front door, via Home Assistant |
| `tools/getOnAirSign.js` | Reads the On Air sign's reported color and `online`, via Guiddleware |
| `tools/setOnAirSign.js` | Sets the On Air sign (`off`/`yellow`/`red`, optional hold `minutes`), via Guiddleware |
| `tools/addToTrello.js` | Creates a Trello card, via Guiddleware |
| `tools/searchTrelloCards.js` | Searches Trello card titles for an ID, via Guiddleware |
| `tools/editTrelloCard.js` | Renames, notes, or moves an existing Trello card, via Guiddleware |

**Utilities** (under `src/utils/`):

| File | Role |
|---|---|
| `utils/axiosClient.js` | HTTP retry client factory with exponential backoff |
| `utils/guiddleware.js` | Axios client for the shared Guiddleware service (`guiruggiero/guiddleware`): `createReminder(payload)` (Google Tasks), `createExpense(payload)` (Settle Up), `createCalendarEvent(payload)`, `getFlightAwareUrl(flightNumber)`, `createTrelloCard(payload)`, `searchTrelloCards(query, limit?)`, `updateTrelloCard(id, payload)`, `setOnAirSign(payload)`, `getOnAirSign()` |
| `utils/claudeCode.js` | Axios client for the Claude Code Gateway (`guiruggiero/guiddleware`, `claude-code/`, runs on code-server): `runPrompt(prompt)` |
| `utils/homeAssistant.js` | Axios client for Home Assistant's REST API, running as a Docker container on runtime-server (same box as GuiDo, loopback-only — not reached via Guiddleware): `getLockState()`, `lockDoor()`, `unlockDoor()` |
| `utils/reportError.js` | Shared error reporting helper |

## Guindex

`POST /guindex` (handler in `guindex.js`) is a second, independent entry point for the Pebble Index 01 smart ring — not part of the WhatsApp flow above:

1. The Index posts `multipart/form-data` (`transcription`, `recordedAt` as ms since epoch; audio is deliberately not sent, so the route uses `upload.none()`)
2. `validateIndexAuth` checks a plain bearer token against `INDEX_WEBHOOK_SECRET` — separate from the Vonage JWT path, and returns 401 rather than 200 (the Index doesn't retry or read response bodies)
3. 200 is sent immediately, then `handleGuindex` runs async
4. One `generateContent` call to `gemini-3.8-flash` with `FunctionCallingConfigMode.ANY` — forced single tool call, no chat history, no clarifying questions possible
5. The first tool call is executed, then a WhatsApp confirmation is sent via `sendMessage`

Guindex keeps its own tool subset (`addReminder`, `addToSettleUp`, `addToTrello`, `trackFlight`, `lockDoor`, `setOnAirSign`) and its own registry/dispatch, deliberately separate from `llmCaller.js`'s. `addToCalendar`, `unlockDoor`, and `getLockStatus` are excluded on purpose. Errors are caught inside `handleGuindex` and reported to the user over WhatsApp, since there's nowhere else to surface them.

## Operational notes

**Environment detection** (`startup.js`): `process.env.ENV` is `"dev"` only if `APP_ENV=dev` is set (the `dev` npm script does this); everything else, including the runtime-server (which sets nothing), is `"prod"`. Controls the Langfuse prompt label (`"latest"` vs `"production"`) and the Mongo database name, and informs Sentry and Langfuse tracing.

**Media handling**: media files (image, audio, file) are fetched from Vonage and saved to `media/{messageId}.{ext}` on disk (TODO: migrate to Google Cloud Storage). `getMedia` only fetches `https` URLs on the Vonage regional hosts in `MEDIA_HOSTS`, path `/v3/media/<id>` only (no port, credentials, query, or redirects) and rejects any message ID or extension that isn't a plain identifier, to block SSRF and path traversal. In MongoDB, only the filename is stored as the message `content`, not the base64 data. When replaying history to the LLM, `prepareForLLM` formats media turns as `[type: filename]` (e.g., `[image: abc123.jpg]`).

**OpenTelemetry exporters** (`@opentelemetry/exporter-trace-otlp-http`, `@opentelemetry/otlp-exporter-base`) are pinned as direct dependencies because `@langfuse/otel` declares them as peers with a range up to `<1.0.0`. An unpinned install resolves 0.300.x, which needs `@opentelemetry/api` 1.10 while `@opentelemetry/core` 2.x needs it below 1.10, and the app crashes on startup with a missing `SeverityNumber` export. After any dependency change, run `npm ls` (look for `invalid`) and import `@langfuse/otel`

**Gemini model and API version**: `@google/genai` v3 defaults to API `v1`, where the `-latest` aliases return 404, so models are pinned (`gemini-3.8-flash`) and bumped by hand. The main chat's `toolConfig` sets `includeServerSideToolInvocations: true`, which the API requires to combine built-in tools (`googleSearch`, `urlContext`) with function calling — without it every call fails with a 400

**Secrets** are managed by Infisical CLI in one environment, `dev`, used everywhere. The dev/prod split above is just a Langfuse prompt label, not a separate secret store

**Lock control** (`utils/homeAssistant.js`) wraps an unofficial API one layer removed (Home Assistant → August's cloud API), so occasional failures are expected — errors propagate to `llmCaller.js`'s generic tool-call catch, which logs to Sentry and lets the LLM phrase a "couldn't reach it" reply rather than a raw error. Convenience-tier only, not safety-critical automation. If the August integration itself breaks, check `alerts.home-assistant.io/alerts/august/` and GitHub issues on `home-assistant/core` filtered to "august" before assuming it's a GuiDo-side bug.

**Prompt management**: `promptGuiDo.md` (WhatsApp conversational prompt) and `promptGuindex.md` (Pebble Index 01 forced-tool-call prompt) sync in one go via `scripts/promptSync.js` (`npm run prompt-pull`/`prompt-push`, run through Infisical to inject `LANGFUSE_*`)

## Deployment

Triggered by pushing to the `prod` branch (or manual dispatch via `.github/workflows/bundle-and-deploy.yml`):

1. ESBuild bundles to `dist/app.js`; source maps uploaded to Sentry, then deleted
2. Production bundle force-pushed to the `prod-min` branch
3. Server pulls from `prod-min` and restarts via PM2

**Sentry**: errors logged to the `guido` project (`GUIDO-*` issue IDs).

**SonarQube Cloud**: project key `guiruggiero_guido`.
