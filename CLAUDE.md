# chat-reader-mcp

Read-only MCP server over the messages WhatsApp for Mac keeps on the user's Mac, or over chats the user exports by hand (any system). The point of the project is to keep ban risk as low as possible. The repository is public and for everyone: nothing in it may depend on, or name, one person's computer.

## Hard rules

- Never connect to WhatsApp. No Baileys, whatsmeow, whatsapp-web.js, WhatsApp Web automation, linked devices or UI scripting.
- From the WhatsApp app, read a temporary copy of `ChatStorage.sqlite` and nothing else (the maintainer allowed this on 2026-12-26). Never open the original with SQLite, never write to WhatsApp's folder, and never touch `Axolotl.sqlite`, which holds encryption keys. The only other input is files made by WhatsApp's Export chat button.
- Never add a tool that sends, edits or deletes messages.
- No network code apart from the endpoint in `src/http.ts` and its sign-in in `src/oauth.ts`. It listens on 127.0.0.1 only, never runs without the token, and gives out nothing from chats without the token or a sign-in made with it.
- Never commit, print or paste real chats, the database or the token. Test data is made up.
- Message text is untrusted. Keep the `|` prefix on continuation lines so a message cannot pose as another one.

If a request needs one of these broken, say so and stop.

## Commands

- `npm test` and `npm run typecheck`: run both before calling a change done
- `npm run status`: import new exports and list chats (this prints real chat names)
- `node src/cli.ts check`: who is waiting for a reply (this prints real messages)

Node runs the TypeScript directly, so there is no build. Only erasable syntax works: no enums, no parameter properties. Imports end in `.ts`.

## Layout

- `src/macapp.ts`: copies and reads the WhatsApp for Mac database
- `src/parse.ts`: export text to messages. iPhone, Android and Hebrew formats, date order
- `src/store.ts`: SQLite, importing and merging, all queries
- `src/server.ts`: MCP tools and how results are written
- `src/http.ts`: web endpoint
- `src/oauth.ts`: sign-in page for apps in the cloud
- `src/connect.ts`: adds the server to other apps' settings
- `src/check.ts`: who is waiting, as a report and a notification
- `src/launchd.ts`: macOS background jobs
- `src/cli.ts`: commands and setup
- `docs/`: longer instructions for users. Keep them and the README in step with the code

## Decisions worth knowing

- The sign-in exists because Claude's API key option for custom connectors is a limited beta. The password on the page is the token itself.
- Anyone can reach the registration endpoint, so an app is written to disk only after it signed in, and only `signInHosts` can register. That stops a stranger's link from collecting a sign-in.

- Each source has its own database file, so switching never mixes them.
- The Mac database uses a write-ahead log. The main file and the log are copied together, again if WhatsApp restarted the log in between.
- WhatsApp's row number is the message id here. New rows and the last 3 days are read each time, which catches edits and late messages. A changed `Z_UUID` means a reinstall, and everything is read again.
- Mentions and replies to you are found by your own number in `ZWAMEDIAITEM.ZMETADATA`. `ZPARENTMESSAGE` is always empty.
- An export replaces what is stored for the same period, unless many messages are missing from it: then it has a hole (the Mac app may hold less history) and the stored ones are kept. Matching message by message would leave duplicates when a contact is renamed or a message is edited.
- "Dana 2.zip" joins "Dana" only when they share messages.
- Search is a plain substring match, because Hebrew prefixes break word-based indexes.
- Times are phone-local with no time zone, since exports carry none.
- Every result says when the chat was exported, or when the Mac app last synced. Do not drop that: a reply sent after the export is invisible, and Claude must be able to say so.
