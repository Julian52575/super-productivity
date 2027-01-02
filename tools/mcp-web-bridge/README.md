# Assistant bridge for the web app

Lets an MCP client on this computer use Super Productivity running in a browser
tab. The client launches `bridge.cjs` over stdio; the page connects to it at
`http://127.0.0.1:3877`, receives requests on a streaming response and posts the
answers back.

The tools (`electron/mcp/`), permissions and validation run in the page
(`src/app/core/assistant-web-bridge/`), so the bridge has no dependencies, stores
nothing and rarely needs an update. The web build serves it at
`assets/mcp-web-bridge/bridge.cjs`.

An assistant starts one bridge per session. The first one owns the port; the
others relay through it and take over when it exits.

| Variable         | Meaning                                                 |
| ---------------- | ------------------------------------------------------- |
| `SP_ACCESS_KEY`  | Required. The access key from the settings panel        |
| `SP_APP_ORIGIN`  | Required. The only web origin that may connect          |
| `SP_BRIDGE_PORT` | For tests. The page always connects to the default port |

User documentation: `docs/wiki/2.23-Connect-an-AI-Assistant.md`. Tests:
`electron/mcp-web-bridge.test.cjs` and `e2e/tests/assistant-access/`.
