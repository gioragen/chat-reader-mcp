# Settings

Setup creates the file `~/.chat-reader/config.json`. Restart your agents (and run `service install` or `watch install` again, if you use them) after a change.

| Setting | Meaning |
| --- | --- |
| `source` | `mac` (WhatsApp for Mac) or `exports` |
| `macDatabase` | Where WhatsApp for Mac keeps its messages |
| `macHistoryDays` | How much history to read from the Mac app. `null` for everything |
| `remindAfterHours` | How long a message waits before you are notified |
| `inbox` | Folder with your exports |
| `me` | Your name, e.g. `["Maya"]`. With exports, as it appears there; worked out from direct chats if empty |
| `exclude` | Chats never to read or show, e.g. `["Doctor"]` |
| `only` | If not empty, import and show only these chats |
| `remoteHistoryDays` | How far back the internet connection can read. `null` for everything |
| `dateOrder` | `DMY` or `MDY`, used only if an export's dates are ambiguous |
| `publicUrl` | The https address for apps in the cloud. `connect web` sets it |
| `signInHosts` | Websites whose apps may ask you to sign in |
| `port`, `token` | For the internet connection |

## Examples

Change only the lines you need, and keep the rest of the file, including your `token`.

Leave some chats out:

```json
"exclude": ["Doctor", "Family"]
```

Let agents see only these chats:

```json
"only": ["Work team", "Dana Cohen"]
```

Read only the last year from WhatsApp for Mac, and only the last 30 days over the internet:

```json
"macHistoryDays": 365,
"remoteHistoryDays": 30
```

Work from exports in a folder of your choice:

```json
"source": "exports",
"inbox": "/Users/you/Documents/Chats"
```

To keep the settings and the database somewhere else, set the `CHAT_READER_HOME` environment variable, both in your terminal and in each agent's MCP settings.

## Adding the server to an agent by hand

`node src/cli.ts connect other` prints this with the right paths for your computer:

```json
{
  "mcpServers": {
    "chat-reader": {
      "command": "/path/to/node",
      "args": ["/path/to/chat-reader-mcp/src/cli.ts", "stdio"]
    }
  }
}
```
