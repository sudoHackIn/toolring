import { kubernetesApi } from "../modules/k8s/dist/public.js";

// Resource names are scoped to the namespace and context pinned by this connection.
const targets = new Map([
  ["k8s.patch_deployment", "api"],
  ["k8s.patch_configmap", "api-settings"],
]);

export async function podOfApi({ connection, args }, { getClient }) {
  if (connection !== "mobile") return { action: "deny", reason: "Expected the mobile connection." };
  const k8s = kubernetesApi(await getClient());
  const pod = await k8s.get({ apiVersion: "v1", kind: "Pod", name: args.name });
  const rs = await k8s.controllerOf(pod);
  if (rs?.apiVersion !== "apps/v1" || rs.kind !== "ReplicaSet") return { action: "deny" };
  const owner = await k8s.controllerOf(rs);
  return owner?.apiVersion === "apps/v1" && owner.kind === "Deployment" && owner.metadata.name === "api"
    ? { action: "allow" }
    : { action: "deny", reason: "Pod is outside Deployment/api." };
}

export function writeTarget({ call, connection, args }) {
  if (connection === "mobile" && targets.has(call) && targets.get(call) === args.name) {
    return { action: "allow" };
  }
  return { action: "deny", reason: "Resource is outside the configured Kubernetes write targets." };
}
