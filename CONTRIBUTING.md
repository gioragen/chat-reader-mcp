# Contributing

Bug reports and pull requests are welcome.

- Read the hard rules in [CLAUDE.md](CLAUDE.md) first. Nothing that connects to WhatsApp, links a device or sends messages will be accepted.
- `npm test` and `npm run typecheck` have to pass. Node runs the TypeScript directly, so there is no build.
- Never put real chats, names, phone numbers, a database or a token in an issue, a test or a pull request. Test data is made up.
- For a bigger change, open an issue first, so nobody works in vain.

If WhatsApp changed its file, the fix belongs in `src/macapp.ts`. Say which WhatsApp version you have and which table or column changed.
