import { ApiGatewayManagementApiClient, GoneException, PostToConnectionCommand } from "@aws-sdk/client-apigatewaymanagementapi";

/**
 * Sends frames to a live ConversationRelay WebSocket through API Gateway.
 * Resolves false when the connection has closed, so a turn can stop.
 */
export function makeSender(endpoint: string): (connectionId: string, data: string) => Promise<boolean> {
  const client = new ApiGatewayManagementApiClient({ endpoint });
  return async (connectionId, data) => {
    try {
      await client.send(new PostToConnectionCommand({ ConnectionId: connectionId, Data: new TextEncoder().encode(data) }));
      return true;
    } catch (err) {
      if (err instanceof GoneException || (err as { name?: string })?.name === "GoneException") return false;
      throw err;
    }
  };
}
