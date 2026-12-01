const statuses = new Map();

export function refresh({ service }) {
  statuses.set(service, "ready");
}

export function status({ service }) {
  return { service, status: statuses.get(service) ?? "unknown" };
}
