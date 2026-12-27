# Claude on the web, on the phone, and Claude Duet

These run in the cloud, so they need a public address for your computer. **This puts a door to your private chats on the internet.** Only someone with your 256-bit token can sign in, and only the last 90 days can be read through it (`remoteHistoryDays`). Skip this if agents on your computer are enough.

1. Install [Tailscale](https://tailscale.com/download), sign in, and open the door. It prints your https address, and may first ask you to turn Funnel on in the browser:

   ```sh
   tailscale funnel --bg 8787
   ```

   Other tunnels work too. With Tailscale the encryption ends on your own computer, so Tailscale cannot read your chats.

2. Tell the reader that address. On a Mac this also keeps it running in the background:

   ```sh
   node src/cli.ts connect web https://<your-mac>.<your-tailnet>.ts.net
   ```

3. On claude.ai, open Customize, Connectors, **Add custom connector**, and enter the address with `/mcp` at the end. If it asks how to authenticate, choose **Sign in now** and **Register automatically**.
4. Claude opens a sign-in page. Paste what `node src/cli.ts token` prints.

Try it in a normal Claude chat first. Claude Duet [uses the connectors you set up in Claude](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet). Anthropic's page does not mention custom connectors, though other developers report that they work, so ask Duet for it by name. The computer has to be awake.

Apps from claude.ai and chatgpt.com, and apps on your own computer, may ask to sign in. Add others to `signInHosts`. An app that takes a fixed token can send `Authorization: Bearer <token>` instead.

To see or end access:

```sh
node src/cli.ts signed-in           # which apps are signed in
node src/cli.ts sign-out            # disconnect them all
tailscale funnel reset              # close the door (clears every Funnel on this computer)
node src/cli.ts service uninstall   # stop the background service (macOS)
```

If the token leaks, change `token` in the settings and run `service install` again. That signs out every app too.
