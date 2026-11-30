export interface GatewayWorkerSessionData {
  endpoint: string;
  token: string;
}

export function renderGatewayWorkerSessionFile(session: GatewayWorkerSessionData): string {
  const endpoint = new URL(session.endpoint);
  if (
    (endpoint.protocol !== "http:" && endpoint.protocol !== "https:")
    || endpoint.username
    || endpoint.password
    || endpoint.search
    || endpoint.hash
    || !/^htws_[A-Za-z0-9_-]{43}$/u.test(session.token)
  ) {
    throw new Error("Worker gateway session is invalid");
  }
  return JSON.stringify({
    endpoint: endpoint.toString().replace(/\/$/u, ""),
    token: session.token,
  });
}

export function parseGatewayWorkerSessionFile(value: string): GatewayWorkerSessionData | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "endpoint" && key !== "token")
    || typeof record.endpoint !== "string"
    || typeof record.token !== "string") {
    return null;
  }
  let endpoint: URL;
  try {
    endpoint = new URL(record.endpoint);
  } catch {
    return null;
  }
  if (
    (endpoint.protocol !== "http:" && endpoint.protocol !== "https:")
    || endpoint.username
    || endpoint.password
    || endpoint.search
    || endpoint.hash
    || !/^htws_[A-Za-z0-9_-]{43}$/u.test(record.token)
  ) {
    return null;
  }
  return {
    endpoint: endpoint.toString().replace(/\/$/u, ""),
    token: record.token,
  };
}
