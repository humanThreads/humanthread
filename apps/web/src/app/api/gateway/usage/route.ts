import { handleSignedGatewayRequest } from "../../../../lib/local-gateway/request";

export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  return handleSignedGatewayRequest(request);
}
