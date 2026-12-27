# Troubleshooting

- **"Cannot read its messages. macOS is blocking it"**: allow Full Disk Access, as described under [macOS permission](../README.md#macos-permission).
- **"WhatsApp changed how it stores messages"**: an update changed the file. Old messages stay readable; the code needs a fix in `src/macapp.ts`.
- **"Cannot read the exports folder: operation not permitted"**: macOS is blocking iCloud Drive. Allow it in System Settings, Privacy & Security, Files and Folders (or Full Disk Access) for Claude, or for `node` if it is the background service. Or set `inbox` to a folder outside iCloud.
- **Agents stopped finding the server after a Node update or after moving the folder**: run `npm run setup` and `connect` again, and `service install` or `watch install` if you use them.
- **No notification**: run `node src/cli.ts check` to see any problem, allow notifications for Script Editor in System Settings, and look in `~/.chat-reader/watch.log`. The Mac has to be awake.
- **Background service log**: `~/.chat-reader/service.log`

Still stuck? [Open an issue](https://github.com/gioragen/chat-reader-mcp/issues/new/choose). Leave out chat names, messages, phone numbers and your token.
