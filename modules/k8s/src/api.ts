import { get_object, list_objects } from "./operations.js";
import type { KubernetesObject } from "@kubernetes/client-node";
import type { KubernetesConnection } from "./index.js";

/** Read Kubernetes resources in the namespace of the supplied connection. */
export function kubernetesApi(connection: KubernetesConnection, signal = new AbortController().signal) {
  const ctx = { connection, signal };
  function get<T extends KubernetesObject = KubernetesObject & Record<string, unknown>>(params: Parameters<typeof get_object>[0]) {
    return get_object<T>(params, ctx);
  }
  function list<T extends KubernetesObject = KubernetesObject & Record<string, unknown>>(params: Parameters<typeof list_objects>[0]) {
    return list_objects<T>(params, ctx);
  }
  async function controllerOf(object: KubernetesObject) {
    if (object.metadata?.namespace !== connection.namespace) return undefined;
    const refs = object.metadata.ownerReferences?.filter(ref => ref.controller === true);
    if (refs?.length !== 1 || !refs[0].uid) return undefined;
    const ref = refs[0];
    const owner = await get(ref);
    if (owner.metadata?.uid !== ref.uid || owner.metadata.namespace !== connection.namespace ||
      owner.kind !== ref.kind || owner.apiVersion !== ref.apiVersion || owner.metadata.name !== ref.name) return undefined;
    return owner;
  }
  return { namespace: connection.namespace, get, list, controllerOf };
}
