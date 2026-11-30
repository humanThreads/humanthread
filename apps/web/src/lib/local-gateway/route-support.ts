import type { PlatformGatewayAuthResult } from "./platform-auth";

const ERROR_STATUS: Record<string, number> = {
  binding_token_consumed: 409,
  binding_token_expired: 410,
  binding_token_invalid: 401,
  gateway_authentication_required: 401,
  gateway_company_mismatch: 403,
  gateway_execution_assignment_invalid: 409,
  gateway_execution_assignment_not_found: 404,
  gateway_execution_assignment_pending: 409,
  gateway_execution_assignment_unavailable: 409,
  gateway_intent_not_claimed: 409,
  gateway_intent_not_found: 404,
  gateway_not_found: 404,
  gateway_sequence_conflict: 409,
  invalid_signature: 401,
  replayed_nonce: 409,
  sequence_not_monotonic: 409,
  stale_timestamp: 401,
  validation_failed: 400,
};

export function gatewayErrorResponse(errorCode: string, message: string): Response {
  return Response.json(
    { ok: false, errorCode, message },
    {
      status: ERROR_STATUS[errorCode] ?? 400,
      headers: { "cache-control": "no-store" },
    },
  );
}

export function authenticationFailure(result: Exclude<PlatformGatewayAuthResult, { ok: true }>): Response {
  return gatewayErrorResponse(result.code, "Gateway request authentication failed");
}

export function isGatewayResultError(value: unknown): value is { code: string } {
  return Boolean(value && typeof value === "object" && "code" in value && typeof value.code === "string");
}
