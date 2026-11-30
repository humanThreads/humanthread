import { handleSignedGatewayQuery } from "../../../../lib/local-gateway/query-handler";

export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  return handleSignedGatewayQuery(request);
}
