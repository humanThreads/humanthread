export function isPublicGatewayEndpoint(value: string | null | undefined): value is string {
  if (!value) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:")
      && !url.username
      && !url.password
      && !url.search
      && !url.hash
      && url.pathname === "/"
      && !/^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/u.test(url.hostname);
  } catch {
    return false;
  }
}

export function publicGatewayEntry(group: {
  endpointHints: string[];
  nodes: Array<{ endpoint: string | null }>;
}): string | null {
  return group.endpointHints.find(isPublicGatewayEndpoint)
    ?? group.nodes.map((node) => node.endpoint).find(isPublicGatewayEndpoint)
    ?? null;
}
