import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { AppsV1Api, CoreV1Api, KubeConfig, type KubernetesObjectApi } from "@kubernetes/client-node";
import { z } from "zod";
import type { ConnectionDefinition } from "@sudohackin/toolring-mcp/module";
import { makeObjectClient } from "./operations.js";

const schema = z.object({
  kubeconfig: z.string().min(1).optional(),
  context: z.string().min(1).optional(),
  namespace: z.string().max(63)
    .regex(/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/, "Expected a Kubernetes namespace name")
    .optional(),
}).strict();

export interface KubernetesConnection {
  apps: AppsV1Api;
  core: CoreV1Api;
  objects(signal: AbortSignal): KubernetesObjectApi;
  namespace: string;
}

function kubeconfigPath(explicitPath?: string): string {
  if (explicitPath !== undefined) return explicitPath;

  const files = (process.env.KUBECONFIG ?? "").split(delimiter).filter(Boolean);
  if (files.length > 1) {
    throw new Error("KUBECONFIG lists multiple files. Set kubeconfig on this connection to select one.");
  }
  return files[0] ?? join(homedir(), ".kube", "config");
}

export const connection = {
  schema,
  resolveSettings(settings) {
    const kubeconfig = resolve(kubeconfigPath(settings.kubeconfig));
    if (settings.context && settings.namespace) return { ...settings, kubeconfig };
    const config = new KubeConfig();
    config.loadFromFile(kubeconfig);
    const context = settings.context ?? config.getCurrentContext();
    const selected = config.getContextObject(context);
    if (!selected) throw new Error(`Context ${JSON.stringify(context)} was not found in the kubeconfig.`);
    return { kubeconfig, context, namespace: settings.namespace ?? (selected.namespace || "default") };
  },
  connect(settings) {
    const config = new KubeConfig();
    config.loadFromFile(kubeconfigPath(settings.kubeconfig));

    const contextName = settings.context ?? config.getCurrentContext();
    if (!contextName) {
      throw new Error("Set context on this connection or select current-context in the kubeconfig.");
    }
    const context = config.getContextObject(contextName);
    if (!context) {
      throw new Error(`Context ${JSON.stringify(contextName)} was not found in the kubeconfig.`);
    }
    config.setCurrentContext(contextName);

    const user = config.getCurrentUser();
    if (context.user && !user) {
      throw new Error(`User ${JSON.stringify(context.user)} was not found in the kubeconfig.`);
    }
    if (user?.exec?.interactiveMode === "Always") {
      throw new Error("The kubeconfig requires an interactive credential plugin. Use a context that can authenticate without stdin.");
    }

    return {
      apps: config.makeApiClient(AppsV1Api),
      core: config.makeApiClient(CoreV1Api),
      objects: (signal: AbortSignal) => makeObjectClient(config, signal),
      namespace: settings.namespace ?? (context.namespace || "default"),
    };
  },
} satisfies ConnectionDefinition<z.infer<typeof schema>, KubernetesConnection>;

export {
  get_deployment, get_object, get_pod, get_pod_logs, get_service,
  list_deployments, list_events, list_objects, list_pods, list_services, patch_configmap, patch_deployment,
} from "./operations.js";
export { operationMetadata } from "./operation-metadata.generated.js";

export {
  commandAdapters, type KubectlCommand, type KubectlGetCommand, type KubectlLogsCommand,
  type BoundKubectlCommand, type BoundKubectlGet,
} from "./kubectl.js";
