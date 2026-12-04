import { parseMergePatch } from "./merge-patch.js";
import {
  KubernetesObjectApi, Observable, PatchStrategy, setHeaderMiddleware, type Configuration, type ConfigurationOptions,
  type KubeConfig, type KubernetesObject, type ObservableMiddleware, type ResponseContext, type V1ListMeta,
} from "@kubernetes/client-node";
import type { ConnectionContext } from "@sudohackin/toolring-mcp/module";
import type { KubernetesConnection } from "./index.js";

type Context = ConnectionContext<KubernetesConnection>;

type ListParams = {
  /** Kubernetes label selector, such as app=checkout. */
  labelSelector?: string;
  /** Field selector supported by the Kubernetes resource. */
  fieldSelector?: string;
  /** Maximum objects in the page, between 1 and 200.
   * @defaultValue 50
   */
  limit?: number;
  /** The metadata.continue value from the previous page with the same filters and limit. */
  continueToken?: string;
};

type ResourceParams = {
  /** Name of the resource in the connection namespace. */
  name: string;
};

type ObjectParams = {
  /** Kubernetes API version, such as networking.istio.io/v1. */
  apiVersion: string;
  /** Kubernetes manifest kind, such as VirtualService. */
  kind: string;
};

function abortMiddleware(signal: AbortSignal): ObservableMiddleware {
  return {
    pre(request) {
      request.setSignal(signal);
      return new Observable(Promise.resolve(request));
    },
    post(response) {
      return new Observable(Promise.resolve(response));
    },
  };
}

function requestOptions(signal: AbortSignal): ConfigurationOptions {
  return { middlewareMergeStrategy: "append", middleware: [abortMiddleware(signal)] };
}

export function makeObjectClient(config: KubeConfig, signal: AbortSignal): KubernetesObjectApi {
  return config.makeApiClient(class extends KubernetesObjectApi {
    constructor(configuration: Configuration) {
      super({ ...configuration, middleware: [...configuration.middleware, abortMiddleware(signal)] });
    }

    protected override async resource(apiVersion: string, kind: string) {
      const resource = await super.resource(apiVersion, kind);
      if (resource && !resource.namespaced) {
        throw new Error(`${apiVersion} ${kind} is cluster-scoped. This tool uses the connection namespace.`);
      }
      return resource?.name.includes("/") ? undefined : resource;
    }

    protected override async processResponse<T extends KubernetesObject>(response: ResponseContext, type?: string): Promise<T> {
      if (type === undefined && response.httpStatusCode >= 200 && response.httpStatusCode < 300) {
        // The SDK's generic object deserializer drops list metadata on custom resources.
        return JSON.parse(await response.body.text()) as T;
      }
      return super.processResponse<T>(response, type);
    }
  });
}

function integerInRange(value: number, name: string, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}.`);
  }
  return value;
}

function listRequest({ labelSelector, fieldSelector, limit = 50, continueToken }: ListParams, namespace: string) {
  return { namespace, labelSelector, fieldSelector, limit: integerInRange(limit, "limit", 200), _continue: continueToken };
}

async function listPage<T extends { metadata?: V1ListMeta & { continue?: string } }>(request: Promise<T>) {
  const { metadata, ...page } = await request;
  if (!metadata) return { ...page, metadata: undefined };

  const { _continue, ...rest } = metadata;
  return { ...page, metadata: { ...rest, continue: _continue ?? rest.continue } };
}

function resourceName(name: string): string {
  if (typeof name !== "string" || name.length > 253 ||
    !/^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*$/.test(name)) {
    throw new Error("Expected a Kubernetes resource name.");
  }
  return name;
}

function validateObjectType({ apiVersion, kind }: ObjectParams) {
  if (typeof apiVersion !== "string" ||
    !/^(?:v1|[a-z0-9](?:[-a-z0-9]*[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)*\/[a-z0-9](?:[-a-z0-9]*[a-z0-9])?)$/.test(apiVersion)) {
    throw new Error("Expected apiVersion in group/version form or v1 for the core API.");
  }
  if (typeof kind !== "string" || !/^[A-Za-z][A-Za-z0-9]*$/.test(kind)) {
    throw new Error("Expected a Kubernetes kind, such as VirtualService.");
  }
}

/**
 * Read a namespaced Kubernetes object by API version, kind and name, including custom resources.
 * @example {"apiVersion":"networking.istio.io/v1","kind":"VirtualService","name":"reviews-route"}
 */
export async function get_object<T extends KubernetesObject = KubernetesObject & Record<string, unknown>>(
  { apiVersion, kind, name }: ObjectParams & ResourceParams,
  ctx: Pick<Context, "connection" | "signal">,
) {
  validateObjectType({ apiVersion, kind });
  const metadata = { namespace: ctx.connection.namespace, name: resourceName(name) };
  const client = ctx.connection.objects(ctx.signal);
  return client.read<T>({ apiVersion, kind, metadata });
}

/**
 * List one page of a namespaced Kubernetes kind, including custom resources.
 * @example {"apiVersion":"networking.istio.io/v1","kind":"VirtualService"}
 */
export async function list_objects<T extends KubernetesObject = KubernetesObject & Record<string, unknown>>(
  { apiVersion, kind, ...params }: ObjectParams & ListParams,
  ctx: Pick<Context, "connection" | "signal">,
) {
  validateObjectType({ apiVersion, kind });
  const { namespace, fieldSelector, labelSelector, limit, _continue } = listRequest(params, ctx.connection.namespace);
  const client = ctx.connection.objects(ctx.signal);
  return listPage(client.list<T>(apiVersion, kind, namespace, undefined, undefined, undefined,
    fieldSelector, labelSelector, limit, _continue));
}

/**
 * List one page of pods in the connection namespace.
 * @example {"labelSelector":"app=checkout"}
 */
export function list_pods(params: ListParams, { connection, signal }: Context) {
  return listPage(connection.core.listNamespacedPod(listRequest(params, connection.namespace), requestOptions(signal)));
}

/**
 * Read a pod by name, including its spec and status.
 * @example {"name":"checkout-abc123"}
 */
export function get_pod({ name }: ResourceParams, { connection, signal }: Context) {
  return connection.core.readNamespacedPod({ namespace: connection.namespace, name: resourceName(name) }, requestOptions(signal));
}

/**
 * Read the tail of logs from a pod container.
 * @example {"name":"checkout-abc123","container":"app","tailLines":50}
 */
export function get_pod_logs({
  name, container, tailLines = 100, limitBytes = 65_536, sinceSeconds, previous, timestamps,
}: ResourceParams & {
  /** Container to read. Optional for a pod with a single container. */
  container?: string;
  /** Number of lines from the end of the log, from 0 to 1000. Use -1 to read without a line limit.
   * @defaultValue 100
   */
  tailLines?: number;
  /** Maximum bytes requested from the server, up to 65536. Zero uses the maximum.
   * @defaultValue 65536
   */
  limitBytes?: number;
  /** Only read logs newer than this many seconds. */
  sinceSeconds?: number;
  /** Read logs from the previous terminated container instance. */
  previous?: boolean;
  /** Include a timestamp at the start of each line. */
  timestamps?: boolean;
}, { connection, signal }: Context) {
  if (tailLines !== -1 && (!Number.isInteger(tailLines) || tailLines < 0 || tailLines > 1000)) {
    throw new Error("tailLines must be an integer between -1 and 1000.");
  }
  return connection.core.readNamespacedPodLog({
    namespace: connection.namespace,
    name: resourceName(name),
    container,
    tailLines: tailLines === -1 ? undefined : tailLines,
    limitBytes: limitBytes === 0 ? 65_536 : integerInRange(limitBytes, "limitBytes", 65_536),
    sinceSeconds: sinceSeconds === undefined ? undefined : integerInRange(sinceSeconds, "sinceSeconds", 2_147_483_647),
    previous,
    timestamps,
  }, requestOptions(signal));
}

/**
 * List one page of deployments in the connection namespace.
 * @example {}
 */
export function list_deployments(params: ListParams, { connection, signal }: Context) {
  return listPage(connection.apps.listNamespacedDeployment(listRequest(params, connection.namespace), requestOptions(signal)));
}

/**
 * Read a deployment by name, including its rollout status.
 * @example {"name":"checkout"}
 */
export function get_deployment({ name }: ResourceParams, { connection, signal }: Context) {
  return connection.apps.readNamespacedDeployment({ namespace: connection.namespace, name: resourceName(name) }, requestOptions(signal));
}

/**
 * List one page of services in the connection namespace.
 * @example {}
 */
export function list_services(params: ListParams, { connection, signal }: Context) {
  return listPage(connection.core.listNamespacedService(listRequest(params, connection.namespace), requestOptions(signal)));
}

/**
 * Read a service by name, including its selector and ports.
 * @example {"name":"checkout"}
 */
export function get_service({ name }: ResourceParams, { connection, signal }: Context) {
  return connection.core.readNamespacedService({ namespace: connection.namespace, name: resourceName(name) }, requestOptions(signal));
}

/**
 * List one page of Kubernetes events in the connection namespace.
 * @example {"fieldSelector":"involvedObject.kind=Pod,involvedObject.name=checkout-abc123"}
 */
export function list_events(params: ListParams, { connection, signal }: Context) {
  return listPage(connection.core.listNamespacedEvent(listRequest(params, connection.namespace), requestOptions(signal)));
}

type PatchParams = ResourceParams & {
  /** JSON object to submit as a merge patch. */
  patch: string;
};

function mergePatchRequest({ name, patch }: PatchParams, { connection, signal }: Context) {
  const body = parseMergePatch(patch);
  const request = { name: resourceName(name), namespace: connection.namespace, body };
  const options: ConfigurationOptions = {
    middlewareMergeStrategy: "append",
    middleware: [abortMiddleware(signal), setHeaderMiddleware("Content-Type", PatchStrategy.MergePatch)],
  };
  return { request, options };
}

/** Apply a JSON merge patch to one named Deployment in the connection namespace. */
export function patch_deployment(params: PatchParams, ctx: Context) {
  const { request, options } = mergePatchRequest(params, ctx);
  return ctx.connection.apps.patchNamespacedDeployment(request, options);
}

/** Apply a JSON merge patch to one named ConfigMap in the connection namespace. */
export function patch_configmap(params: PatchParams, ctx: Context) {
  const { request, options } = mergePatchRequest(params, ctx);
  return ctx.connection.core.patchNamespacedConfigMap(request, options);
}
