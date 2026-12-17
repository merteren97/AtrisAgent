# AtrisAgent MCP

## Reuse a session

Choose **External MCP** in Manual, Planning or Orchestrator. **Open existing chat** shows the original history in place. It keeps the original permissions and never changes the mission or plan. Planning hides chats bound to another plan. Workers have a separate task inbox.

To start a separate chat, choose **Gemini Web** or **MCP**. Gemini selects the only active pairing in this workspace automatically. If several accounts are connected, choose one. The same external client can discover all sessions attached to that root. Use a separate connection for an independent trust boundary.

## Browser extension

Load [apps/browser-extension](apps/browser-extension/README.md) unpacked in the default Chrome or Edge profile. Enable the AtrisAgent MCP app in the provider first. Choose **Open with extension** in an authorized chat. **Open on send** repeats this when a message is queued. The extension prepares a fixed instruction to read the selected session. Review the provider, account and conversation before sending. A queued message stays local until the client calls the MCP tool. The extension never receives the draft from the desktop.

## Stable address

Quick Tunnel is the default remote transport. An externally managed Cloudflare named tunnel or ngrok HTTPS endpoint can instead serve one non-temporary root. This requires a hostname you control. No provider token belongs in AtrisAgent.

1. On the root chat, select **Copy connection ID**. Stop that connection.
2. Configure your provider to forward only that hostname to `http://127.0.0.1:18473`. Preserve the public Host and set X-Forwarded-Proto to https. **Never forward the desktop API gateway or Vite server.** Reserve the local port for this listener alone.
3. Exit AtrisAgent fully. Set these variables in its launch environment, replacing the examples, and launch the desktop from that environment.

```powershell
$env:ATRIS_MCP_ROOT = 'replace-with-connection-id'
$env:ATRIS_MCP_ORIGIN = 'https://mcp.example.org'
$env:ATRIS_MCP_PORT = '18473'
```

4. Start the connection and pair the client with `https://mcp.example.org/mcp`. The desktop displays the configured listener status. External DNS, TLS and provider reachability must be checked separately.
5. On subsequent launches, opening the workspace connection list restores the listener for a previously approved root. Public OAuth clients using PKCE and token endpoint authentication method `none` can refresh with the original client registration. Only token digests and public registration metadata are retained. Refresh expires after 30 inactive days. Read approvals are never restored.
6. **Stop**, **Reset pairing** or signing out revokes saved access. Stop before removing or reassigning the hostname. Shut down the external forwarding process separately. Clear the three variables and restart to return to Quick Tunnel.

The desktop does not register DNS records, install browser extensions or provision external accounts automatically.
