import { getPluginPackageVersionForGateway } from "@humanthread/db";
import { z } from "zod";

import {
  authenticateGatewayPlatformRequest,
  platformGatewayCompanyDigest,
} from "@/lib/local-gateway/platform-auth";
import { gatewayErrorResponse } from "@/lib/local-gateway/route-support";
import { getStorageSettings } from "@/lib/storage/storage-settings";
import { createStorageDriver } from "@/lib/storage/unified-storage";

export const runtime = "nodejs";

const bodySchema = z.object({
  companyId: z.string().trim().min(1).max(64),
  packageVersionId: z.string().regex(/^[a-f0-9]{32}$/u),
}).strict();

/**
 * 网关按设备签名请求下载已登记的插件包。
 * 只返回本公司的包、归档摘要与平台信任根公钥；网关负责二次校验与落盘。
 */
export async function POST(request: Request): Promise<Response> {
  const body = await request.text();
  const authenticated = await authenticateGatewayPlatformRequest({ request, body });
  if (!authenticated.ok) return gatewayErrorResponse(authenticated.code, "Gateway request authentication failed");
  let input: z.infer<typeof bodySchema>;
  try {
    input = bodySchema.parse(JSON.parse(body));
  } catch {
    return gatewayErrorResponse("validation_failed", "Gateway pack request is invalid");
  }
  if (authenticated.companyDigest !== platformGatewayCompanyDigest(input.companyId)) {
    return gatewayErrorResponse("gateway_company_mismatch", "Gateway company identity is invalid");
  }
  const pack = await getPluginPackageVersionForGateway(input);
  const storage = createStorageDriver(await getStorageSettings());
  const object = await storage.get(pack.archive.objectKey);
  return Response.json({
    ok: true,
    result: {
      manifest: pack.manifest,
      digest: pack.digest,
      archiveSha256: pack.archive.archiveSha256,
      archiveBase64: Buffer.from(object.body).toString("base64"),
      trustRoot: pack.trustRoot,
    },
  }, { headers: { "cache-control": "no-store" } });
}
