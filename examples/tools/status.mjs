const statuses = {
  api: { state: "ready", version: "1.2.0" },
  worker: { state: "starting", version: "1.2.0" },
};

export async function status({ service, details }) {
  const { state, version } = statuses[service];
  return details ? { service, state, version } : `${service}: ${state}`;
}

export default status;
