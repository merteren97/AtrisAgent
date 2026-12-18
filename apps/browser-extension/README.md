# AtrisAgent MCP Browser Extension (Chrome MV3)

Local-only Chrome Manifest V3 connector for user-initiated AtrisAgent MCP launches on **Gemini**, **ChatGPT**, and **Claude**.

## Supported Launch URLs

Launch links use a URL fragment containing only a validated UUID and literal mode suffix (`.chat` or `.worker`):

- **Gemini**:
  - `https://gemini.google.com/app#atris-mcp=<UUID>.chat`
  - `https://gemini.google.com/app#atris-mcp=<UUID>.worker`
- **ChatGPT**:
  - `https://chatgpt.com/#atris-mcp=<UUID>.chat`
  - `https://chatgpt.com/#atris-mcp=<UUID>.worker`
- **Claude**:
  - `https://claude.ai/new#atris-mcp=<UUID>.chat`
  - `https://claude.ai/new#atris-mcp=<UUID>.worker`

## Install (Load Unpacked in Chrome)

1. Open `chrome://extensions` in Chrome (or Chromium-based browser).
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select `apps/browser-extension` inside the `AtrisAgent` repository.
4. Verify the extension is enabled with permissions limited to `storage` and host access for `gemini.google.com`, `chatgpt.com`, and `claude.ai`.

## How It Works & Security Model

- **Isolated World (`world: "ISOLATED"`)**: `content.js` runs at `document_start` in an isolated world and renders its confirmation dialog inside a Shadow DOM root to separate its styles from the page.
- **Strict UUID Validation & Immediate Fragment Stripping**: Any `#atris-mcp=...` hash is stripped immediately via `history.replaceState`. Only `<UUID>.chat` and `<UUID>.worker` are accepted; extra parameters, secrets, or arbitrary messages in the URL are rejected.
- **Fixed Prompt Templates**:
  - `.chat`: `Use the AtrisAgent MCP app. Call session_list and select only session <UUID>. Use tools_search, tools_describe and session_call for this session. Read chat_history for instructions and send updates and the final reply via chat_send.`
  - `.worker`: `Use the AtrisAgent MCP app. Call session_list and select only session <UUID>. Use tools_search, tools_describe and session_call for this session. Check worker_next for the assignment and submit the result via worker_complete.`
- **Explicit Per-Launch User Confirmation**: Because launch URLs are untrusted, the extension always displays a confirmation dialog with the fixed prompt preview visible by default. Clicking **Confirm & Prefill** only inserts the prompt into the composer—it **never** auto-submits.
- **Draft Protection & Duplicate Prevention**: Existing non-empty drafts in the composer are never overwritten (the user is warned and can copy the prompt instead). Duplicate confirmation banners and duplicate insertions of the same prompt are prevented.
- **Tab & Conversation URL Binding**: `background.js` binds `(provider, sessionId)` to `tabId` and tracks the resulting conversation URL (e.g., `/app/<id>`, `/c/<id>`, `/chat/<id>`) in `chrome.storage.local`. Repeat wakeups via the same link focus the bound tab (keeping the launch tab open to preserve drafts) or reopen the bound conversation URL if the original tab was closed.
- **No Credential Access & No External Servers**: The extension does not read cookies, host storage, or auth tokens, and makes zero network requests.

## Limitations

- **DOM Selectors**: Composer detection relies on current Gemini, ChatGPT, and Claude web UI selectors (`textarea` / `contenteditable`); upstream web UI changes may require selector updates, though **Copy Prompt** remains available as a fallback.
- **Sending** requires a user click. After prefilling, **Send prepared prompt** checks the exact prompt, page path and a single enabled provider send control. If the site changes, send manually.
- **Local Single-Profile Storage**: Tab and conversation bindings are stored in `chrome.storage.local` per browser profile and are not synced across devices.
- **MCP Client Setup**: The target web client (Gemini/ChatGPT/Claude) must already have the AtrisAgent MCP app enabled by the user.

## Tests

Run the unit and contract test suite from the `AtrisAgent` root:

```bash
node --test apps/browser-extension/connector.test.mjs
```
