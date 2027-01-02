import {
  handleMcpMessage,
  JsonRpcResponseBody,
} from '../../../../electron/mcp/mcp-protocol';
import {
  ForwardToRenderer,
  isToolGranted,
  listGrantedTools,
  runTool,
} from '../../../../electron/mcp/mcp-tools';
import { AssistantAccessScope } from '../../../../electron/shared-with-frontend/assistant-access.model';
import { LocalRestApiRouterService } from '../electron/local-rest-api-router.service';

/**
 * Answers an MCP message with the desktop app's tools, run in the page. Loaded
 * on demand, as most users never connect an assistant.
 */
export const answerMcpMessage = async (
  message: unknown,
  getScopes: () => readonly AssistantAccessScope[],
  router: LocalRestApiRouterService,
  serverVersion: string,
): Promise<JsonRpcResponseBody | undefined> => {
  const forward: ForwardToRenderer = ({ method, path, query, body, source }) =>
    router.handle({ requestId: 'mcp', method, path, query: query ?? {}, body, source });

  const { body } = await handleMcpMessage(
    message,
    {},
    {
      serverVersion,
      listTools: () => listGrantedTools(getScopes()),
      hasTool: (name) => isToolGranted(name, getScopes()),
      callTool: (name, args) => runTool(name, args, getScopes, forward),
    },
  );
  return body;
};
